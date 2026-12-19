/* @vitest-environment jsdom */
// The one-prompt rule, at the page: a sign-in or unlock this popup ran
// stands in for Approve's UV prompt; an unlock that reached this popup from
// another tab through the shared worker does not. Unit tests on ../approve
// pin the rule itself; these pin who may invoke it. And the two checks the
// page owns: the origin policy, and the generation it reads from chain.
// Approve records the app on this device before it signs (../fund-chain), so
// the page runs against an IndexedDB and a worker that derives keys.
import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, waitFor, type RenderResult } from '@testing-library/react'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { fakeLocks } from '../../test/fake-locks'
import type { AccountSnapshot, CardSnapshot } from '../chain'
import { planKill, planSweep, type RevokeSnapshot } from '../revoke-plan'

const ACCOUNT = algosdk.encodeAddress(new Uint8Array(32).fill(200))
const ESCROW = 3628061142n

interface SessionStub {
  ready: boolean
  publicKey: Uint8Array | null
  address: string | null
  hasWarmRecord: boolean
  credentialId: string | null
  client: {
    connectSeed: ReturnType<typeof vi.fn>
    connectKeys: ReturnType<typeof vi.fn>
    connectSign: ReturnType<typeof vi.fn>
    status: Mock<ConnectCodecClient['status']>
    derive: Mock<ConnectCodecClient['derive']>
  } | null
  sign: ReturnType<typeof vi.fn>
  coldStart: ReturnType<typeof vi.fn>
  warmStart: ReturnType<typeof vi.fn>
}

let session: SessionStub
const assertUserVerification = vi.fn(async (_credentialId: string) => {})

const tombstoneSet = vi.fn(async (_tombstone: string) => false)
let framed = false
let rail: 'algorand' | 'solana' = 'algorand'

// The chain as the page reads it: the user's account, and whatever card is
// asked about.
let mainAccount: Omit<AccountSnapshot, 'address'>
let cardAccount: Omit<AccountSnapshot, 'address'>
let pool = { algoBalance: 0n, openTickets: 0n }
const readAccount = vi.fn(
  async (address: string): Promise<AccountSnapshot> => ({
    address,
    ...(address === ACCOUNT ? mainAccount : cardAccount),
  }),
)
// $0.20 an ALGO, scaled to the amount asked about as the router's quote is.
const quoteUsdcForAlgoTarget = vi.fn(
  async (algo: bigint) => (algo * 200_000n + 999_999n) / 1_000_000n,
)
// Every account read answers at READ_ROUND, which is where the swap lands.
const READ_ROUND = 48_000_000n
type SwapOptions = Parameters<typeof import('../../funding/convert').convertUsdcToAlgo>[0]
const convertUsdcToAlgo = vi.fn(async (_options: SwapOptions) => ({
  usdcBaseUnits: 0n,
  algoMicroalgos: 0n,
  confirmedRound: READ_ROUND,
}))
// What a block holds, for the watch on a swap whose send threw.
const readBlockTxIds = vi.fn(async (_round: bigint): Promise<string[]> => [])
const PARAMS = {
  fee: 0,
  flatFee: false,
  firstValid: 1_000n,
  lastValid: 2_000n,
  genesisID: 'testnet-v1.0',
  genesisHash: new Uint8Array(32).fill(3),
  minFee: 1_000,
}
const readCheckedParams = vi.fn(async (): Promise<algosdk.SuggestedParams> => PARAMS)
// Every group the page sent, after its signers ran.
const sent: algosdk.Transaction[][] = []
const executeFundGroup = vi.fn(async (group: algosdk.AtomicTransactionComposer) => {
  await group.gatherSignatures()
  sent.push(group.buildGroup().map((t) => t.txn))
})

vi.mock('../../auth/session-provider', () => ({ useSession: () => session }))
vi.mock('../../auth/crypto-preload', () => ({ preloadSessionCrypto: () => {} }))
vi.mock('../../auth/webauthn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/webauthn')>()),
  assertUserVerification: (id: string) => assertUserVerification(id),
}))
vi.mock('../../rail/rail', () => ({ getRail: () => rail }))
vi.mock('../chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chain')>()),
  readTombstones: async (addresses: string[]) => ({
    revoked: await Promise.all(addresses.map((address) => tombstoneSet(address))),
    mbr: 15_700n,
    round: READ_ROUND,
  }),
  readCheckedParams: () => readCheckedParams(),
  readAccount: (address: string) => readAccount(address),
  readBlockTxIds: (round: bigint) => readBlockTxIds(round),
}))
vi.mock('../../algorand/algod', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../algorand/algod')>()),
  getAlgodClient: () => ({}),
}))
vi.mock('../../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => ESCROW }))
vi.mock('../../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => 31566704n,
  resolvePayerDeposit: async () => pool,
  resolveTicketMbr: async () => 115_300n,
  resolveFreeQuotaMbrDue: async () => 22_500n,
}))
vi.mock('../../funding/convert', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../funding/convert')>()),
  quoteUsdcForAlgoTarget: (algo: bigint) => quoteUsdcForAlgoTarget(algo),
  convertUsdcToAlgo: (options: SwapOptions) => convertUsdcToAlgo(options),
}))
vi.mock('../fund-group', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fund-group')>()),
  executeFundGroup: (group: algosdk.AtomicTransactionComposer) => executeFundGroup(group),
}))
vi.mock('../handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../handoff')>()),
  isFramed: () => framed,
}))
import { listConnectApps } from '../app-store'
import { getApprovalState, resetApprovalForTests } from '../approve'
import { ConnectWrongNetworkError } from '../chain'
import { formatAlgoCeil } from '../amount'
import { GroupRejectedError } from '../send-group'
import { connectCodecs, type ConnectCodecClient } from '../connect-codecs'
import { openFundNote } from '../fund-note'
import { ConnectPage, resetConnectPageForTests } from './connect-page'

// Card g is 32 bytes of (g + 1), tombstone g is 32 bytes of (g + 101).
const cardKey = (generation: number) => new Uint8Array(32).fill(generation + 1)
const tombstoneKey = (generation: number) => new Uint8Array(32).fill(generation + 101)

const signedIn = (): Partial<SessionStub> => ({
  publicKey: new Uint8Array(32),
  address: ACCOUNT,
  hasWarmRecord: true,
  credentialId: 'c0ffee',
})

const NEW_CARD = {
  balance: 0n,
  minBalance: 100_000n,
  authAddress: null,
  usdc: null,
  escrowOptedIn: false,
  round: READ_ROUND,
}
const SET_UP_CARD = {
  balance: 481_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 250_000n,
  escrowOptedIn: true,
  round: READ_ROUND,
}

let postMessage: ReturnType<typeof vi.fn>
let view: RenderResult
let locks: ReturnType<typeof fakeLocks>

async function mount() {
  await act(async () => {
    view = render(<ConnectPage />)
  })
}

async function update(patch: Partial<SessionStub>) {
  Object.assign(session, patch)
  await act(async () => {
    view.rerender(<ConnectPage />)
  })
}

async function click(name: RegExp) {
  // Approve stays off until the page has read the chain.
  const button = await view.findByRole('button', { name })
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name }))
  })
  await waitFor(() => expect(getApprovalState().kind).not.toBe('working'))
}

async function type(value: string) {
  const field = await view.findByRole('textbox')
  await act(async () => {
    fireEvent.change(field, { target: { value } })
  })
}

// What the total is made of sits behind Details, collapsed until asked for.
async function openDetails() {
  const toggle = await view.findByRole('button', { name: /^Details$/ })
  if (toggle.getAttribute('aria-expanded') === 'true') return
  await act(async () => {
    fireEvent.click(toggle)
  })
}

const HOLDS_25 = /It already has an app account, with \$0\.25 in it\./

beforeEach(() => {
  vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://app.example.com')
  // Named here, not left to the environment: a developer's own .env.local can
  // point the build at mainnet, where an account short of ALGO swaps.
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  resetApprovalForTests()
  resetConnectPageForTests()
  tombstoneSet.mockReset().mockResolvedValue(false)
  framed = false
  rail = 'algorand'
  // Enough ALGO to pay for a card and stay above the autoswap's refill level,
  // and a dollar of USDC above the reserve.
  mainAccount = {
    balance: 3_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: 1_100_000n,
    escrowOptedIn: true,
    round: READ_ROUND,
  }
  cardAccount = NEW_CARD
  pool = { algoBalance: 0n, openTickets: 0n }
  sent.length = 0
  readAccount.mockClear()
  readCheckedParams.mockReset().mockResolvedValue(PARAMS)
  quoteUsdcForAlgoTarget.mockClear()
  convertUsdcToAlgo.mockClear()
  readBlockTxIds.mockReset().mockResolvedValue([])
  executeFundGroup.mockClear()
  assertUserVerification.mockClear()
  postMessage = vi.fn()
  Object.defineProperty(window, 'opener', {
    value: { postMessage, closed: false },
    configurable: true,
  })
  locks = fakeLocks()
  Object.defineProperty(navigator, 'locks', { value: locks.locks, configurable: true })
  window.history.replaceState(
    null,
    '',
    '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA',
  )
  session = {
    ready: true,
    publicKey: null,
    address: null,
    hasWarmRecord: false,
    credentialId: null,
    client: {
      connectSeed: vi.fn(async (_origin: string, generation: number) => ({
        seed: new Uint8Array(32).fill(7),
        publicKey: cardKey(generation),
      })),
      connectKeys: vi.fn(async (_origin: string, generation: number) => ({
        card: cardKey(generation),
        tombstone: tombstoneKey(generation),
      })),
      connectSign: vi.fn(async () => new Uint8Array(64).fill(2)),
      status: vi.fn(async () => ({ publicKey: algosdk.decodeAddress(ACCOUNT).publicKey })),
      derive: vi.fn(async (info: string) =>
        deriveAgeIdentityFromRootKey(new Uint8Array(32).fill(5), info),
      ),
    },
    sign: vi.fn(async () => new Uint8Array(64).fill(1)),
    coldStart: vi.fn(async () => ({ address: ACCOUNT })),
    warmStart: vi.fn(async () => ({ address: ACCOUNT })),
  }
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  Object.defineProperty(window, 'opener', { value: null, configurable: true })
  Reflect.deleteProperty(navigator, 'locks')
})

// The app is told which origin it must be; the page decides whether that
// origin may have a key at all, before anything is offered.
describe('/connect, origin policy', () => {
  it.each([
    ['unset', ''],
    ['a list without this origin', 'https://other.example.com'],
  ])('offers nothing when VITE_ZS_CONNECT_ORIGINS is %s', async (_name, policy) => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', policy)
    Object.assign(session, signedIn())
    await mount()
    expect(view.getByText(/not one that can connect to ZeroSignal yet/)).toBeTruthy()
    // The domain the app gave parsed, so the user is told which app it was.
    expect(view.getByText('app.example.com')).toBeTruthy()
    expect(view.getByText('You can close this window.')).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
    expect(view.queryByRole('button', { name: /Continue with passkey/ })).toBeNull()
    expect(session.client?.connectKeys).not.toHaveBeenCalled()
  })

  // The network the policy is asked about must be the one the build pays on:
  // a local origin shares its key with every app on that port, which only
  // matters where the key holds real money.
  it('refuses a local origin under * on mainnet, and allows it on testnet', async () => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Flocalhost&nonce=AAAAAAAAAAAAAAAAAAAAAA',
    )
    Object.assign(session, signedIn())

    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    await mount()
    expect(view.getByText(/not one that can connect to ZeroSignal yet/)).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
    cleanup()

    resetConnectPageForTests()
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    await mount()
    expect(view.getByRole('button', { name: /^Approve$/ })).toBeTruthy()
  })
})

describe('/connect, the request', () => {
  // A request the parser refuses never reaches the origin policy, and must
  // say why it was refused, not that the app isn't allowed.
  it('names the parser’s refusal for a malformed request', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=2&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA',
    )
    Object.assign(session, signedIn())
    await mount()
    expect(view.getByText(/version of ZeroSignal Connect this site does not speak/)).toBeTruthy()
    expect(view.queryByText(/not one that can connect/)).toBeNull()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
  })

  // The app's connect() refuses an account on the wrong network only once it
  // has the reply, which is after the user paid for it: the popup must stop
  // here, with nothing read and nothing to approve.
  describe('for another network', () => {
    const open = (network: string) =>
      window.history.replaceState(
        null,
        '',
        `/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&network=${network}`,
      )

    it('refuses before Approve and names both networks', async () => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      open('testnet')
      Object.assign(session, signedIn())
      await mount()
      expect(
        view.getByText('This app asked for testnet, but this site is on mainnet.'),
      ).toBeTruthy()
      expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
      expect(readCheckedParams).not.toHaveBeenCalled()
      expect(readAccount).not.toHaveBeenCalled()
      expect(tombstoneSet).not.toHaveBeenCalled()
    })

    it('repeats nothing of a network name it does not know', async () => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      open('betanet')
      Object.assign(session, signedIn())
      await mount()
      expect(
        view.getByText(
          'This app asked for a network this site is not on. This site is on mainnet.',
        ),
      ).toBeTruthy()
      expect(view.queryByText(/betanet/)).toBeNull()
      expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
    })

    it('says so even for an app that may not connect', async () => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://other.example.com')
      open('testnet')
      Object.assign(session, signedIn())
      await mount()
      expect(view.getByText(/This app asked for testnet/)).toBeTruthy()
      expect(view.queryByText(/not one that can connect/)).toBeNull()
    })

    it('takes a request that names this build’s network', async () => {
      open('testnet')
      Object.assign(session, signedIn())
      await mount()
      expect(view.getByRole('button', { name: /^Approve$/ })).toBeTruthy()
    })
  })

  // The HydrationGate remounts the page mid-flow. The request the user was
  // shown is the one that gets the key, whatever the URL says by then.
  it('keeps the request it first read across a remount', async () => {
    Object.assign(session, signedIn())
    await mount()
    cleanup()
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fother.example.com&nonce=BBBBBBBBBBBBBBBBBBBBBB',
    )
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
    await mount()
    await click(/^Approve$/)
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'approved', nonce: 'AAAAAAAAAAAAAAAAAAAAAA' }),
      'https://app.example.com',
    )
  })

  it('offers nothing when no app opened the window', async () => {
    Object.defineProperty(window, 'opener', { value: null, configurable: true })
    Object.assign(session, signedIn())
    await mount()
    expect(view.getByText(/only works in the window an app opens/)).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
  })

  it('keeps Approve off while the session has no worker client', async () => {
    Object.assign(session, signedIn(), { client: null })
    await mount()
    const approve = view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    await act(async () => {
      fireEvent.click(approve)
    })
    expect(assertUserVerification).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('names a cap it cannot read, and offers nothing', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=5.00',
    )
    Object.assign(session, signedIn())
    await mount()
    expect(view.getByText(/asked for an amount this site could not read/)).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
  })

  // The reply tells the app which network its key's account is on, and
  // approve's own origin check is asked about the same one.
  it.each(['mainnet', 'testnet'] as const)(
    'reports %s when the build pays on it',
    async (network) => {
      vi.stubEnv('VITE_ALGOD_NETWORK', network)
      Object.assign(session, signedIn())
      await mount()
      await click(/^Approve$/)
      expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved', network })
    },
  )
})

describe('/connect, framed', () => {
  it('offers nothing inside another page, opener or not', async () => {
    framed = true
    Object.assign(session, signedIn())
    await mount()
    expect(view.getByText(/only runs in a window of its own/)).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
    expect(view.queryByRole('button', { name: /^Deny$/ })).toBeNull()
  })
})

describe('/connect, generation', () => {
  it('hands out generation 0 when no tombstone exists', async () => {
    Object.assign(session, signedIn())
    await mount()
    await click(/^Approve$/)
    // This app's tombstone: another origin's would answer for a key nobody
    // asked about.
    expect(session.client?.connectKeys).toHaveBeenCalledWith('https://app.example.com', 0)
    expect(tombstoneSet).toHaveBeenCalledWith(algosdk.encodeAddress(tombstoneKey(0)))
    expect(session.client?.connectSeed).toHaveBeenCalledWith('https://app.example.com', 0)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ generation: 0 })
  })

  it('hands out the generation after a revoked one', async () => {
    tombstoneSet.mockImplementation(
      async (tombstone) => tombstone === algosdk.encodeAddress(tombstoneKey(0)),
    )
    Object.assign(session, signedIn())
    await mount()
    await click(/^Approve$/)
    // The walk derives a batch of generations before it reads them, so the
    // key handed out is what says which one it settled on.
    expect(session.client?.connectKeys).toHaveBeenCalledWith('https://app.example.com', 1)
    expect(session.client?.connectSeed).toHaveBeenCalledWith('https://app.example.com', 1)
    expect(postMessage.mock.calls[0][0]).toMatchObject({
      generation: 1,
      address: algosdk.encodeAddress(cardKey(1)),
    })
  })

  it('offers no Approve, and hands out no key, when the chain cannot be read', async () => {
    tombstoneSet.mockRejectedValue(new Error('algod unreachable'))
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(/Could not read this app’s account/)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(session.client?.connectSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()

    // Reading again is the way out once the node answers.
    tombstoneSet.mockResolvedValue(false)
    await click(/Try again/)
    await click(/^Approve$/)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })
})

// Approve funds the app's account before it hands the key over.
describe('/connect, funding', () => {
  const CARD0 = algosdk.encodeAddress(cardKey(0))

  it('sets up and funds a new card in one group, each account signing its own legs', async () => {
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    await click(/^Approve$/)

    expect(sent).toHaveLength(1)
    const group = sent[0]
    expect(group.map((t) => t.type)).toEqual(['pay', 'axfer', 'pay', 'appl', 'axfer'])
    expect(group.map((t) => t.sender.toString())).toEqual([ACCOUNT, CARD0, CARD0, CARD0, ACCOUNT])
    expect(group[0].payment?.amount).toBe(964_700n)
    expect(group[4].assetTransfer?.amount).toBe(250_000n)
    // The account's key signs its two legs; the worker signs the card's three,
    // for this app and the generation read from chain.
    expect(session.sign).toHaveBeenCalledTimes(2)
    expect(session.client?.connectSign).toHaveBeenCalledTimes(3)
    for (const call of session.client!.connectSign.mock.calls) {
      expect(call.slice(0, 2)).toEqual(['https://app.example.com', 0])
    }
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved', address: CARD0 })
  })

  it('records the app on this device and seals its origin onto the group', async () => {
    Object.assign(session, signedIn())
    await mount()
    await click(/^Approve$/)
    expect(sent).toHaveLength(1)
    const { store, note } = await connectCodecs(session.client!, ACCOUNT)
    expect(await listConnectApps('c0ffee', store)).toContainEqual(
      expect.objectContaining({
        network: 'testnet',
        origin: 'https://app.example.com',
        generation: 0,
        cardAddress: CARD0,
      }),
    )
    expect(await openFundNote(sent[0][0].note, CARD0, note)).toEqual({
      origin: 'https://app.example.com',
      generation: 0,
    })
  })

  it('funds before it asks for the key', async () => {
    Object.assign(session, signedIn())
    const order: string[] = []
    executeFundGroup.mockImplementationOnce(async () => {
      order.push('fund')
    })
    session.client!.connectSeed.mockImplementationOnce(async () => {
      order.push('key')
      return { seed: new Uint8Array(32).fill(7), publicKey: cardKey(0) }
    })
    await mount()
    await click(/^Approve$/)
    expect(order).toEqual(['fund', 'key'])
  })

  it('hands out no key when the fund fails, and reads the chain again', async () => {
    Object.assign(session, signedIn())
    executeFundGroup.mockRejectedValueOnce(new Error('rejected'))
    await mount()
    await view.findByRole('textbox')
    // One read of each account to open the card, one more of each on Approve.
    const reads = () => readAccount.mock.calls.length
    const opened = reads()
    expect(opened).toBe(2)
    await click(/^Approve$/)
    expect(session.client?.connectSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    expect(view.getByText(/Could not confirm the payment/)).toBeTruthy()
    // And a third, so the figures on the page are the chain's again.
    await waitFor(() => expect(reads()).toBe(6))
  })

  it('holds the account’s lock, by its address, for the approval', async () => {
    Object.assign(session, signedIn())
    await mount()
    await click(/^Approve$/)
    expect(locks.requests.map((r) => r.name)).toEqual([`zs-connect:${ACCOUNT}`])
    expect(locks.requests[0].options.mode).toBe('exclusive')
    expect(locks.held.size).toBe(0)
  })

  it('starts the amount at what the app asked for, and says so', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=500000',
    )
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByRole('textbox')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('0.50'))
    expect(view.getByText(/The app asked for \$0\.50/)).toBeTruthy()
    await click(/^Approve$/)
    expect(sent[0][4].assetTransfer?.amount).toBe(500_000n)
  })

  // The app's word is a suggestion; the account's limit is not.
  it('starts no higher than the account can give, whatever the app asked for', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=999000000',
    )
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByRole('textbox')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
  })

  // A limit to the micro-dollar reads as noise; written down to the cent it is
  // still within the limit, so Approve stays on.
  it('writes the limit down to the cent, in the hint and in the field', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=999000000',
    )
    mainAccount = { ...mainAccount, usdc: 1_311_755n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByRole('textbox')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.21'))
    expect(view.getByText(/^Up to \$1\.21$/)).toBeTruthy()
    expect(view.getByText(/^The app asked for \$999\.00$/)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('shows what will leave the account before Approve', async () => {
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    // 969,700 µALGO: rounded up, so the cost is never quoted low.
    expect(view.getByText('Leaves your account, at most').nextElementSibling?.textContent).toBe(
      '$0.25 and 0.970 ALGO',
    )
    expect(view.getByText('The app controls everything you give it.')).toBeTruthy()
    expect(view.getByText(/send it anywhere, the setup deposit too/)).toBeTruthy()
    expect(view.getByText(/It can’t reach your own account\./)).toBeTruthy()
    // The rows behind the total are there for the asking, never in the way.
    expect(view.queryByText('To the app')).toBeNull()
    await openDetails()
    expect(view.getByText('To the app').nextElementSibling?.textContent).toContain('$0.25')
    expect(view.getByText('Setup deposit').nextElementSibling?.textContent).toContain('0.970 ALGO')
    expect(view.getByText(/what’s left comes back to you, less about 0\.03 ALGO\./)).toBeTruthy()
    expect(view.queryByText('Converted to ALGO first')).toBeNull()
  })

  // "Less about 0.03 ALGO" is the record and the fees of a whole switch-off,
  // rounded up: a cost is never understated. At the minimum fee a set-up card
  // costs 15,700 µALGO for the record, three kill legs and a four-leg sweep
  // with closeDeposit's inner payment: 23,700. A bigger record or another leg
  // must move the copy, not slip under it.
  it('says no less than what switching a set-up card off keeps back', () => {
    const main = ACCOUNT
    const card: CardSnapshot = {
      address: algosdk.encodeAddress(cardKey(0)),
      ...SET_UP_CARD,
      escrowLocal: { algoBalance: 483_700n, openTickets: 0n },
    }
    const s: RevokeSnapshot = {
      network: 'testnet',
      main: { address: main, ...mainAccount },
      card,
      cardClass: 'live',
      tombstone: { address: algosdk.encodeAddress(tombstoneKey(0)), revoked: false, round: 1n },
      tombstoneMbr: 15_700n,
      minFee: 1_000n,
    }
    const kill = planKill(s, { cardLeg: true })
    const sweep = planSweep({ ...s, card: { ...card, authAddress: main } })
    expect(kill.algoFromMain + sweep.fee).toBe(23_700n)
    expect(kill.algoFromMain + sweep.fee).toBeLessThanOrEqual(30_000n)
  })

  // The app holds the card's key. Emptying the card after the page has read
  // it would turn the cent the user was shown into the whole target.
  it('refuses, and signs nothing, when the app empties its card before the click', async () => {
    cardAccount = SET_UP_CARD
    pool = { algoBalance: 483_700n, openTickets: 0n }
    Object.assign(session, signedIn())
    await mount()
    await type('0.26')
    await openDetails()
    expect(view.getByText('To the app').nextElementSibling?.textContent).toContain('$0.01')
    expect(view.getByText('Network fees').nextElementSibling?.textContent).toContain('0.002 ALGO')

    cardAccount = { ...SET_UP_CARD, usdc: 0n }
    await click(/^Approve$/)

    expect(sent).toHaveLength(0)
    expect(session.sign).not.toHaveBeenCalled()
    expect(session.client?.connectSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    expect(view.getByText(/cost has changed since this page loaded/)).toBeTruthy()
    // And the page then shows what an approval would send now.
    await waitFor(() =>
      expect(view.getByText('To the app').nextElementSibling?.textContent).toContain('$0.26'),
    )
  })

  it('reads the chain no more than once for a retry after a failure', async () => {
    Object.assign(session, signedIn())
    executeFundGroup.mockRejectedValueOnce(new Error('rejected'))
    await mount()
    await click(/^Approve$/)
    await waitFor(() => expect(readAccount.mock.calls.length).toBe(6))
    // The retry: its own read under the lock, and no second read by the page
    // racing it.
    await click(/^Approve$/)
    expect(readAccount.mock.calls.length).toBe(8)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  it('keeps Approve off for an amount past what the account can give', async () => {
    Object.assign(session, signedIn())
    await mount()
    await type('1.01')
    expect(view.getByText(/more than your account can give this app/)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await type('1.00')
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('keeps Approve off for something that is not an amount', async () => {
    Object.assign(session, signedIn())
    await mount()
    await type('lots')
    expect(view.getByText(/Enter an amount in dollars/)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('re-issues the key to a card that has everything, and signs nothing', async () => {
    cardAccount = SET_UP_CARD
    pool = { algoBalance: 483_700n, openTickets: 0n }
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(HOLDS_25)).toBeTruthy()
    expect(view.getByText(/Nothing more will be sent/)).toBeTruthy()
    // One cost card: the $0.00, not a total beside it.
    expect(view.getAllByText('Leaves your account, at most')).toHaveLength(1)
    expect(view.queryByRole('button', { name: /^Details$/ })).toBeNull()
    await click(/^Approve$/)
    expect(sent).toHaveLength(0)
    expect(session.sign).not.toHaveBeenCalled()
    expect(session.client?.connectSign).not.toHaveBeenCalled()
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved', address: CARD0 })
  })

  // This file's chain always owes the quota box, so the two-slot pool holds
  // its quota term too. The card holds its USDC: only the pool is short.
  it('brings a card funded for two slots up to four before it re-issues the key', async () => {
    cardAccount = SET_UP_CARD
    pool = { algoBalance: 2n * 115_300n + 22_500n, openTickets: 0n }
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(HOLDS_25)).toBeTruthy()
    expect(view.queryByText(/Nothing more will be sent/)).toBeNull()
    await openDetails()
    // 230,600 to the card and three fees: 233,600 µALGO, rounded up.
    expect(view.getByText('Setup deposit').nextElementSibling?.textContent).toContain('0.234 ALGO')
    expect(view.getByText('Leaves your account, at most').nextElementSibling?.textContent).toBe(
      '0.234 ALGO',
    )
    expect(view.queryByText('To the app')).toBeNull()

    await click(/^Approve$/)
    expect(sent).toHaveLength(1)
    const group = sent[0]
    expect(group.map((t) => t.type)).toEqual(['pay', 'pay', 'appl'])
    expect(group.map((t) => t.sender.toString())).toEqual([ACCOUNT, CARD0, CARD0])
    expect(group[0].payment?.receiver.toString()).toBe(CARD0)
    expect(group[0].payment?.amount).toBe(230_600n)
    expect(group[1].payment?.receiver.toString()).toBe(
      algosdk.getApplicationAddress(ESCROW).toString(),
    )
    expect(group[1].payment?.amount).toBe(230_600n)
    expect(group[2].applicationCall?.appIndex).toBe(ESCROW)
    expect(group[2].applicationCall?.onComplete).toBe(algosdk.OnApplicationComplete.NoOpOC)
    expect(session.sign).toHaveBeenCalledTimes(1)
    expect(session.client?.connectSign).toHaveBeenCalledTimes(2)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved', address: CARD0 })
  })

  it('tops a card up by the difference, with the card signing beside it', async () => {
    cardAccount = SET_UP_CARD
    pool = { algoBalance: 483_700n, openTickets: 0n }
    Object.assign(session, signedIn())
    await mount()
    await type('0.75')
    await click(/^Approve$/)
    const [usdc, proof] = sent[0]
    expect(sent[0]).toHaveLength(2)
    expect(usdc.assetTransfer?.amount).toBe(500_000n)
    expect(proof.sender.toString()).toBe(CARD0)
    expect(session.client?.connectSign).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['rekeyed to the user’s own account', ACCOUNT, /has been switched off/],
    [
      'rekeyed to some other key',
      algosdk.encodeAddress(new Uint8Array(32).fill(77)),
      /a key ZeroSignal did not issue/,
    ],
  ])('offers no Approve for a card %s', async (_name, authAddress, copy) => {
    cardAccount = { ...SET_UP_CARD, authAddress }
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(copy)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  // testnet has no router to buy ALGO from.
  it('says the account needs ALGO off mainnet, and never asks the router', async () => {
    mainAccount = { ...mainAccount, balance: 900_000n }
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(/needs more ALGO to set this app up/)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(quoteUsdcForAlgoTarget).not.toHaveBeenCalled()
    expect(convertUsdcToAlgo).not.toHaveBeenCalled()
  })

  it('on mainnet, prices the swap, runs it, then funds', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    convertUsdcToAlgo.mockImplementationOnce(async () => {
      mainAccount = { ...mainAccount, balance: 1_998_000n, usdc: 900_000n }
      return { usdcBaseUnits: 0n, algoMicroalgos: 0n, confirmedRound: READ_ROUND }
    })
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    // The total is the most it can take: the swap at the top of its 5% drift.
    // And the ALGO it may end without: the swap is held to 0.9697 ALGO less 1%
    // slippage, against the group's 0.9697 and the swap's fees.
    expect(view.getByText('Leaves your account, at most').nextElementSibling?.textContent).toBe(
      '$0.46 and 0.020 ALGO',
    )
    expect(view.getByText('Includes about $0.20 converted to ALGO')).toBeTruthy()
    // The swap is its own row: what it spends, what it buys, and what of that
    // the account keeps (it is padded 3% over the 0.9697 ALGO the group takes).
    await openDetails()
    const converted = view.getByText('Converted to ALGO first').nextElementSibling?.textContent
    expect(converted).toContain('about $0.20 of your USDC')
    expect(converted).toContain('for about 0.998 ALGO')
    expect(
      view.getByText('about 0.029 ALGO of what is converted stays in your account'),
    ).toBeTruthy()
    await click(/^Approve$/)
    expect(convertUsdcToAlgo).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  // The label is the user's only sign that the popup is waiting on the chain
  // and has not stalled.
  it('says it is confirming while it looks for a swap whose send threw, then funds', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    convertUsdcToAlgo.mockImplementationOnce(async (options) => {
      options.onSigned?.({ txIds: ['SWAPLEG'], firstValid: READ_ROUND, lastValid: READ_ROUND })
      mainAccount = { ...mainAccount, balance: 1_998_000n, usdc: 900_000n }
      throw new Error('the confirmation was lost')
    })
    let found: (ids: string[]) => void = () => {}
    readBlockTxIds.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (found = resolve)),
    )
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    const approve = await view.findByRole('button', { name: /^Approve$/ })
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(approve)
    })
    // Verifying, checking, getting ALGO, sending, finishing: confirming is
    // part of getting ALGO.
    expect(await view.findByText('Confirming · 3 of 5')).toBeTruthy()
    const bar = view.getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('3')
    expect(bar.getAttribute('aria-valuemax')).toBe('5')
    expect(view.getByText('Approved with your passkey')).toBeTruthy()
    expect(sent).toHaveLength(0)

    await act(async () => {
      found(['SWAPLEG'])
    })
    await waitFor(() => expect(getApprovalState().kind).not.toBe('working'))
    expect(readBlockTxIds.mock.calls.map((c) => c[0])).toEqual([READ_ROUND])
    expect(sent).toHaveLength(1)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  it('offers no Approve to a passkey that pays on Solana', async () => {
    rail = 'solana'
    Object.assign(session, signedIn())
    await mount()
    expect(view.getByText(/This passkey pays on Solana/)).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()
    expect(readAccount).not.toHaveBeenCalled()
    // The app still hears that it is not getting a key.
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'denied' }),
      'https://app.example.com',
    )
    expect(view.getByText('Not connected')).toBeTruthy()
  })
})

// What the card shows is what the user agrees to, and what it passes to
// approve() is the most an approval may then take.
describe('/connect, what the user is shown and held to', () => {
  const CARD0 = algosdk.encodeAddress(cardKey(0))
  const FULL_POOL = { algoBalance: 483_700n, openTickets: 0n }
  const approveIsOff = () =>
    (view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled
  const shown = (term: string) => view.getByText(term).nextElementSibling?.textContent
  const expectNothingSigned = () => {
    expect(sent).toHaveLength(0)
    expect(session.sign).not.toHaveBeenCalled()
    expect(convertUsdcToAlgo).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    expect(view.getByText(/cost has changed since this page loaded/)).toBeTruthy()
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (err: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  // The app can empty its card's pool as easily as its USDC.
  it('holds an approval to the ALGO it showed', async () => {
    cardAccount = SET_UP_CARD
    pool = FULL_POOL
    Object.assign(session, signedIn())
    await mount()
    await type('0.26')
    await openDetails()
    expect(shown('Network fees')).toContain('0.002 ALGO')

    pool = { algoBalance: 0n, openTickets: 0n }
    await click(/^Approve$/)
    expectNothingSigned()
  })

  // With a swap in the approval, the USDC shown for the app is still its own
  // ceiling: the swap's allowance is not room for the app to take more.
  it('holds an approval to the USDC it showed for the app, swap or no swap', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    const card = { ...NEW_CARD, balance: 200_000n, minBalance: 200_000n, usdc: 10_000n }
    cardAccount = card
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    await openDetails()
    expect(shown('To the app')).toContain('$0.24')
    expect(view.getByText('Converted to ALGO first')).toBeTruthy()

    cardAccount = { ...card, usdc: 0n }
    await click(/^Approve$/)
    expectNothingSigned()
  })

  it('holds an approval to the swap cost it showed, give or take 5%', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    await openDetails()
    expect(view.getByText('Converted to ALGO first')).toBeTruthy()

    // A fifth dearer by the time of the click.
    quoteUsdcForAlgoTarget.mockImplementationOnce(async (algo) => (algo * 240_000n) / 1_000_000n)
    await click(/^Approve$/)
    expectNothingSigned()
  })

  it('starts a new card at a dollar when the app names no amount', async () => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText('Amount, in dollars')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
    expect(view.getByText('Give it')).toBeTruthy()
    expect(view.getByText(/^Up to \$5\.00$/)).toBeTruthy()
    expect(view.getByText('It wants an app account to pay for ZeroSignal chats.')).toBeTruthy()
    expect(view.queryByText(/It already has an app account/)).toBeNull()
  })

  // The ruler is a second way to fill the field. It holds no amount of its
  // own: what it writes is what the field shows and what Approve sends.
  it("writes the ruler's amount into the field, and Approve sends that amount", async () => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText('Amount, in dollars')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
    const ruler = view.getByRole('slider', { name: 'Amount' }) as HTMLInputElement
    expect(ruler.getAttribute('aria-valuetext')).toBe('$1.00')
    fireEvent.change(ruler, { target: { value: '23' } })
    expect(field.value).toBe('2.30')
    expect(ruler.getAttribute('aria-valuetext')).toBe('$2.30')
    await click(/^Approve$/)
    expect(sent[0][4].assetTransfer?.amount).toBe(2_300_000n)
  })

  it('sends the amount a drag on the ruler leaves in the field', async () => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText('Amount, in dollars')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
    const ruler = view.getByTestId('amount-scale')
    // jsdom lays nothing out: the ruler is 500 wide, and ends at $5.00.
    ruler.getBoundingClientRect = () =>
      ({ left: 0, width: 500, top: 0, height: 40, right: 500, bottom: 40 }) as DOMRect
    await act(async () => {
      fireEvent(
        ruler,
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 350, button: 0 }),
      )
    })
    expect(field.value).toBe('3.50')
    await click(/^Approve$/)
    expect(sent[0][4].assetTransfer?.amount).toBe(3_500_000n)
  })

  // The mark says where the app's figure is among the amounts on offer. Where
  // this approval can't give that figure, there is no such place.
  describe('the ruler’s mark for what the app asked', () => {
    const open = async (cap: string) => {
      window.history.replaceState(
        null,
        '',
        `/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=${cap}`,
      )
      mainAccount = { ...mainAccount, usdc: 5_100_000n }
      Object.assign(session, signedIn())
      await mount()
      await view.findByRole('slider')
    }

    it('sits at that amount when the approval can give it', async () => {
      await open('500000')
      expect(view.getByTestId('amount-scale-asked').style.left).toBe('10%')
    })

    it('is not drawn for an amount over the limit, which the caption still names', async () => {
      await open('999000000')
      expect(view.getByText(/^The app asked for \$999\.00$/)).toBeTruthy()
      expect(view.queryByTestId('amount-scale-asked')).toBeNull()
    })

    it('is not drawn for an amount under what the card already holds', async () => {
      cardAccount = SET_UP_CARD
      pool = FULL_POOL
      await open('100000')
      expect(view.queryByTestId('amount-scale-asked')).toBeNull()
    })
  })

  it('ends the ruler at the limit the sheet shows, and Approve takes it', async () => {
    mainAccount = { ...mainAccount, usdc: 1_311_755n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText('Amount, in dollars')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
    const ruler = view.getByRole('slider', { name: 'Amount' }) as HTMLInputElement
    fireEvent.change(ruler, { target: { value: ruler.max } })
    expect(field.value).toBe('1.21')
    expect(view.getByText(/^Up to \$1\.21$/)).toBeTruthy()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it("moves the ruler's needle with what is typed", async () => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText('Amount, in dollars')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
    await type('2.5')
    expect(view.getByTestId('amount-scale-needle').style.left).toBe('50%')
  })

  // The header shows which account the window is signed in to, with the same
  // picture the chat's profile menu draws for it. It is decoration beside the
  // address, so it is hidden from a screen reader, which hears the address.
  it('draws the account’s avatar beside its address in the header', async () => {
    Object.assign(session, signedIn())
    await mount()
    await view.findByRole('textbox')
    const header = view.container.querySelector('header')!
    expect(header.textContent).toContain(`${ACCOUNT.slice(0, 6)}…${ACCOUNT.slice(-4)}`)
    const avatar = header.querySelector('span[aria-hidden="true"] svg')
    expect(avatar).not.toBeNull()
    expect(avatar!.getAttribute('class')).toContain('size-4.5')
  })

  // While the account is being read the sheet already has its final shape: a
  // ruler with no needle, what the app asked where that caption will stay, and
  // a block where the amount will be. Nothing on it can be moved or approved.
  it('opens with a ruler at rest and no amount, then fills both in', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=500000',
    )
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    const read = readAccount.getMockImplementation()!
    let answer = () => {}
    readAccount.mockImplementationOnce(async (address: string) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return read(address)
    })
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByRole('textbox')) as HTMLInputElement
    expect(view.getByTestId('amount-scale-loading')).toBeTruthy()
    expect(view.queryByRole('slider')).toBeNull()
    expect(field.value).toBe('')
    expect(field.disabled).toBe(true)
    expect(field.className).toContain('animate-pulse')
    expect(view.getByText(/^The app asked for \$0\.50$/)).toBeTruthy()
    expect(view.queryByText(/^Up to/)).toBeNull()
    expect((view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    await act(async () => {
      answer()
    })
    await waitFor(() => expect(field.value).toBe('0.50'))
    expect(view.queryByTestId('amount-scale-loading')).toBeNull()
    expect(view.getByRole('slider')).toBeTruthy()
    expect(field.className).not.toContain('animate-pulse')
    expect(view.getByText(/^Up to \$5\.00$/)).toBeTruthy()
  })

  // Typing less than the card holds sends nothing: its balance stays what it
  // is. The ruler shows that balance, the amount Approve acts on, and not the
  // smaller figure in the field.
  it('keeps the needle at what the card holds when less than that is typed', async () => {
    cardAccount = SET_UP_CARD
    pool = FULL_POOL
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText(
      'Balance after you approve, in dollars',
    )) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('0.25'))
    const atHeld = view.getByTestId('amount-scale-needle').style.left
    await type('0.10')
    expect(view.getByTestId('amount-scale-needle').style.left).toBe(atHeld)
    expect(view.getByRole('slider').getAttribute('aria-valuetext')).toBe('$0.25')
  })

  // Seven characters fit the narrowest sheet at full size. Six decimals can be
  // typed, and a longer amount cut off at the edge would hide digits of what
  // is being approved.
  it.each([
    ['1234.56', 'text-[48px]'],
    ['1234.567', 'text-[36px]'],
    ['1234.56789', 'text-[36px]'],
    ['1234.567891', 'text-[28px]'],
  ])('sets an amount typed as %s at %s', async (typed, size) => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText('Amount, in dollars')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('1.00'))
    await type(typed)
    const sizes = [...field.classList].filter((c) => /^text-\[\d+px\]$/.test(c))
    expect(sizes).toEqual([size])
  })

  it('leaves the ruler in place, switched off, while an approval is under way', async () => {
    let verified = () => {}
    assertUserVerification.mockImplementationOnce(
      () => new Promise<void>((resolve) => (verified = resolve)),
    )
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const approve = await view.findByRole('button', { name: /^Approve$/ })
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false))
    expect((view.getByRole('slider') as HTMLInputElement).disabled).toBe(false)
    await act(async () => {
      fireEvent.click(approve)
    })
    await view.findByRole('progressbar')
    expect(view.getByTestId('amount-scale')).toBeTruthy()
    expect((view.getByRole('slider') as HTMLInputElement).disabled).toBe(true)
    await act(async () => {
      verified()
    })
    await waitFor(() => expect(getApprovalState().kind).not.toBe('working'))
  })

  it("starts the ruler at what the card holds, since its balance can't go down", async () => {
    cardAccount = SET_UP_CARD
    pool = FULL_POOL
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText(
      'Balance after you approve, in dollars',
    )) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('0.25'))
    const ruler = view.getByRole('slider', {
      name: 'Balance after you approve',
    }) as HTMLInputElement
    fireEvent.change(ruler, { target: { value: ruler.min } })
    expect(field.value).toBe('0.25')
  })

  it('draws no ruler when the account has nothing to give', async () => {
    mainAccount = { ...mainAccount, usdc: 0n }
    Object.assign(session, signedIn())
    await mount()
    await view.findByText(/^Up to \$0\.00$/)
    expect(view.queryByRole('slider')).toBeNull()
  })

  // The field is the card's balance after the approval, and that can't go down.
  it('starts no lower than what the card holds, whatever the app asked for', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=100000',
    )
    cardAccount = SET_UP_CARD
    pool = FULL_POOL
    Object.assign(session, signedIn())
    await mount()
    const field = (await view.findByLabelText(
      'Balance after you approve, in dollars',
    )) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('0.25'))
    expect(view.getByText('Its balance after you approve')).toBeTruthy()
  })

  it('shows a setup that sends ALGO and no USDC as a cost, not as nothing', async () => {
    cardAccount = SET_UP_CARD
    Object.assign(session, signedIn())
    await mount()
    await openDetails()
    expect(await view.findByText('Setup deposit')).toBeTruthy()
    expect(shown('Setup deposit')).toContain('0.487 ALGO')
    expect(shown('Leaves your account, at most')).toBe('0.487 ALGO')
    expect(view.queryByText('To the app')).toBeNull()
    expect(view.queryByText(/Nothing more will be sent/)).toBeNull()
  })

  // The swap is sized to refill the account, so it can buy less ALGO than the
  // group takes. The account's ALGO then goes down, and the card says so.
  it('says the account’s ALGO goes down when the swap buys less than the group takes', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_200_000n }
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    expect(shown('Leaves your account, at most')).toBe('$0.42 and 0.218 ALGO')
  })

  it('keeps the newer read when an older one finishes after it', async () => {
    cardAccount = SET_UP_CARD
    pool = FULL_POOL
    const staleMain = deferred<AccountSnapshot>()
    const staleCard = deferred<AccountSnapshot>()
    readAccount
      .mockImplementationOnce(() => staleMain.promise)
      .mockImplementationOnce(() => staleCard.promise)
    Object.assign(session, signedIn())
    await mount()
    // A second read starts while the first is still out.
    await update({ sign: vi.fn(async () => new Uint8Array(64).fill(1)) })
    expect(await view.findByText(HOLDS_25)).toBeTruthy()

    await act(async () => {
      staleMain.resolve({ address: ACCOUNT, ...mainAccount })
      staleCard.resolve({ address: CARD0, ...NEW_CARD })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(view.getByText(HOLDS_25)).toBeTruthy()
  })

  it('keeps the newer read when an older one fails after it', async () => {
    cardAccount = SET_UP_CARD
    pool = FULL_POOL
    const staleMain = deferred<AccountSnapshot>()
    readAccount.mockImplementationOnce(() => staleMain.promise)
    Object.assign(session, signedIn())
    await mount()
    await update({ sign: vi.fn(async () => new Uint8Array(64).fill(1)) })
    expect(await view.findByText(HOLDS_25)).toBeTruthy()

    await act(async () => {
      staleMain.reject(new Error('timed out'))
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(view.getByText(HOLDS_25)).toBeTruthy()
    expect(view.queryByText(/Could not read this app’s account/)).toBeNull()
  })

  it('says why, and offers no Approve, when the app has been revoked too many times', async () => {
    tombstoneSet.mockResolvedValue(true)
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(/revoked too many times to connect again/)).toBeTruthy()
    expect(approveIsOff()).toBe(true)
    // Nothing is offered, so there is nothing to warn about.
    expect(view.queryByText('The app controls everything you give it.')).toBeNull()
  })

  it('says the price could not be had when the router fails while the card is priced', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    quoteUsdcForAlgoTarget.mockRejectedValueOnce(new Error('router 503'))
    Object.assign(session, signedIn())
    await mount()
    expect(
      await view.findByText('Could not get a price for converting USDC to ALGO. Try again.'),
    ).toBeTruthy()
    expect(approveIsOff()).toBe(true)
  })

  it('says why, and offers no Approve, when the session is another account’s', async () => {
    session.client!.status.mockResolvedValue({ publicKey: new Uint8Array(32).fill(9) })
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(/account changed in another tab/)).toBeTruthy()
    expect(approveIsOff()).toBe(true)
  })

  it('says why, and offers no Approve, when the node serves another network', async () => {
    readCheckedParams.mockRejectedValue(new ConnectWrongNetworkError('testnet'))
    Object.assign(session, signedIn())
    await mount()
    expect(await view.findByText(/node setting points at another network/)).toBeTruthy()
    expect(approveIsOff()).toBe(true)
  })

  // The read at the failure is too early to see a swap that lands late, or
  // the other tab selling its ALGO back.
  it('reads the chain once more half a minute after a failed approval', async () => {
    const timers = vi.spyOn(window, 'setTimeout')
    try {
      Object.assign(session, signedIn())
      executeFundGroup.mockRejectedValueOnce(new Error('rejected'))
      await mount()
      await click(/^Approve$/)
      await waitFor(() => expect(readAccount.mock.calls.length).toBe(6))
      const later = timers.mock.calls.filter(([, ms]) => ms === 30_000)
      expect(later).toHaveLength(1)

      await act(async () => {
        ;(later[0][0] as () => void)()
      })
      await waitFor(() => expect(readAccount.mock.calls.length).toBe(8))
    } finally {
      timers.mockRestore()
    }
  })

  it('drops that later read when the user retries first', async () => {
    const timers = vi.spyOn(window, 'setTimeout')
    const cleared = vi.spyOn(window, 'clearTimeout')
    try {
      Object.assign(session, signedIn())
      executeFundGroup.mockRejectedValueOnce(new Error('rejected'))
      await mount()
      await click(/^Approve$/)
      await waitFor(() => expect(readAccount.mock.calls.length).toBe(6))
      const at = timers.mock.calls.findIndex(([, ms]) => ms === 30_000)
      const timer = timers.mock.results[at].value as number

      await click(/^Approve$/)
      expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
      expect(cleared).toHaveBeenCalledWith(timer)
      // The retry's own read, and none beside it.
      expect(readAccount.mock.calls.length).toBe(8)
    } finally {
      timers.mockRestore()
      cleared.mockRestore()
    }
  })

  it('locks the amount while an approval is under way', async () => {
    const landed = deferred<void>()
    executeFundGroup.mockImplementationOnce(() => landed.promise)
    Object.assign(session, signedIn())
    await mount()
    const button = (await view.findByRole('button', { name: /^Approve$/ })) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    await act(async () => {
      fireEvent.click(button)
    })
    await waitFor(() => expect(getApprovalState()).toMatchObject({ stage: 'funding' }))
    expect((view.getByRole('textbox') as HTMLInputElement).disabled).toBe(true)

    await act(async () => {
      landed.resolve()
    })
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })

  // Logged out in another tab mid-approval: no saved session is left, so the
  // sign-in screen shows, and it must not offer the Cancel that would do nothing.
  it('offers no Cancel when signed out while an approval is under way', async () => {
    let land!: () => void
    executeFundGroup.mockImplementationOnce(() => new Promise<void>((r) => (land = r)))
    Object.assign(session, signedIn())
    await mount()
    const button = (await view.findByRole('button', { name: /^Approve$/ })) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    await act(async () => {
      fireEvent.click(button)
    })
    await waitFor(() => expect(getApprovalState()).toMatchObject({ stage: 'funding' }))
    await update({ publicKey: null, address: null, credentialId: null, hasWarmRecord: false })
    expect(view.getByRole('heading', { name: 'Sign in to see how it’s going' })).toBeTruthy()
    expect(view.getByText('Your approval is still running.')).toBeTruthy()
    expect(view.queryByRole('button', { name: /^Cancel$/ })).toBeNull()
    await act(async () => {
      land()
    })
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })
})

describe('/connect, signed out', () => {
  it('signs in in the popup, and Approve then asks for nothing more', async () => {
    await mount()
    await click(/Continue with passkey/)
    expect(session.coldStart).toHaveBeenCalledTimes(1)
    await update(signedIn())
    await click(/^Approve$/)
    expect(assertUserVerification).not.toHaveBeenCalled()
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'approved' }),
      'https://app.example.com',
    )
  })

  it('offers account creation in a tab of its own, not in the popup', async () => {
    await mount()
    const link = view.getByRole('link', { name: /Create an account/ })
    expect(link.getAttribute('target')).toBe('_blank')
  })

  // Signed in from another tab: the session arrives through the shared worker
  // and nobody verified at this window.
  it('still prompts when the session arrives from another tab', async () => {
    await mount()
    await update(signedIn())
    expect(view.queryByRole('button', { name: /Continue with passkey/ })).toBeNull()
    await click(/^Approve$/)
    expect(assertUserVerification).toHaveBeenCalledWith('c0ffee')
  })

  it('says what the app asks for before any passkey prompt', async () => {
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=500000&name=Acme',
    )
    await mount()
    expect(view.getByText('app.example.com')).toBeTruthy()
    expect(view.getByText('Calls itself “Acme”')).toBeTruthy()
    expect(
      view.getByText(/^It asks for \$0\.50\. You choose the amount after you sign in\./),
    ).toBeTruthy()
    expect(session.coldStart).not.toHaveBeenCalled()
  })
})

describe('/connect, locked', () => {
  const locked = (): Partial<SessionStub> => ({ hasWarmRecord: true })
  const asking = () =>
    window.history.replaceState(
      null,
      '',
      '/connect?v=1&rail=algorand&origin=https%3A%2F%2Fapp.example.com&nonce=AAAAAAAAAAAAAAAAAAAAAA&cap=500000&name=Acme',
    )

  // The chat's lock panel asked for the passkey before naming the app.
  it('names the app and what it asks for before any passkey prompt', async () => {
    asking()
    Object.assign(session, locked())
    await mount()
    expect(view.getByText('app.example.com')).toBeTruthy()
    expect(view.getByText('Calls itself “Acme”')).toBeTruthy()
    expect(view.getByRole('heading', { name: 'Unlock to review this request' })).toBeTruthy()
    expect(
      view.getByText(
        'It asks for $0.50. You choose the amount after you unlock. Nothing is sent until you approve.',
      ),
    ).toBeTruthy()
    expect(view.queryByText(/Session locked/)).toBeNull()
    expect(session.warmStart).not.toHaveBeenCalled()
    expect(session.coldStart).not.toHaveBeenCalled()
  })

  it('leaves out the amount when the app named none', async () => {
    Object.assign(session, locked())
    await mount()
    expect(
      view.getByText('You choose the amount after you unlock. Nothing is sent until you approve.'),
    ).toBeTruthy()
  })

  // In the app the session lands, and this screen unmounts, before warmStart
  // resolves: the unlock must count from a screen that is already gone.
  it('counts an unlock it ran, and Approve then asks for nothing more', async () => {
    let unlocked!: (r: { address: string }) => void
    session.warmStart.mockImplementationOnce(
      () => new Promise<{ address: string }>((r) => (unlocked = r)),
    )
    Object.assign(session, locked())
    await mount()
    await click(/Unlock with passkey/)
    expect(session.warmStart).toHaveBeenCalledTimes(1)
    expect(session.coldStart).not.toHaveBeenCalled()
    await update(signedIn())
    expect(view.queryByRole('button', { name: /Unlock with passkey/ })).toBeNull()
    await act(async () => {
      unlocked({ address: ACCOUNT })
    })
    await click(/^Approve$/)
    expect(assertUserVerification).not.toHaveBeenCalled()
    expect(postMessage).toHaveBeenCalledTimes(1)
  })

  it('focuses Unlock, so Enter starts it, and prompts for nothing on its own', async () => {
    Object.assign(session, locked())
    await mount()
    expect(document.activeElement).toBe(view.getByRole('button', { name: /Unlock with passkey/ }))
    expect(session.warmStart).not.toHaveBeenCalled()
  })

  // The screen is gone the moment the session arrives, so nothing in this
  // window could have reported an unlock.
  it('does not count an unlock that happened in another tab', async () => {
    Object.assign(session, locked())
    await mount()
    expect(view.getByRole('button', { name: /Unlock with passkey/ })).toBeTruthy()
    await update(signedIn())
    expect(view.queryByRole('button', { name: /Unlock with passkey/ })).toBeNull()
    await click(/^Approve$/)
    expect(assertUserVerification).toHaveBeenCalledWith('c0ffee')
  })

  it('says so when the unlock fails, and counts the retry that succeeds', async () => {
    session.warmStart.mockRejectedValueOnce(new Error('the worker went away'))
    Object.assign(session, locked())
    await mount()
    await click(/Unlock with passkey/)
    expect(await view.findByText('Unlock didn’t finish. Try again.')).toBeTruthy()
    await click(/Unlock with passkey/)
    expect(session.warmStart).toHaveBeenCalledTimes(2)
    await update(signedIn())
    await click(/^Approve$/)
    expect(assertUserVerification).not.toHaveBeenCalled()
  })

  it('cancels from the unlock screen without a prompt', async () => {
    Object.assign(session, locked())
    await mount()
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'denied' }),
      'https://app.example.com',
    )
    expect(session.warmStart).not.toHaveBeenCalled()
  })

  // A lock mid-approval: the run goes on, and Cancel would do nothing.
  it('offers no Cancel while an approval is under way', async () => {
    let land!: () => void
    executeFundGroup.mockImplementationOnce(() => new Promise<void>((r) => (land = r)))
    Object.assign(session, signedIn())
    await mount()
    const button = (await view.findByRole('button', { name: /^Approve$/ })) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    await act(async () => {
      fireEvent.click(button)
    })
    await waitFor(() => expect(getApprovalState()).toMatchObject({ stage: 'funding' }))
    await update({ publicKey: null, address: null, credentialId: null })
    expect(view.getByRole('heading', { name: 'Unlock to see how it’s going' })).toBeTruthy()
    expect(view.getByText('Your approval is still running.')).toBeTruthy()
    expect(view.queryByText(/Nothing is sent until you approve/)).toBeNull()
    expect(view.queryByRole('button', { name: /^Cancel$/ })).toBeNull()
    await act(async () => {
      land()
    })
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })
})

// How it ends. Connected, and a cancel that sent nothing, close the window by
// themselves; a cancel after money reached the app's account says how much,
// how to finish or get it back, and waits for the user.
describe('/connect, how it ends', () => {
  let close: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    close = vi.spyOn(window, 'close').mockImplementation(() => {})
  })

  afterEach(() => {
    close.mockRestore()
  })

  const pastTheClose = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 1_300))
    })

  it('says what the app now holds, then closes', async () => {
    Object.assign(session, signedIn())
    await mount()
    await click(/^Approve$/)
    expect(
      view.getByText(
        (_text, el) =>
          el?.tagName === 'P' &&
          el.textContent === 'app.example.com has its own app account now, with $1.00 in it.',
      ),
    ).toBeTruthy()
    expect(view.getByText('This window closes by itself.')).toBeTruthy()
    await pastTheClose()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('cancels from the sign-in screen, tells the app, and closes', async () => {
    await mount()
    expect(await view.findByRole('button', { name: /Continue with passkey/ })).toBeTruthy()
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'denied' }),
      'https://app.example.com',
    )
    expect(
      view.getByText(
        (_text, el) =>
          el?.tagName === 'P' &&
          el.textContent ===
            'app.example.com has been told you cancelled. Nothing left your account.',
      ),
    ).toBeTruthy()
    expect(session.coldStart).not.toHaveBeenCalled()
    await pastTheClose()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('does not claim the app was told when its window has gone', async () => {
    Object.assign(session, signedIn())
    await mount()
    await view.findByRole('button', { name: /^Approve$/ })
    Object.defineProperty(window, 'opener', { value: null, configurable: true })
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
    expect(view.getByText('Nothing left your account.')).toBeTruthy()
    expect(view.queryByText(/has been told/)).toBeNull()
  })

  // The group landed, and the key never reached the app. The money is in the
  // app's account; Cancel must not read as "nothing happened".
  it('says what had already gone, and stays open, on a cancel after the money was sent', async () => {
    Object.assign(session, signedIn())
    session.client!.connectSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mount()
    await click(/^Approve$/)
    expect(sent).toHaveLength(1)
    expect(view.getByText(/funded, but its key could not be created/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
    // The ALGO is what the group paid the card, not its fee to the network.
    const toCard = sent[0][0].payment?.amount ?? 0n
    expect(toCard).toBeGreaterThan(0n)
    expect(
      view.getByText(
        (_text, el) =>
          el?.tagName === 'P' &&
          el.textContent ===
            `app.example.com has been told you cancelled, but $1.00 and ${formatAlgoCeil(toCard)} ALGO had already gone to its app account.`,
      ),
    ).toBeTruthy()
    expect(view.getByText(/connect from the app again/)).toBeTruthy()
    expect(
      view.getByText(
        /switch the app off in Settings → App accounts\. What’s in its account comes back to you, less about 0\.03 ALGO\./,
      ),
    ).toBeTruthy()
    expect(view.getByText('You can close this window.')).toBeTruthy()
    await pastTheClose()
    expect(close).not.toHaveBeenCalled()
  })

  // A send that failed without proof it never landed: the payment may still
  // reach the app's account, so the cancel says so and waits.
  it('says a payment may still go through, and stays open, on a cancel after an undecided send', async () => {
    Object.assign(session, signedIn())
    executeFundGroup.mockRejectedValueOnce(new Error('timed out'))
    await mount()
    await click(/^Approve$/)
    expect(postMessage).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
    expect(
      view.getByText(
        (_text, el) =>
          el?.tagName === 'P' &&
          el.textContent ===
            'app.example.com has been told you cancelled, but a payment to its app account may still go through.',
      ),
    ).toBeTruthy()
    expect(view.queryByText(/Nothing left your account/)).toBeNull()
    expect(view.getByText('You can close this window.')).toBeTruthy()
    await pastTheClose()
    expect(close).not.toHaveBeenCalled()
  })

  const cancelAfterApprove = async () => {
    await click(/^Approve$/)
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
    })
  }
  const paragraph = (text: string) =>
    view.getByText((_text, el) => el?.tagName === 'P' && el.textContent === text)

  // A setup that sends ALGO and no USDC: the cancel names the ALGO alone.
  it('names only the ALGO when only ALGO reached the app’s account', async () => {
    cardAccount = SET_UP_CARD
    Object.assign(session, signedIn())
    session.client!.connectSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mount()
    await cancelAfterApprove()
    const toCard = sent[0][0].payment?.amount ?? 0n
    expect(toCard).toBeGreaterThan(0n)
    expect(
      paragraph(
        `app.example.com has been told you cancelled, but ${formatAlgoCeil(toCard)} ALGO had already gone to its app account.`,
      ),
    ).toBeTruthy()
  })

  // A top-up sends USDC, and main pays the fee to the network, not the card.
  it('names only the USDC when only USDC reached the app’s account', async () => {
    cardAccount = SET_UP_CARD
    pool = { algoBalance: 483_700n, openTickets: 0n }
    Object.assign(session, signedIn())
    session.client!.connectSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mount()
    await type('0.75')
    await cancelAfterApprove()
    expect(
      paragraph(
        'app.example.com has been told you cancelled, but $0.50 had already gone to its app account.',
      ),
    ).toBeTruthy()
  })

  // The swap ran and the group was refused: USDC became ALGO in the user's own
  // account, so "nothing left your account" would be false.
  it('says nothing reached the app, not that nothing left, after a conversion', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    convertUsdcToAlgo.mockImplementationOnce(async () => {
      mainAccount = { ...mainAccount, balance: 1_998_000n, usdc: 900_000n }
      return { usdcBaseUnits: 0n, algoMicroalgos: 0n, confirmedRound: READ_ROUND }
    })
    executeFundGroup.mockRejectedValueOnce(new GroupRejectedError(400, 'overspend', ['TX']))
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    await cancelAfterApprove()
    expect(convertUsdcToAlgo).toHaveBeenCalledTimes(1)
    expect(
      paragraph(
        'app.example.com has been told you cancelled. Nothing was sent to its app account.',
      ),
    ).toBeTruthy()
    expect(view.queryByText(/Nothing left your account/)).toBeNull()
  })

  // While the passkey is still being asked, nothing has been approved yet.
  it('keeps the warning up, and claims no approval, while the passkey is asked', async () => {
    Object.assign(session, signedIn())
    let verified: () => void = () => {}
    assertUserVerification.mockImplementationOnce(
      () => new Promise<void>((resolve) => (verified = resolve)),
    )
    await mount()
    const approve = await view.findByRole('button', { name: /^Approve$/ })
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(approve)
    })
    expect(await view.findByText('Verifying · 1 of 4')).toBeTruthy()
    expect(view.queryByText('Approved with your passkey')).toBeNull()
    expect(view.getByText('The app controls everything you give it.')).toBeTruthy()
    await act(async () => {
      verified()
    })
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })

  it('counts the steps of an approval with no conversion', async () => {
    Object.assign(session, signedIn())
    let land: () => void = () => {}
    executeFundGroup.mockImplementationOnce(async (group) => {
      await group.gatherSignatures()
      await new Promise<void>((resolve) => (land = resolve))
      sent.push(group.buildGroup().map((t) => t.txn))
    })
    await mount()
    const approve = await view.findByRole('button', { name: /^Approve$/ })
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(approve)
    })
    expect(await view.findByText('Sending · 3 of 4')).toBeTruthy()
    expect((view.getByRole('button', { name: /^Cancel$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await act(async () => {
      land()
    })
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })
})

// The popup's own sentences in the cost card it shares with Settings: each
// caller hands the card its asides, so these pin that the popup's are still
// the popup's, word for word.
describe('/connect, the cost card’s asides', () => {
  it('says what a setup deposit is, under Setup deposit', async () => {
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    await openDetails()
    expect(view.getByText('Setup deposit')).toBeTruthy()
    expect(
      view.getByText(
        'ALGO is the network’s own coin. This much is locked to keep the app’s account open. Switch the app off later and what’s left comes back to you, less about 0.03 ALGO.',
      ),
    ).toBeTruthy()
  })

  it('says why USDC is converted, under Converted to ALGO first', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    Object.assign(session, signedIn())
    await mount()
    await type('0.25')
    await openDetails()
    expect(view.getByText('Converted to ALGO first')).toBeTruthy()
    expect(
      view.getByText(
        'Your account doesn’t hold the ALGO for the deposit, so some USDC buys it first. The total allows for the rate moving.',
      ),
    ).toBeTruthy()
  })
})
