/* @vitest-environment jsdom */
// The one-prompt rule, at the page: a sign-in or unlock this popup ran
// stands in for Approve's UV prompt; an unlock that reached this popup from
// another tab through the shared worker does not. Unit tests on ../approve
// pin the rule itself; these pin who may invoke it. And the two checks the
// page owns: the origin policy, and the grant it reads from chain.
// Approve records the app on this device before it signs (../fund-chain), so
// the page runs against an IndexedDB and a worker that derives keys.
import 'fake-indexeddb/auto'
import { ed25519 } from '@noble/curves/ed25519.js'
import { act, cleanup, fireEvent, render, waitFor, type RenderResult } from '@testing-library/react'
import { parseGrantToken, type OwnedGrantTicket } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { saveCardRow } from '../../test/card-rows'
import { fakeOperator } from '../../test/fake-discovery'
import { fakeLocks } from '../../test/fake-locks'
import { grantKey, ownedGrant, type OwnedGrantOverrides } from '../../test/grants'
import type { AccountSnapshot } from '../chain'
import type { ConnectCodecClient } from '../connect-codecs'
import type { OwnedGrant } from '../grant-read'

const ACCOUNT = algosdk.encodeAddress(new Uint8Array(32).fill(200))
const ESCROW = 3628061142n
const ORIGIN = 'https://app.example.com'
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA'

interface SessionStub {
  ready: boolean
  publicKey: Uint8Array | null
  address: string | null
  hasWarmRecord: boolean
  credentialId: string | null
  client: {
    connectGrantKeys: ReturnType<typeof vi.fn>
    connectGrantSeed: ReturnType<typeof vi.fn>
    status: Mock<ConnectCodecClient['status']>
    derive: Mock<ConnectCodecClient['derive']>
  } | null
  sign: ReturnType<typeof vi.fn>
  coldStart: ReturnType<typeof vi.fn>
  warmStart: ReturnType<typeof vi.fn>
}

let session: SessionStub
const assertUserVerification = vi.fn(async (_credentialId: string) => {})

let framed = false
let rail: 'algorand' | 'solana' = 'algorand'

// The chain as the page reads it: the user's account, the grants it owns, and
// the number the next one gets.
let mainAccount: Omit<AccountSnapshot, 'address'>
let grants: OwnedGrant[]
let oldAccountUsdc: bigint
const NEXT_ID = '12'
const hasGrants = vi.fn(() => true)
const readAccount = vi.fn(async (address: string): Promise<AccountSnapshot> => ({
  address,
  ...mainAccount,
  ...(address !== ACCOUNT && { usdc: oldAccountUsdc }),
}))
const readOwnedGrantsAtFloor = vi.fn(async () => ({ grants, round: READ_ROUND }))
const readOverdueTickets = vi.fn(async (_args: unknown): Promise<OwnedGrantTicket[]> => [])
const endTickets = vi.fn(async (_args: unknown) => 1)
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
const sendGroup = vi.fn(async (group: algosdk.AtomicTransactionComposer) => {
  await group.gatherSignatures()
  sent.push(group.buildGroup().map((t) => t.txn))
  return { confirmedRound: READ_ROUND }
})
const operators = vi.hoisted(() => [] as unknown[])
const discovery = vi.hoisted(() => ({
  state: { snapshot: { operators: [] as unknown[] }, settled: true },
  heard: new Set<() => void>(),
}))
/** Publishes `operators` as they now are, as a refresh does. */
const refreshDiscovery = () => {
  discovery.state = { snapshot: { operators: [...operators] }, settled: true }
  for (const heard of discovery.heard) heard()
}

vi.mock('../../auth/session-provider', () => ({ useSession: () => session }))
vi.mock('../../auth/crypto-preload', () => ({ preloadSessionCrypto: () => {} }))
vi.mock('../../auth/webauthn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../auth/webauthn')>()),
  assertUserVerification: (id: string) => assertUserVerification(id),
}))
vi.mock('../../rail/rail', () => ({ getRail: () => rail }))
vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  AlgodEscrowChain: class {
    config = async () => ({ hasGrants: hasGrants() })
  },
  nextGrantId: async () => NEXT_ID,
}))
vi.mock('../chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chain')>()),
  readCheckedParams: () => readCheckedParams(),
  readAccount: (address: string) => readAccount(address),
  readBlockTxIds: (round: bigint) => readBlockTxIds(round),
}))
vi.mock('../grant-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../grant-read')>()),
  readOwnedGrantsAtFloor: () => readOwnedGrantsAtFloor(),
}))
vi.mock('../grant-tickets', () => ({
  readOverdueTickets: (args: unknown) => readOverdueTickets(args),
  endTickets: (args: unknown) => endTickets(args),
}))
vi.mock('../send-group', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../send-group')>()),
  sendAndConfirm: (group: algosdk.AtomicTransactionComposer) => sendGroup(group),
}))
vi.mock('../../algorand/algod', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../algorand/algod')>()),
  getAlgodClient: () => ({}),
  getAlgodClientNoRetry: () => ({}),
}))
vi.mock('../../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => ESCROW }))
vi.mock('../../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => 31566704n,
  resolveTicketMbr: async () => 115_300n,
}))
vi.mock('../../funding/convert', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../funding/convert')>()),
  quoteUsdcForAlgoTarget: (algo: bigint) => quoteUsdcForAlgoTarget(algo),
  convertUsdcToAlgo: (options: SwapOptions) => convertUsdcToAlgo(options),
}))
vi.mock('../../operators/discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../operators/discovery')>()),
  discoveryState: () => discovery.state,
  subscribeDiscovery: (heard: () => void) => {
    discovery.heard.add(heard)
    return () => discovery.heard.delete(heard)
  },
}))
vi.mock('../../operators/use-operator-nfd', () => ({ useOperatorNfd: () => ({}) }))
vi.mock('../handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../handoff')>()),
  isFramed: () => framed,
}))
import { listConnected } from '../app-store'
import { getApprovalState, resetApprovalForTests } from '../approve'
import { ConnectWrongNetworkError } from '../chain'
import { GroupExpiredError } from '../send-group'
import { connectCodecs } from '../connect-codecs'
import { openGrantNote } from '../fund-note'
import { ConnectPage, resetConnectPageForTests } from './connect-page'

// The site's key on grant n is the one its seed, 32 bytes of 100 + n, makes.
const seedOf = (id: string) => new Uint8Array(32).fill(100 + Number(id))
const keyOf = (id: string) => ed25519.getPublicKey(seedOf(id))
const agentOf = (id: string) => algosdk.encodeAddress(keyOf(id))

/** The site's grant 7, as an earlier approval left it: $0.25, operators 3 and 9. */
const siteGrant = (over: OwnedGrantOverrides = {}) =>
  ownedGrant({ ownerAddr: ACCOUNT, keys: [grantKey(agentOf('7'))], ...over })

const signedIn = (): Partial<SessionStub> => ({
  publicKey: new Uint8Array(32),
  address: ACCOUNT,
  hasWarmRecord: true,
  credentialId: 'c0ffee',
})

let postMessage: ReturnType<typeof vi.fn>
let view: RenderResult
let locks: ReturnType<typeof fakeLocks>

/** Opens the popup's URL, with `over` in place of the usual query. */
function open(over: Record<string, string> = {}) {
  const query = { v: '2', rail: 'algorand', origin: ORIGIN, nonce: NONCE, ...over }
  window.history.replaceState(null, '', `/connect?${new URLSearchParams(query)}`)
}

async function mount() {
  await act(async () => {
    view = render(<ConnectPage />)
  })
}

async function mountSignedIn(over: Partial<SessionStub> = {}) {
  Object.assign(session, signedIn(), over)
  await mount()
}

async function update(patch: Partial<SessionStub>) {
  Object.assign(session, patch)
  await act(async () => {
    view.rerender(<ConnectPage />)
  })
}

const approveButton = () => view.getByRole('button', { name: /^Approve$/ }) as HTMLButtonElement
const noApprove = () => expect(view.queryByRole('button', { name: /^Approve$/ })).toBeNull()

/** Presses it and waits for nothing: what follows is a run under way. */
async function press(name: RegExp) {
  // Approve stays off until the page has read the chain.
  const button = await view.findByRole('button', { name })
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
  await act(async () => {
    fireEvent.click(view.getByRole('button', { name }))
  })
}

async function click(name: RegExp) {
  await press(name)
  await waitFor(() => expect(getApprovalState().kind).not.toBe('working'))
}

const cancel = () =>
  act(async () => {
    fireEvent.click(view.getByRole('button', { name: /^Cancel$/ }))
  })

async function type(value: string) {
  const field = await view.findByRole('textbox')
  await waitFor(() => expect((field as HTMLInputElement).disabled).toBe(false))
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

const shown = (term: string) => view.getByText(term).nextElementSibling?.textContent
const TOTAL = 'Leaves your account, at most'
const TO_SPEND = 'For the app to spend'
const paragraph = (text: string) =>
  view.getByText((_text, el) => el?.tagName === 'P' && el.textContent === text)
const amountField = async (value: string, label = 'Amount, in dollars') => {
  const field = (await view.findByLabelText(label)) as HTMLInputElement
  await waitFor(() => expect(field.value).toBe(value))
  return field
}
const AFTER = 'What it can spend after you approve'
const operatorBox = (id: number) =>
  view.container.querySelector(`[data-operator-id="${id}"]`) as HTMLButtonElement
const toggleOperator = (id: number) =>
  act(async () => {
    fireEvent.click(operatorBox(id))
  })

const legs = (group: algosdk.Transaction[]) =>
  group.map((t) => {
    if (t.type === 'pay') return `pay ${t.payment?.amount}`
    if (t.type === 'axfer') return `axfer ${t.assetTransfer?.amount}`
    return `${t.type} ${t.applicationCall?.appIndex}`
  })
/** The approved operators a call in the group writes: the one 64-byte argument. */
const operatorsIn = (group: algosdk.Transaction[]) => {
  const arg = group.flatMap((t) => t.applicationCall?.appArgs ?? []).find((a) => a.length === 64)
  if (arg === undefined) return null
  const ids = algosdk.ABIType.from('uint64[8]').decode(arg) as bigint[]
  return ids.map(BigInt).filter((id) => id !== 0n)
}
const usdcSent = (group: algosdk.Transaction[]) =>
  group.find((t) => t.type === 'axfer')?.assetTransfer?.amount

const HOLDS_25 = /It is already connected, with \$0\.25 left to spend\./
const PRICED = { inputUsdPer1m: 1, outputUsdPer1m: 1, contextWindow: 1_000 }

beforeEach(() => {
  vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', ORIGIN)
  // Named here, not left to the environment: a developer's own .env.local can
  // point the build at mainnet, where an account short of ALGO swaps.
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  localStorage.clear()
  resetApprovalForTests()
  resetConnectPageForTests()
  framed = false
  rail = 'algorand'
  // Enough ALGO to pay for a grant and stay above the autoswap's refill level,
  // and a dollar of USDC above the reserve.
  mainAccount = {
    balance: 3_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: 1_100_000n,
    escrowOptedIn: true,
    round: READ_ROUND,
  }
  grants = []
  oldAccountUsdc = 0n
  operators.length = 0
  operators.push(
    ...[3, 9].map((id) => fakeOperator({ id, serves: { 'glm-5': PRICED } }, Date.now())),
    fakeOperator({ id: 4, serves: { other: PRICED } }, Date.now()),
  )
  refreshDiscovery()
  sent.length = 0
  hasGrants.mockReset().mockReturnValue(true)
  readAccount.mockClear()
  readCheckedParams.mockReset().mockResolvedValue(PARAMS)
  readOwnedGrantsAtFloor.mockReset().mockImplementation(async () => ({ grants, round: READ_ROUND }))
  readOverdueTickets.mockReset().mockResolvedValue([])
  endTickets.mockClear()
  // Reset, not cleared: a test that fails early leaves its one-off answer
  // queued, and the next would take it.
  for (const mock of [
    quoteUsdcForAlgoTarget,
    convertUsdcToAlgo,
    sendGroup,
    assertUserVerification,
  ]) {
    mock.mockReset()
  }
  readBlockTxIds.mockReset().mockResolvedValue([])
  postMessage = vi.fn()
  Object.defineProperty(window, 'opener', {
    value: { postMessage, closed: false },
    configurable: true,
  })
  locks = fakeLocks()
  Object.defineProperty(navigator, 'locks', { value: locks.locks, configurable: true })
  open()
  session = {
    ready: true,
    publicKey: null,
    address: null,
    hasWarmRecord: false,
    credentialId: null,
    client: {
      connectGrantSeed: vi.fn(async (_origin: string, id: string) => ({
        seed: seedOf(id),
        publicKey: keyOf(id),
      })),
      connectGrantKeys: vi.fn(async (_origin: string, ids: string[]) => ({
        keys: ids.map(keyOf),
        lease: new Uint8Array(32).fill(8),
      })),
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
    await mountSignedIn()
    expect(view.getByText(/not one that can connect to ZeroSignal yet/)).toBeTruthy()
    // The domain the app gave parsed, so the user is told which app it was.
    expect(view.getByText('app.example.com')).toBeTruthy()
    expect(view.getByText('You can close this window.')).toBeTruthy()
    noApprove()
    expect(view.queryByRole('button', { name: /Continue with passkey/ })).toBeNull()
    expect(session.client?.connectGrantKeys).not.toHaveBeenCalled()
  })

  // The network the policy is asked about must be the one the build pays on:
  // a local origin shares its key with every app on that port, which only
  // matters where the key can spend real money.
  it('refuses a local origin under * on mainnet, and allows it on testnet', async () => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
    open({ origin: 'https://localhost' })
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    await mountSignedIn()
    expect(view.getByText(/not one that can connect to ZeroSignal yet/)).toBeTruthy()
    noApprove()
    cleanup()

    resetConnectPageForTests()
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    await mount()
    expect(approveButton()).toBeTruthy()
  })
})

describe('/connect, the request', () => {
  // A request the parser refuses never reaches the origin policy, and must
  // say why it was refused, not that the app isn't allowed.
  it.each([
    ['version 1', { v: '1' }, /connects to ZeroSignal in an older way that is no longer supported/],
    ['a later version', { v: '3' }, /version of ZeroSignal Connect this site does not speak/],
    ['a cap it cannot read', { cap: '5.00' }, /asked for an amount this site could not read/],
    ['a model it cannot read', { model: '' }, /asked for AI models in a way this site could not/],
  ])('says why it refuses %s, and offers nothing', async (_name, query, copy) => {
    open(query as unknown as Record<string, string>)
    await mountSignedIn()
    expect(view.getByText(copy)).toBeTruthy()
    expect(view.queryByText(/not one that can connect/)).toBeNull()
    noApprove()
  })

  // The app's connect() refuses a token for the wrong network only once it
  // has the reply, which is after the user paid for it: the popup must stop
  // here, with nothing read and nothing to approve.
  describe('for another network', () => {
    beforeEach(() => vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet'))

    it('refuses before Approve and names both networks', async () => {
      open({ network: 'testnet' })
      await mountSignedIn()
      expect(
        view.getByText('This app asked for testnet, but this site is on mainnet.'),
      ).toBeTruthy()
      noApprove()
      expect(readCheckedParams).not.toHaveBeenCalled()
      expect(readAccount).not.toHaveBeenCalled()
      expect(readOwnedGrantsAtFloor).not.toHaveBeenCalled()
    })

    it('repeats nothing of a network name it does not know', async () => {
      open({ network: 'betanet' })
      await mountSignedIn()
      expect(
        view.getByText(
          'This app asked for a network this site is not on. This site is on mainnet.',
        ),
      ).toBeTruthy()
      expect(view.queryByText(/betanet/)).toBeNull()
      noApprove()
    })

    it('says so even for an app that may not connect', async () => {
      vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://other.example.com')
      open({ network: 'testnet' })
      await mountSignedIn()
      expect(view.getByText(/This app asked for testnet/)).toBeTruthy()
      expect(view.queryByText(/not one that can connect/)).toBeNull()
    })

    it('takes a request that names this build’s network', async () => {
      open({ network: 'mainnet' })
      await mountSignedIn()
      expect(approveButton()).toBeTruthy()
    })
  })

  // The HydrationGate remounts the page mid-flow. The request the user was
  // shown is the one that gets the key, whatever the URL says by then.
  it('keeps the request it first read across a remount', async () => {
    await mountSignedIn()
    cleanup()
    open({ origin: 'https://other.example.com', nonce: 'BBBBBBBBBBBBBBBBBBBBBB' })
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
    await mount()
    await click(/^Approve$/)
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'approved', nonce: NONCE }),
      ORIGIN,
    )
  })

  it('offers nothing when no app opened the window', async () => {
    Object.defineProperty(window, 'opener', { value: null, configurable: true })
    await mountSignedIn()
    expect(view.getByText(/only works in the window an app opens/)).toBeTruthy()
    noApprove()
  })

  it('keeps Approve off while the session has no worker client', async () => {
    await mountSignedIn({ client: null })
    expect(approveButton().disabled).toBe(true)
    await act(async () => {
      fireEvent.click(approveButton())
    })
    expect(assertUserVerification).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
  })

  // The token says which network and escrow its grant is on, and approve's own
  // origin check is asked about the same one.
  it.each(['mainnet', 'testnet'] as const)(
    'hands out a %s token when the build pays on it',
    async (network) => {
      vi.stubEnv('VITE_ALGOD_NETWORK', network)
      await mountSignedIn()
      await click(/^Approve$/)
      const [reply] = postMessage.mock.calls[0]
      expect(reply.status).toBe('approved')
      expect(parseGrantToken(reply.grantToken)).toMatchObject({
        network,
        escrow: ESCROW.toString(),
        grantId: NEXT_ID,
        address: agentOf(NEXT_ID),
      })
    },
  )
})

describe('/connect, framed', () => {
  it('offers nothing inside another page, opener or not', async () => {
    framed = true
    await mountSignedIn()
    expect(view.getByText(/only runs in a window of its own/)).toBeTruthy()
    expect(view.queryByRole('button')).toBeNull()
  })
})

// Approve makes and funds the app's grant before it hands the token over.
describe('/connect, a new grant', () => {
  it('is made, funded and given the site’s key in one group the user’s account signs', async () => {
    await mountSignedIn()
    await type('0.25')
    await click(/^Approve$/)

    expect(sent).toHaveLength(1)
    const group = sent[0]
    expect([...legs(group)].sort()).toEqual([
      `appl ${ESCROW}`,
      `appl ${ESCROW}`,
      'axfer 250000',
      // The key's box; the grant's box and four tickets' deposit.
      'pay 544900',
      'pay 61300',
    ])
    expect(new Set(group.map((t) => t.sender.toString()))).toEqual(new Set([ACCOUNT]))
    const escrow = algosdk.getApplicationAddress(ESCROW).toString()
    for (const t of group) {
      const to = t.payment?.receiver ?? t.assetTransfer?.receiver
      if (to !== undefined) expect(to.toString()).toBe(escrow)
    }
    expect(session.sign).toHaveBeenCalledTimes(5)
    expect(session.client?.connectGrantSeed).toHaveBeenCalledExactlyOnceWith(ORIGIN, NEXT_ID)
    expect(postMessage).toHaveBeenCalledTimes(1)
  })

  it('is recorded on this device, and its site sealed onto the group', async () => {
    await mountSignedIn()
    await click(/^Approve$/)
    const { store, note } = await connectCodecs(session.client!, ACCOUNT)
    expect((await listConnected('c0ffee', store)).grants).toContainEqual(
      expect.objectContaining({ network: 'testnet', origin: ORIGIN, grantId: NEXT_ID }),
    )
    expect(
      await openGrantNote(sent[0][0].note, { escrowAppId: ESCROW, owner: ACCOUNT }, note),
    ).toEqual({ origin: ORIGIN, grantId: NEXT_ID })
  })

  it('can pay the operators ticked, and no others', async () => {
    await mountSignedIn()
    await view.findByRole('group', { name: 'It can only pay these operators' })
    expect([3, 4, 9].map((id) => operatorBox(id).getAttribute('aria-checked'))).toEqual([
      'true',
      'true',
      'true',
    ])
    await toggleOperator(9)
    await click(/^Approve$/)
    expect([...operatorsIn(sent[0])!].sort()).toEqual([3n, 4n])
  })

  // The contract reads an empty list as any operator, so the page never sends one.
  it('is not made for no operator, or for none that serves what the app needs', async () => {
    open({ model: 'glm-5' })
    await mountSignedIn()
    await amountField('1.00')
    expect(view.getByText('Doesn’t serve the models this app needs')).toBeTruthy()
    await toggleOperator(3)
    expect(approveButton().disabled).toBe(false)
    await toggleOperator(9)
    expect(view.getByText('This app needs glm-5. Pick an operator that serves it.')).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
    await toggleOperator(4)
    expect(view.getByText('Pick at least one operator.')).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
  })

  it('is funded before the page asks for the key', async () => {
    const order: string[] = []
    sendGroup.mockImplementationOnce(async () => {
      order.push('fund')
      return { confirmedRound: READ_ROUND }
    })
    session.client!.connectGrantSeed.mockImplementationOnce(async () => {
      order.push('key')
      return { seed: seedOf(NEXT_ID), publicKey: keyOf(NEXT_ID) }
    })
    await mountSignedIn()
    await click(/^Approve$/)
    expect(order).toEqual(['fund', 'key'])
  })

  it('hands out no token when the group fails, and the page reads the chain again', async () => {
    sendGroup.mockRejectedValueOnce(new Error('rejected'))
    await mountSignedIn()
    await amountField('1.00')
    expect(readAccount).toHaveBeenCalledTimes(1)
    await click(/^Approve$/)
    expect(session.client?.connectGrantSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    expect(view.getByText(/Could not confirm the payment/)).toBeTruthy()
    // One on Approve and a third, so the figures on the page are the chain's
    // again.
    await waitFor(() => expect(readAccount).toHaveBeenCalledTimes(3))
    // The retry: its own read under the lock, and no second one by the page
    // racing it.
    await click(/^Approve$/)
    expect(readAccount).toHaveBeenCalledTimes(4)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  it('holds the account’s lock, by its address, for the approval', async () => {
    await mountSignedIn()
    await click(/^Approve$/)
    expect(locks.requests.map((r) => r.name)).toEqual([`zs-connect:${ACCOUNT}`])
    expect(locks.requests[0].options.mode).toBe('exclusive')
    expect(locks.held.size).toBe(0)
  })

  it('shows what will leave the account before Approve, and what each part is', async () => {
    await mountSignedIn()
    await type('0.25')
    // 611,200 µALGO: rounded up, so the cost is never quoted low.
    expect(shown(TOTAL)).toBe('$0.25 and 0.612 ALGO')
    expect(view.getByText('The app can only spend it on AI requests.')).toBeTruthy()
    expect(view.getByText(/It can’t take the money out, send it elsewhere/)).toBeTruthy()
    // The rows behind the total are there for the asking, never in the way.
    expect(view.queryByText(TO_SPEND)).toBeNull()
    await openDetails()
    expect(shown(TO_SPEND)).toBe('$0.25')
    expect(shown('Setup deposit')).toBe('0.612 ALGO')
    expect(
      view.getByText(
        'ALGO is the network’s own coin. All of this but the network’s fees is locked while the app is connected. The app can’t spend it, and it comes back to you when you switch the app off.',
      ),
    ).toBeTruthy()
    expect(view.queryByText('Converted to ALGO first')).toBeNull()
  })

  it('starts at a dollar when the app names no amount', async () => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    await mountSignedIn()
    await amountField('1.00')
    expect(view.getByText('Let it spend up to')).toBeTruthy()
    expect(view.getByText(/^Up to \$5\.00$/)).toBeTruthy()
    expect(view.getByText('It wants to pay for AI requests from your balance.')).toBeTruthy()
    expect(view.queryByText(/already connected/)).toBeNull()
  })

  it('starts at what the app asked for, and says so', async () => {
    open({ cap: '500000' })
    await mountSignedIn()
    await amountField('0.50')
    expect(view.getByText(/The app asked for \$0\.50/)).toBeTruthy()
    await click(/^Approve$/)
    expect(usdcSent(sent[0])).toBe(500_000n)
  })

  // The app's word is a suggestion; the account's limit is not. A limit to the
  // micro-dollar reads as noise; written down to the cent it is still within
  // the limit, so Approve stays on.
  it('starts no higher than the account can give, written down to the cent', async () => {
    open({ cap: '999000000' })
    mainAccount = { ...mainAccount, usdc: 1_311_755n }
    await mountSignedIn()
    await amountField('1.21')
    expect(view.getByText(/^Up to \$1\.21$/)).toBeTruthy()
    expect(view.getByText(/^The app asked for \$999\.00$/)).toBeTruthy()
    expect(approveButton().disabled).toBe(false)
  })

  it.each([
    ['past what the account can give', '1.01', /more than your account can give this app/],
    ['that is no amount', 'lots', /Enter an amount in dollars/],
    ['of nothing, which no app could use', '0', null],
  ])('keeps Approve off for an amount %s', async (_name, typed, copy) => {
    await mountSignedIn()
    await amountField('1.00')
    await type(typed)
    if (copy !== null) expect(view.getByText(copy)).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
    await type('1.00')
    expect(approveButton().disabled).toBe(false)
  })

  // The only amount there is, $0.00, is refused nothing by itself.
  it('says to add funds when the account has nothing to give', async () => {
    mainAccount = { ...mainAccount, usdc: 0n }
    await mountSignedIn()
    await view.findByText(/^Up to \$0\.00$/)
    expect(
      view.getByText('Add funds to your ZeroSignal account before connecting an app.'),
    ).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
  })

  // Discovery refreshes the list every minute, and one can land while the
  // passkey is being asked.
  it('pays the operators on screen at the click, whatever is found meanwhile', async () => {
    let verified!: () => void
    assertUserVerification.mockImplementationOnce(
      () => new Promise<void>((resolve) => (verified = resolve)),
    )
    await mountSignedIn()
    await waitFor(() => expect(operatorBox(9).getAttribute('aria-checked')).toBe('true'))
    await press(/^Approve$/)
    const ticked = () =>
      [3, 4, 9, 12].filter((id) => operatorBox(id)?.getAttribute('aria-checked') === 'true')
    const before = ticked()
    operators.push(fakeOperator({ id: 12, serves: { 'glm-5': PRICED } }, Date.now()))
    await act(async () => refreshDiscovery())
    expect(operatorBox(12)).toBeTruthy()
    expect(ticked()).toEqual(before)
    await act(async () => verified())
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
    expect([...operatorsIn(sent[0])!].map(Number).sort((a, b) => a - b)).toEqual(before)
  })
})

describe('/connect, an app that is connected already', () => {
  beforeEach(() => {
    grants = [siteGrant()]
  })

  it('gets its token again, and nothing is signed when it has what it needs', async () => {
    await mountSignedIn()
    expect(await view.findByText(HOLDS_25)).toBeTruthy()
    expect(view.getByText(/Nothing more will be sent/)).toBeTruthy()
    // One cost card: the $0.00, not a total beside it.
    expect(view.getAllByText(TOTAL)).toHaveLength(1)
    expect(view.queryByRole('button', { name: /^Details$/ })).toBeNull()
    await click(/^Approve$/)
    expect(sent).toHaveLength(0)
    expect(session.sign).not.toHaveBeenCalled()
    expect(parseGrantToken(postMessage.mock.calls[0][0].grantToken)).toMatchObject({
      grantId: '7',
      address: agentOf('7'),
    })
  })

  // It may have lost its token, and an account with nothing to give is no
  // reason to keep it from it.
  it('gets its token again with its grant spent and nothing to add to it', async () => {
    grants = [siteGrant({ usdcBalance: 0n })]
    mainAccount = { ...mainAccount, usdc: 0n }
    await mountSignedIn()
    expect(await view.findByText(/already connected, with \$0\.00 left to spend/)).toBeTruthy()
    expect(
      view.getByText('Nothing more will be sent, and it has nothing left to spend.'),
    ).toBeTruthy()
    expect(view.queryByText(/Add funds/)).toBeNull()
    await click(/^Approve$/)
    expect(sent).toHaveLength(0)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  // What an app has left is rarely a round figure, and rounded down it is less
  // than it holds, which the sheet warns of.
  it('starts on exactly what it holds when nothing can be added', async () => {
    grants = [siteGrant({ usdcBalance: 253_912n })]
    mainAccount = { ...mainAccount, usdc: 0n }
    await mountSignedIn()
    await amountField('0.253912', `${AFTER}, in dollars`)
    expect(view.queryByText(/this can’t take any back/)).toBeNull()
    expect(approveButton().disabled).toBe(false)
  })

  it('is topped up by the difference, to its own grant', async () => {
    await mountSignedIn()
    await type('0.75')
    expect(shown(TOTAL)).toBe('$0.50 and 0.003 ALGO')
    await openDetails()
    expect(shown('Network fees')).toBe('0.003 ALGO')
    await click(/^Approve$/)
    expect(usdcSent(sent[0])).toBe(500_000n)
    expect(operatorsIn(sent[0])).toBeNull()
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  // It starts on the ones its grant pays, whatever is active, and a change
  // costs a fee and moves no money.
  it('keeps its operators until the user changes them', async () => {
    await mountSignedIn()
    await view.findByText(HOLDS_25)
    await waitFor(() => expect(operatorBox(4).getAttribute('aria-checked')).toBe('false'))
    await toggleOperator(4)
    expect(shown(TOTAL)).toBe('0.001 ALGO')
    await click(/^Approve$/)
    expect(legs(sent[0])).toEqual([`appl ${ESCROW}`])
    expect([...operatorsIn(sent[0])!].sort()).toEqual([3n, 4n, 9n])
  })

  it('has a short setup deposit made up before it gets its token', async () => {
    grants = [siteGrant({ algoBalance: 230_600n })]
    await mountSignedIn()
    await view.findByText(HOLDS_25)
    await openDetails()
    expect(shown('Setup deposit')).toBe('0.234 ALGO')
    expect(shown(TOTAL)).toBe('0.234 ALGO')
    expect(view.queryByText(TO_SPEND)).toBeNull()
    expect(view.queryByText(/Nothing more will be sent/)).toBeNull()
    await click(/^Approve$/)
    expect(legs(sent[0])).toContain('pay 230600')
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  // The app's key holds no coin to refund them with.
  it('has requests no node answered refunded, at a cost it showed', async () => {
    grants = [siteGrant({ openTickets: 1n })]
    const stuck = { verdict: 'refundInactive' } as OwnedGrantTicket
    readOverdueTickets.mockResolvedValue([stuck])
    await mountSignedIn()
    await view.findByText(HOLDS_25)
    expect(shown(TOTAL)).toBe('0.001 ALGO')
    await click(/^Approve$/)
    expect(sent).toHaveLength(0)
    expect(endTickets).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ owner: ACCOUNT, tickets: [stuck] }),
    )
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  // The grant's balance can be raised here, never lowered.
  it('starts no lower than what it holds, whatever the app asked for', async () => {
    open({ cap: '100000' })
    await mountSignedIn()
    await amountField('0.25', `${AFTER}, in dollars`)
    expect(view.getByText('It can spend, after you approve')).toBeTruthy()
  })

  // The ruler shows the balance Approve acts on, not the smaller figure in the
  // field.
  it('keeps the needle at what it holds when less than that is typed', async () => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    await mountSignedIn()
    const field = await amountField('0.25', `${AFTER}, in dollars`)
    const atHeld = view.getByTestId('amount-scale-needle').style.left
    const kept = /^It already has \$0\.25, and this can’t take any back\./
    expect(view.queryByText(kept)).toBeNull()
    await type('0.10')
    expect(view.getByTestId('amount-scale-needle').style.left).toBe(atHeld)
    // The field alone would read as the app being cut to $0.10.
    expect(view.getByText(kept)).toBeTruthy()
    const ruler = view.getByRole('slider', { name: AFTER }) as HTMLInputElement
    expect(ruler.getAttribute('aria-valuetext')).toBe('$0.25')
    fireEvent.change(ruler, { target: { value: ruler.max } })
    fireEvent.change(ruler, { target: { value: ruler.min } })
    expect(field.value).toBe('0.25')
  })
})

// An earlier version gave apps an account of their own, which connecting
// again leaves as it is.
describe('/connect, an app with an account from an earlier version', () => {
  it('says how much is in it and how to get it back', async () => {
    const { store } = await connectCodecs(session.client!, ACCOUNT)
    await saveCardRow(
      'c0ffee-old',
      {
        network: 'testnet',
        origin: ORIGIN,
        generation: 0,
        cardAddress: algosdk.encodeAddress(new Uint8Array(32).fill(1)),
      },
      store,
    )
    oldAccountUsdc = 2_500_000n
    await mountSignedIn({ credentialId: 'c0ffee-old' })
    expect(
      await view.findByText(
        'This app also has $2.50 in an account an earlier version gave it. Switch that off in Settings → App accounts to get the money back.',
      ),
    ).toBeTruthy()
  })

  it('says nothing of one when this device recorded none', async () => {
    oldAccountUsdc = 2_500_000n
    await mountSignedIn()
    await amountField('1.00')
    expect(view.queryByText(/an account an earlier version gave it/)).toBeNull()
  })
})

describe('/connect, paying for the setup from USDC', () => {
  // testnet has no router to buy ALGO from.
  it('says the account needs ALGO off mainnet, and never asks the router', async () => {
    mainAccount = { ...mainAccount, balance: 900_000n }
    await mountSignedIn()
    expect(await view.findByText(/needs more ALGO to set this app up/)).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
    expect(quoteUsdcForAlgoTarget).not.toHaveBeenCalled()
    expect(convertUsdcToAlgo).not.toHaveBeenCalled()
  })

  describe('on mainnet', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      mainAccount = { ...mainAccount, balance: 1_000_000n }
    })
    const swapLands = () => {
      mainAccount = { ...mainAccount, balance: 1_640_000n, usdc: 970_000n }
    }

    it('prices the swap, runs it, then funds', async () => {
      convertUsdcToAlgo.mockImplementationOnce(async () => {
        swapLands()
        return { usdcBaseUnits: 0n, algoMicroalgos: 0n, confirmedRound: READ_ROUND }
      })
      await mountSignedIn()
      await type('0.25')
      // The total is the most it can take: the swap at the top of its 5% drift.
      // And the ALGO it may end without: the swap is held to 0.6112 ALGO less
      // 1% slippage, against the group's 0.6112 and the swap's fees.
      expect(shown(TOTAL)).toBe('$0.39 and 0.017 ALGO')
      expect(view.getByText('Includes about $0.13 converted to ALGO')).toBeTruthy()
      // The swap is its own row: what it spends, what it buys, and what of that
      // the account keeps (it is padded 3% over the 0.6112 ALGO the group takes).
      await openDetails()
      expect(shown('Converted to ALGO first')).toContain('about $0.13 of your USDC')
      expect(shown('Converted to ALGO first')).toContain('for about 0.629 ALGO')
      expect(
        view.getByText('about 0.018 ALGO of what is converted stays in your account'),
      ).toBeTruthy()
      expect(
        view.getByText(
          'Your account doesn’t hold the ALGO for the deposit, so some USDC buys it first. The total allows for the rate moving.',
        ),
      ).toBeTruthy()
      await click(/^Approve$/)
      expect(convertUsdcToAlgo).toHaveBeenCalledTimes(1)
      expect(sent).toHaveLength(1)
      expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
    })

    // The label is the user's only sign that the popup is waiting on the chain
    // and has not stalled.
    it('says it is confirming while it looks for a swap whose send threw, then funds', async () => {
      convertUsdcToAlgo.mockImplementationOnce(async (options) => {
        options.onSigned?.({ txIds: ['SWAPLEG'], firstValid: READ_ROUND, lastValid: READ_ROUND })
        swapLands()
        throw new Error('the confirmation was lost')
      })
      let found: (ids: string[]) => void = () => {}
      readBlockTxIds.mockImplementationOnce(
        () => new Promise<string[]>((resolve) => (found = resolve)),
      )
      await mountSignedIn()
      await type('0.25')
      await press(/^Approve$/)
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

    // The swap is sized to refill the account, so it can buy less ALGO than the
    // group takes. The account's ALGO then goes down, and the card says so.
    it('says the account’s ALGO goes down when the swap buys less than the group takes', async () => {
      mainAccount = { ...mainAccount, balance: 1_050_000n }
      await mountSignedIn()
      await type('0.25')
      expect(shown(TOTAL)).toBe('$0.38 and 0.066 ALGO')
    })

    it('says the price could not be had when the router fails', async () => {
      quoteUsdcForAlgoTarget.mockRejectedValueOnce(new Error('router 503'))
      await mountSignedIn()
      expect(
        await view.findByText('Could not get a price for converting USDC to ALGO. Try again.'),
      ).toBeTruthy()
      expect(approveButton().disabled).toBe(true)
    })
  })
})

it('/connect offers no Approve to a passkey that pays on Solana', async () => {
  rail = 'solana'
  await mountSignedIn()
  expect(view.getByText(/This passkey pays on Solana/)).toBeTruthy()
  noApprove()
  expect(readAccount).not.toHaveBeenCalled()
  // The app still hears that it is not getting a key.
  await cancel()
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 'denied' }),
    ORIGIN,
  )
  expect(view.getByText('Not connected')).toBeTruthy()
})

// What the card shows is what the user agrees to, and what it passes to
// approve() is the most an approval may then take.
describe('/connect, held to what it showed', () => {
  const expectNothingSigned = () => {
    expect(sent).toHaveLength(0)
    expect(session.sign).not.toHaveBeenCalled()
    expect(convertUsdcToAlgo).not.toHaveBeenCalled()
    expect(session.client?.connectGrantSeed).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    expect(view.getByText(/cost has changed since this page loaded/)).toBeTruthy()
  }

  // The app can spend its grant after the page has read it, which would turn
  // the cent the user was shown into the whole target.
  it('for the USDC the app gets', async () => {
    grants = [siteGrant()]
    await mountSignedIn()
    await type('0.26')
    await openDetails()
    expect(shown(TO_SPEND)).toBe('$0.01')
    grants = [siteGrant({ usdcBalance: 0n })]
    await click(/^Approve$/)
    expectNothingSigned()
    // And the page then shows what an approval would send now.
    await waitFor(() => expect(shown(TO_SPEND)).toBe('$0.26'))
  })

  it('for the ALGO', async () => {
    grants = [siteGrant()]
    await mountSignedIn()
    await type('0.26')
    await openDetails()
    expect(shown('Network fees')).toBe('0.003 ALGO')
    grants = [siteGrant({ algoBalance: 115_300n })]
    await click(/^Approve$/)
    expectNothingSigned()
  })

  // The swap's allowance is not room for the app to take more.
  it('for the USDC the app gets, beside a swap', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 800_000n }
    grants = [siteGrant({ usdcBalance: 10_000n, algoBalance: 0n })]
    await mountSignedIn()
    await type('0.25')
    await openDetails()
    expect(shown(TO_SPEND)).toBe('$0.24')
    expect(view.getByText('Converted to ALGO first')).toBeTruthy()
    grants = [siteGrant({ usdcBalance: 0n, algoBalance: 0n })]
    await click(/^Approve$/)
    expectNothingSigned()
  })

  it('for the swap, give or take 5%', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    await mountSignedIn()
    await type('0.25')
    await openDetails()
    expect(view.getByText('Converted to ALGO first')).toBeTruthy()
    // A fifth dearer by the time of the click.
    quoteUsdcForAlgoTarget.mockImplementationOnce(async (algo) => (algo * 240_000n) / 1_000_000n)
    await click(/^Approve$/)
    expectNothingSigned()
  })
})

// The ruler is a second way to fill the field. It holds no amount of its own:
// what it writes is what the field shows and what Approve sends.
describe('/connect, the ruler', () => {
  beforeEach(() => {
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
  })

  it('writes its amount into the field, and Approve sends that amount', async () => {
    await mountSignedIn()
    const field = await amountField('1.00')
    const ruler = view.getByRole('slider', { name: 'Amount' }) as HTMLInputElement
    expect(ruler.getAttribute('aria-valuetext')).toBe('$1.00')
    fireEvent.change(ruler, { target: { value: '23' } })
    expect(field.value).toBe('2.30')
    expect(ruler.getAttribute('aria-valuetext')).toBe('$2.30')
    await click(/^Approve$/)
    expect(usdcSent(sent[0])).toBe(2_300_000n)
  })

  it('sends the amount a drag leaves in the field', async () => {
    await mountSignedIn()
    const field = await amountField('1.00')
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
    expect(usdcSent(sent[0])).toBe(3_500_000n)
  })

  it('moves its needle with what is typed', async () => {
    await mountSignedIn()
    await amountField('1.00')
    await type('2.5')
    expect(view.getByTestId('amount-scale-needle').style.left).toBe('50%')
  })

  it('ends at the limit the sheet shows, and Approve takes it', async () => {
    mainAccount = { ...mainAccount, usdc: 1_311_755n }
    await mountSignedIn()
    const field = await amountField('1.00')
    const ruler = view.getByRole('slider', { name: 'Amount' }) as HTMLInputElement
    fireEvent.change(ruler, { target: { value: ruler.max } })
    expect(field.value).toBe('1.21')
    expect(view.getByText(/^Up to \$1\.21$/)).toBeTruthy()
    expect(approveButton().disabled).toBe(false)
  })

  it('is not drawn when the account has nothing to give', async () => {
    mainAccount = { ...mainAccount, usdc: 0n }
    await mountSignedIn()
    await view.findByText(/^Up to \$0\.00$/)
    expect(view.queryByRole('slider')).toBeNull()
  })

  // The mark says where the app's figure is among the amounts on offer. Where
  // this approval can't give that figure, there is no such place.
  it('marks what the app asked where the approval can give it', async () => {
    open({ cap: '500000' })
    await mountSignedIn()
    await view.findByRole('slider')
    expect(view.getByTestId('amount-scale-asked').style.left).toBe('10%')
  })

  it.each([
    ['over the limit', '999000000', []],
    ['under what the app already has', '100000', [siteGrant()]],
  ])('draws no mark for an amount %s', async (_name, cap, held) => {
    open({ cap })
    grants = held
    await mountSignedIn()
    await view.findByRole('slider')
    expect(view.queryByTestId('amount-scale-asked')).toBeNull()
    expect(view.getByText(/^The app asked for \$/)).toBeTruthy()
  })
})

describe('/connect, the sheet', () => {
  // The header shows which account the window is signed in to, with the same
  // picture the chat's profile menu draws for it. It is decoration beside the
  // address, so it is hidden from a screen reader, which hears the address.
  it('draws the account’s avatar beside its address in the header', async () => {
    await mountSignedIn()
    await view.findByRole('textbox')
    const header = view.container.querySelector('header')!
    expect(header.textContent).toContain(`${ACCOUNT.slice(0, 6)}…${ACCOUNT.slice(-4)}`)
    const avatar = header.querySelector('span[aria-hidden="true"] svg')
    expect(avatar?.getAttribute('class')).toContain('size-4.5')
  })

  // While the account is being read the sheet already has its final shape: a
  // ruler with no needle, what the app asked where that caption will stay, and
  // a block where the amount will be. Nothing on it can be moved or approved.
  it('opens with a ruler at rest and no amount, then fills both in', async () => {
    open({ cap: '500000' })
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    const read = readAccount.getMockImplementation()!
    let answer = () => {}
    readAccount.mockImplementationOnce(async (address: string) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return read(address)
    })
    await mountSignedIn()
    const field = (await view.findByRole('textbox')) as HTMLInputElement
    expect(view.getByTestId('amount-scale-loading')).toBeTruthy()
    expect(view.queryByRole('slider')).toBeNull()
    expect(field.value).toBe('')
    expect(field.disabled).toBe(true)
    expect(field.className).toContain('animate-pulse')
    expect(view.getByText(/^The app asked for \$0\.50$/)).toBeTruthy()
    expect(view.queryByText(/^Up to/)).toBeNull()
    expect(approveButton().disabled).toBe(true)

    await act(async () => {
      answer()
    })
    await amountField('0.50')
    expect(view.queryByTestId('amount-scale-loading')).toBeNull()
    expect(view.getByRole('slider')).toBeTruthy()
    expect(field.className).not.toContain('animate-pulse')
    expect(view.getByText(/^Up to \$5\.00$/)).toBeTruthy()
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
    await mountSignedIn()
    const field = await amountField('1.00')
    await type(typed)
    const sizes = [...field.classList].filter((c) => /^text-\[\d+px\]$/.test(c))
    expect(sizes).toEqual([size])
  })

  // A figure or an operator changed now would not be in the approval.
  it('locks the amount, the ruler and the operators while an approval is under way', async () => {
    let land!: () => void
    sendGroup.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (land = resolve))
      return { confirmedRound: READ_ROUND }
    })
    mainAccount = { ...mainAccount, usdc: 5_100_000n }
    await mountSignedIn()
    await amountField('1.00')
    const disabled = () =>
      [view.getByRole('textbox'), view.getByRole('slider'), operatorBox(3)].map(
        (el) => (el as HTMLInputElement).disabled,
      )
    expect(disabled()).toEqual([false, false, false])
    await press(/^Approve$/)
    // Verifying, checking, sending, finishing.
    expect(await view.findByText('Sending · 3 of 4')).toBeTruthy()
    expect(disabled()).toEqual([true, true, true])
    expect((view.getByRole('button', { name: /^Cancel$/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await act(async () => land())
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })

  // While the passkey is still being asked, nothing has been approved yet.
  it('keeps what the app can do up, and claims no approval, while the passkey is asked', async () => {
    let verified: () => void = () => {}
    assertUserVerification.mockImplementationOnce(
      () => new Promise<void>((resolve) => (verified = resolve)),
    )
    await mountSignedIn()
    await press(/^Approve$/)
    expect(await view.findByText('Verifying · 1 of 4')).toBeTruthy()
    expect(view.queryByText('Approved with your passkey')).toBeNull()
    expect(view.getByText('The app can only spend it on AI requests.')).toBeTruthy()
    await act(async () => verified())
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })
})

describe('/connect, reading the chain', () => {
  it.each([
    [
      'the node does not answer',
      () => readOwnedGrantsAtFloor.mockRejectedValue(new Error('algod unreachable')),
      'Could not read what this app already has.',
    ],
    [
      'the session is another account’s',
      () => session.client!.status.mockResolvedValue({ publicKey: new Uint8Array(32).fill(9) }),
      'Your ZeroSignal account changed in another tab. Close this window and connect again.',
    ],
    [
      'the node serves another network',
      () => readCheckedParams.mockRejectedValue(new ConnectWrongNetworkError('testnet')),
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
    ],
    [
      'the escrow there has no grants yet',
      () => hasGrants.mockReturnValue(false),
      'Apps can’t connect on this network yet.',
    ],
  ])('says why, and offers no Approve, when %s', async (_name, fail, copy) => {
    fail()
    await mountSignedIn()
    expect(await view.findByText(copy)).toBeTruthy()
    expect(approveButton().disabled).toBe(true)
    // Nothing is offered, so nothing is said of what the app could do.
    expect(view.queryByText('The app can only spend it on AI requests.')).toBeNull()
    expect(view.queryByRole('checkbox')).toBeNull()
  })

  it('reads again on Try again', async () => {
    readOwnedGrantsAtFloor.mockRejectedValueOnce(new Error('algod unreachable'))
    await mountSignedIn()
    await click(/Try again/)
    await click(/^Approve$/)
    expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
  })

  it.each(['answers', 'fails'])(
    'keeps the newer read when an older one %s after it',
    async (how) => {
      let resolve: (a: AccountSnapshot) => void = () => {}
      let reject: (e: unknown) => void = () => {}
      readAccount.mockImplementationOnce(
        () => new Promise<AccountSnapshot>((res, rej) => ([resolve, reject] = [res, rej])),
      )
      mainAccount = { ...mainAccount, usdc: 5_100_000n }
      await mountSignedIn()
      // A second read starts while the first is still out.
      await update({ sign: vi.fn(async () => new Uint8Array(64).fill(1)) })
      expect(await view.findByText(/^Up to \$5\.00$/)).toBeTruthy()
      await act(async () => {
        if (how === 'fails') reject(new Error('timed out'))
        else resolve({ address: ACCOUNT, ...mainAccount, usdc: 1_100_000n })
        await new Promise((r) => setTimeout(r, 0))
      })
      expect(view.getByText(/^Up to \$5\.00$/)).toBeTruthy()
      expect(view.queryByText(/Could not read/)).toBeNull()
    },
  )

  // The read at the failure is too early to see a swap that lands late, or
  // the other tab selling its ALGO back.
  it('reads once more half a minute after a failed approval, unless the user retries first', async () => {
    const timers = vi.spyOn(window, 'setTimeout')
    const cleared = vi.spyOn(window, 'clearTimeout')
    try {
      sendGroup.mockRejectedValueOnce(new Error('rejected'))
      await mountSignedIn()
      await click(/^Approve$/)
      await waitFor(() => expect(readAccount).toHaveBeenCalledTimes(3))
      const at = timers.mock.calls.findIndex(([, ms]) => ms === 30_000)
      const timer = timers.mock.results[at].value as number
      await act(async () => (timers.mock.calls[at][0] as () => void)())
      await waitFor(() => expect(readAccount).toHaveBeenCalledTimes(4))

      expect(cleared).not.toHaveBeenCalledWith(timer)
      await click(/^Approve$/)
      expect(cleared).toHaveBeenCalledWith(timer)
      expect(postMessage.mock.calls[0][0]).toMatchObject({ status: 'approved' })
    } finally {
      timers.mockRestore()
      cleared.mockRestore()
    }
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
      ORIGIN,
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
    open({ cap: '500000', name: 'Acme' })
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
  const mountLocked = async () => {
    Object.assign(session, { hasWarmRecord: true })
    await mount()
  }

  // The chat's lock panel asked for the passkey before naming the app.
  it('names the app and what it asks for before any passkey prompt', async () => {
    open({ cap: '500000', name: 'Acme' })
    await mountLocked()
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
    await mountLocked()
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
    await mountLocked()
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
    await mountLocked()
    expect(document.activeElement).toBe(view.getByRole('button', { name: /Unlock with passkey/ }))
    expect(session.warmStart).not.toHaveBeenCalled()
  })

  // The screen is gone the moment the session arrives, so nothing in this
  // window could have reported an unlock.
  it('does not count an unlock that happened in another tab', async () => {
    await mountLocked()
    expect(view.getByRole('button', { name: /Unlock with passkey/ })).toBeTruthy()
    await update(signedIn())
    expect(view.queryByRole('button', { name: /Unlock with passkey/ })).toBeNull()
    await click(/^Approve$/)
    expect(assertUserVerification).toHaveBeenCalledWith('c0ffee')
  })

  it('says so when the unlock fails, and counts the retry that succeeds', async () => {
    session.warmStart.mockRejectedValueOnce(new Error('the worker went away'))
    await mountLocked()
    await click(/Unlock with passkey/)
    expect(await view.findByText('Unlock didn’t finish. Try again.')).toBeTruthy()
    await click(/Unlock with passkey/)
    expect(session.warmStart).toHaveBeenCalledTimes(2)
    await update(signedIn())
    await click(/^Approve$/)
    expect(assertUserVerification).not.toHaveBeenCalled()
  })

  it('cancels from the unlock screen without a prompt', async () => {
    await mountLocked()
    await cancel()
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'denied' }),
      ORIGIN,
    )
    expect(session.warmStart).not.toHaveBeenCalled()
  })

  // Locked or logged out in another tab mid-approval: the run goes on, and
  // the screen that shows must not offer the Cancel that would do nothing.
  it.each([
    ['locked', true, 'Unlock to see how it’s going'],
    ['signed out', false, 'Sign in to see how it’s going'],
  ])('offers no Cancel when %s while an approval is under way', async (_how, saved, heading) => {
    let land!: () => void
    sendGroup.mockImplementationOnce(async () => {
      await new Promise<void>((r) => (land = r))
      return { confirmedRound: READ_ROUND }
    })
    await mountSignedIn()
    await press(/^Approve$/)
    await waitFor(() => expect(getApprovalState()).toMatchObject({ stage: 'funding' }))
    await update({ publicKey: null, address: null, credentialId: null, hasWarmRecord: saved })
    expect(view.getByRole('heading', { name: heading })).toBeTruthy()
    expect(view.getByText('Your approval is still running.')).toBeTruthy()
    expect(view.queryByText(/Nothing is sent until you approve/)).toBeNull()
    expect(view.queryByRole('button', { name: /^Cancel$/ })).toBeNull()
    await act(async () => land())
    await waitFor(() => expect(getApprovalState().kind).toBe('done'))
  })
})

// How it ends. Connected, and a cancel that sent nothing, close the window by
// themselves; a cancel after money was set aside says how much, how to finish
// or get it back, and waits for the user.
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

  it('says what the app can now spend, then closes', async () => {
    await mountSignedIn()
    await click(/^Approve$/)
    expect(paragraph('app.example.com can now spend up to $1.00 on AI requests.')).toBeTruthy()
    expect(view.getByText('This window closes by itself.')).toBeTruthy()
    await pastTheClose()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('cancels from the sign-in screen, tells the app, and closes', async () => {
    await mount()
    expect(await view.findByRole('button', { name: /Continue with passkey/ })).toBeTruthy()
    await cancel()
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'denied' }),
      ORIGIN,
    )
    expect(
      paragraph('app.example.com has been told you cancelled. Nothing left your account.'),
    ).toBeTruthy()
    expect(session.coldStart).not.toHaveBeenCalled()
    await pastTheClose()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('does not claim the app was told when its window has gone', async () => {
    await mountSignedIn()
    await view.findByRole('button', { name: /^Approve$/ })
    Object.defineProperty(window, 'opener', { value: null, configurable: true })
    await cancel()
    expect(view.getByText('Nothing left your account.')).toBeTruthy()
    expect(view.queryByText(/has been told/)).toBeNull()
  })

  // The group landed, and the token never reached the app. The money is set
  // aside; Cancel must not read as "nothing happened".
  it('says what was set aside, and stays open, on a cancel after the money was sent', async () => {
    session.client!.connectGrantSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mountSignedIn()
    await click(/^Approve$/)
    expect(sent).toHaveLength(1)
    expect(
      view.getByText(/The money is set aside, but the app’s key could not be created/),
    ).toBeTruthy()
    await cancel()
    // The ALGO is what went into the grant, 606,200, and not its fees.
    expect(
      paragraph(
        'app.example.com has been told you cancelled, but $1.00 and 0.607 ALGO had already been set aside for it.',
      ),
    ).toBeTruthy()
    expect(view.getByText(/connect from the app again/)).toBeTruthy()
    expect(
      view.getByText(
        'switch the app off in Settings → App accounts. All of it comes back to you, less the network’s fees.',
      ),
    ).toBeTruthy()
    expect(view.getByText('You can close this window.')).toBeTruthy()
    await pastTheClose()
    expect(close).not.toHaveBeenCalled()
  })

  it.each([
    ['the ALGO alone when only a deposit', { algoBalance: 230_600n }, null, '0.231 ALGO'],
    ['the USDC alone when only USDC', {}, '0.75', '$0.50'],
  ])('names %s was set aside', async (_name, over, typed, amounts) => {
    grants = [siteGrant(over)]
    session.client!.connectGrantSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mountSignedIn()
    if (typed !== null) await type(typed)
    await click(/^Approve$/)
    await cancel()
    expect(
      paragraph(
        `app.example.com has been told you cancelled, but ${amounts} had already been set aside for it.`,
      ),
    ).toBeTruthy()
  })

  it('names no amount when only the operators were changed', async () => {
    grants = [siteGrant()]
    session.client!.connectGrantSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mountSignedIn()
    await view.findByText(HOLDS_25)
    await toggleOperator(4)
    await click(/^Approve$/)
    expect(sent).toHaveLength(1)
    await cancel()
    // Not "Nothing left your account": the group's fee did.
    expect(
      paragraph('app.example.com has been told you cancelled. Nothing was set aside for it.'),
    ).toBeTruthy()
  })

  it('does not say nothing left the account when a refund was paid for', async () => {
    grants = [siteGrant({ openTickets: 1n })]
    readOverdueTickets.mockResolvedValue([{ verdict: 'refundInactive' } as OwnedGrantTicket])
    session.client!.connectGrantSeed.mockRejectedValueOnce(new Error('worker gone'))
    await mountSignedIn()
    await view.findByText(HOLDS_25)
    await click(/^Approve$/)
    expect(endTickets).toHaveBeenCalledTimes(1)
    await cancel()
    expect(view.queryByText(/Nothing left your account/)).toBeNull()
  })

  // A send that failed without proof it never landed: the payment may still
  // go through, so the cancel says so and waits.
  it('says a payment may still go through, and stays open, after an undecided send', async () => {
    sendGroup.mockRejectedValueOnce(new Error('timed out'))
    await mountSignedIn()
    await click(/^Approve$/)
    await cancel()
    expect(
      paragraph(
        'app.example.com has been told you cancelled, but the payment that sets money aside for it may still go through.',
      ),
    ).toBeTruthy()
    expect(view.queryByText(/Nothing left your account/)).toBeNull()
    expect(view.getByText('You can close this window.')).toBeTruthy()
    await pastTheClose()
    expect(close).not.toHaveBeenCalled()
  })

  // The swap ran and the group never landed: USDC became ALGO in the user's
  // own account, so "nothing left your account" would be false.
  it('says nothing was set aside, not that nothing left, after a conversion', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    mainAccount = { ...mainAccount, balance: 1_000_000n }
    convertUsdcToAlgo.mockImplementationOnce(async () => {
      mainAccount = { ...mainAccount, balance: 1_640_000n, usdc: 970_000n }
      return { usdcBaseUnits: 0n, algoMicroalgos: 0n, confirmedRound: READ_ROUND }
    })
    sendGroup.mockRejectedValueOnce(new GroupExpiredError(['TX'], 9n))
    await mountSignedIn()
    await type('0.25')
    await click(/^Approve$/)
    await cancel()
    expect(convertUsdcToAlgo).toHaveBeenCalledTimes(1)
    expect(
      paragraph('app.example.com has been told you cancelled. Nothing was set aside for it.'),
    ).toBeTruthy()
    expect(view.queryByText(/Nothing left your account/)).toBeNull()
  })
})
