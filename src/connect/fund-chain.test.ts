import 'fake-indexeddb/auto'
import { NoGrantsError, type OwnedGrantTicket } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { grantKey, ownedGrant, testAddress, type OwnedGrantOverrides } from '../test/grants'
import type { AccountSnapshot } from './chain'
import type { GrantsRead } from './grant-read'

const MAIN_KEY = new Uint8Array(32).fill(200)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
// The site's key on grant n, as the worker would derive it.
const agentKey = (grantId: string) => new Uint8Array(32).fill(100 + Number(grantId))
const agent = (grantId: string) => algosdk.encodeAddress(agentKey(grantId))
const LEASE = new Uint8Array(32).fill(8)

const order: string[] = []
// The round every account read answers at, unless a test says so.
let nodeRound = 9n
const PARAMS = {
  fee: 0,
  flatFee: false,
  firstValid: 500n,
  lastValid: 1_500n,
  genesisID: 'mainnet-v1.0',
  genesisHash: new Uint8Array(32).fill(3),
  minFee: 1_000,
}
async function paramsAsRead(_network: string, _timeoutMs?: number, _algod?: unknown) {
  order.push('params')
  return PARAMS
}
const readCheckedParams = vi.fn(paramsAsRead)
const readBlockTxIds = vi.fn(
  async (_round: bigint, _timeoutMs?: number, _algod?: unknown): Promise<string[]> => [],
)
async function accountAsRead(address: string, _ids: unknown): Promise<AccountSnapshot> {
  order.push('account')
  return {
    address,
    balance: 3_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: 10_000_000n,
    escrowOptedIn: true,
    round: nodeRound,
  }
}
const readAccount = vi.fn(accountAsRead)
const readOwnedGrantsAtFloor = vi.fn(async (_args: unknown): Promise<GrantsRead> => {
  order.push('grants')
  return { grants: [], round: 9n }
})
const hasGrants = vi.fn(() => true)
const nextGrantId = vi.fn(async (_o: unknown) => '12')
const sendGrantCalls = vi.fn(async (_calls: unknown, _args: Record<string, unknown>) => ({
  confirmedRound: 12n,
}))
const readOverdueTickets = vi.fn(async (_args: unknown): Promise<OwnedGrantTicket[]> => [])
const endTickets = vi.fn(async (_args: unknown) => 1)
const quoteUsdcForAlgoTarget = vi.fn(async (_algo: bigint, _options: unknown) => 152_255n)
const convertUsdcToAlgo = vi.fn(
  async (
    _options: unknown,
  ): Promise<{ usdcBaseUnits: bigint; algoMicroalgos: bigint; confirmedRound?: bigint }> => ({
    usdcBaseUnits: 0n,
    algoMicroalgos: 0n,
    confirmedRound: 48_000_123n,
  }),
)
const algod = { name: 'the algod in use' }
// What getAlgodClient() answers now: a test can move it, as a change to the
// node setting in another tab would.
let currentAlgod: unknown = algod

vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  AlgodEscrowChain: class {
    config = async () => ({ hasGrants: hasGrants() })
  },
  nextGrantId: (o: unknown) => nextGrantId(o),
}))
vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: (network: string, timeoutMs?: number, a?: unknown) =>
    readCheckedParams(network, timeoutMs, a),
  readBlockTxIds: (round: bigint, timeoutMs?: number, a?: unknown) =>
    readBlockTxIds(round, timeoutMs, a),
  readAccount: (address: string, ids: unknown) => readAccount(address, ids),
}))
vi.mock('./grant-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./grant-read')>()),
  readOwnedGrantsAtFloor: (args: unknown) => readOwnedGrantsAtFloor(args),
}))
vi.mock('./grant-send', () => ({
  sendGrantCalls: (calls: unknown, args: Record<string, unknown>) => sendGrantCalls(calls, args),
}))
vi.mock('./grant-tickets', () => ({
  readOverdueTickets: (args: unknown) => readOverdueTickets(args),
  endTickets: (args: unknown) => endTickets(args),
}))
vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => currentAlgod,
  resolveAlgodConfig: () => ({ network: 'mainnet', endpoint: '', token: '' }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))
vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => 31566704n,
  resolveTicketMbr: async () => 115_300n,
}))
vi.mock('../funding/algo-price', () => ({ getLastSeenAlgoUSDPrice: () => 0.2 }))
vi.mock('../funding/convert', async (importOriginal) => ({
  // The real constants, for a whole run through ./fund's planning.
  ...(await importOriginal<typeof import('../funding/convert')>()),
  quoteUsdcForAlgoTarget: (algo: bigint, options: unknown) => quoteUsdcForAlgoTarget(algo, options),
  convertUsdcToAlgo: (options: unknown) => convertUsdcToAlgo(options),
}))

import { ConnectStoreError, listConnected } from './app-store'
import { ConnectChainReadError } from './chain'
import { connectCodecs } from './connect-codecs'
import {
  AccountChangedError,
  PinnedGrantError,
  QuoteFailedError,
  runFunding,
  runFundingAdding,
} from './fund'
import { fundChainDeps, type FundPin } from './fund-chain'
import { openGrantNote } from './fund-note'
import { ReadBehindError, raiseRevokeFloor, resetRevokeFloorForTests } from './revoke-floor'
import { runTopUp } from './top-up'

const ROOT = new Uint8Array(32).map((_, i) => (i * 13 + 5) & 0xff)
const ORIGIN = 'https://app.example.com'
let credSeq = 0
const freshCredentialId = () => `cred-fund-chain-${++credSeq}`

const client = {
  connectGrantKeys: vi.fn(async (_origin: string, ids: string[]) => {
    order.push('keys')
    return { keys: ids.map(agentKey), lease: LEASE }
  }),
  status: vi.fn(async (): Promise<{ publicKey: Uint8Array | null }> => ({ publicKey: MAIN_KEY })),
  // The real derivation, so the codecs are the ones a later reader would use.
  derive: vi.fn(async (info: string) => deriveAgeIdentityFromRootKey(ROOT, info)),
}
const sign = vi.fn(async () => new Uint8Array(64).fill(1))
const deps = (
  credentialId: string | null = 'c0ffee',
  over: { origin?: string; pin?: FundPin } = {},
) => fundChainDeps({ origin: ORIGIN, mainAddress: MAIN, credentialId, client, sign, ...over })

/** One of the user's grants, with this site's key on it unless told otherwise. */
const siteGrant = (id: bigint, over: OwnedGrantOverrides = {}) =>
  ownedGrant({ id, ownerAddr: MAIN, keys: [grantKey(agent(id.toString()))], ...over })
const owns = (...grants: ReturnType<typeof ownedGrant>[]) =>
  readOwnedGrantsAtFloor.mockImplementation(async () => {
    order.push('grants')
    return { grants, round: 9n }
  })
const recorded = async (credentialId: string) =>
  (await listConnected(credentialId, (await connectCodecs(client, MAIN)).store)).grants

beforeEach(() => {
  order.length = 0
  nodeRound = 9n
  resetRevokeFloorForTests()
  localStorage.clear()
  currentAlgod = algod
  vi.clearAllMocks()
  // clearAllMocks keeps a mockResolvedValue from an earlier test.
  client.status.mockReset().mockResolvedValue({ publicKey: MAIN_KEY })
  readCheckedParams.mockReset().mockImplementation(paramsAsRead)
  readBlockTxIds.mockReset().mockResolvedValue([])
  readAccount.mockReset().mockImplementation(accountAsRead)
  readOverdueTickets.mockReset().mockResolvedValue([])
  hasGrants.mockReset().mockReturnValue(true)
  owns()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('fundChainDeps.readSnapshot', () => {
  // On another network the account owns no grants, and a second one would be
  // made for a site that has one.
  it('checks the algod’s network before it lists a grant', async () => {
    await deps().readSnapshot()
    expect(order.indexOf('params')).toBe(0)
    expect(readCheckedParams.mock.calls[0][0]).toBe('mainnet')
  })

  it.each([
    ['serves another network', () => Promise.reject(new Error('does not serve mainnet'))],
    ['reports an absurd minimum fee', async () => ({ ...PARAMS, minFee: 10_001 })],
  ])('reads nothing more when the algod %s', async (_name, params) => {
    readCheckedParams.mockImplementationOnce(params)
    await expect(deps().readSnapshot()).rejects.toThrow()
    expect(readOwnedGrantsAtFloor).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('carries the account, the lease, the contract’s figures and the last ALGO price', async () => {
    const s = await deps().readSnapshot()
    expect(s).toMatchObject({
      network: 'mainnet',
      main: { address: MAIN },
      minFee: 1_000n,
      ticketMbr: 115_300n,
      algoUsdPrice: 0.2,
      stuck: [],
    })
    expect(s.lease).toBe(LEASE)
    expect(readAccount).toHaveBeenCalledWith(MAIN, {
      usdcAssetId: 31566704n,
      escrowAppId: 3628061142n,
    })
  })

  it('finds the site’s own grant among the account’s, whichever device made it', async () => {
    const others = siteGrant(5n, { keys: [grantKey(testAddress(9))] })
    const mine = siteGrant(7n)
    owns(others, mine)
    expect((await deps().readSnapshot()).grant).toEqual({ id: '7', agent: agent('7'), held: mine })
    expect(client.connectGrantKeys).toHaveBeenCalledExactlyOnceWith(ORIGIN, ['5', '7'])
    expect(nextGrantId).not.toHaveBeenCalled()
  })

  // Two can stand when two devices connected one site at once: the lowest is
  // taken every time, so both hand out one key from then on.
  it('takes the first of two', async () => {
    owns(siteGrant(7n), siteGrant(8n))
    expect((await deps().readSnapshot()).grant.id).toBe('7')
  })

  it.each([
    ['none', []],
    ['a revoked one', [siteGrant(7n, { status: 2 })]],
    ['one whose key was revoked', [siteGrant(7n, { keys: [grantKey(agent('7'), { status: 2 })] })]],
    ['one that expired', [siteGrant(7n, { expiresAt: 1n })]],
    ['another site’s', [siteGrant(7n, { keys: [grantKey(testAddress(9))] })]],
  ])('names the next grant and its key when the site has %s', async (_name, grants) => {
    owns(...grants)
    expect((await deps().readSnapshot()).grant).toEqual({
      id: '12',
      agent: agent('12'),
      held: null,
    })
    expect(nextGrantId).toHaveBeenCalledWith({ algod, appId: 3628061142n })
  })

  // Recorded under a grant the account has, the site would replace the one that
  // grant was made for in this device's list.
  it('takes no number one of the account’s grants already has', async () => {
    vi.useFakeTimers()
    const others = { keys: [grantKey(testAddress(9))] }
    // One after the other: each is past the one before it by exactly one.
    owns(siteGrant(11n, others), siteGrant(12n, others))
    const pending = deps().readSnapshot()
    await vi.advanceTimersByTimeAsync(0)
    nextGrantId.mockResolvedValueOnce('13')
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await pending).grant).toMatchObject({ id: '13', held: null })
    expect(nextGrantId).toHaveBeenCalledTimes(2)
  })

  // Its box names would all read as free, and the group fail for a reason no
  // one could make out.
  it('refuses to make one on an escrow that has no grants yet', async () => {
    hasGrants.mockReturnValue(false)
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(NoGrantsError)
  })

  // An unread list must not count as an empty one.
  it('throws, and names no next grant, when the grants can’t be read', async () => {
    readOwnedGrantsAtFloor.mockRejectedValueOnce(new Error('algod unreachable'))
    await expect(deps().readSnapshot()).rejects.toThrow('algod unreachable')
    expect(nextGrantId).not.toHaveBeenCalled()
  })

  it('reads the user’s account again until its node is at the floor', async () => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    const pending = deps().readSnapshot()
    await vi.advanceTimersByTimeAsync(0)
    nodeRound = 12n
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await pending).main.round).toBe(12n)
    expect(readAccount).toHaveBeenCalledTimes(2)
  })

  it('gives up on a node that never reaches it', async () => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    const pending = deps()
      .readSnapshot()
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await pending).toBeInstanceOf(ReadBehindError)
  })

  it('refuses a worker that answers for fewer grants than asked', async () => {
    owns(siteGrant(7n), siteGrant(8n))
    client.connectGrantKeys.mockResolvedValueOnce({ keys: [agentKey('7')], lease: LEASE })
    await expect(deps().readSnapshot()).rejects.toThrow('1 keys for 2 grants')
  })
})

// The worker derives for whichever account is loaded. Another tab can load a
// different one, whose keys are on none of this account's grants.
describe('fundChainDeps.readSnapshot, when the session is another account’s', () => {
  const OTHER_KEY = new Uint8Array(32).fill(201)

  it('asks whose session it is after every answer from the worker', async () => {
    await deps().readSnapshot()
    expect(client.connectGrantKeys).toHaveBeenCalledTimes(2)
    expect(client.status).toHaveBeenCalledTimes(2)
    client.status.mock.invocationCallOrder.forEach((at, i) => {
      expect(at).toBeGreaterThan(client.connectGrantKeys.mock.invocationCallOrder[i])
    })
  })

  it.each([
    ['another account’s', OTHER_KEY],
    ['cleared', null],
  ])('throws, and names no next grant, when it is %s', async (_name, publicKey) => {
    client.status.mockResolvedValue({ publicKey })
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(AccountChangedError)
    expect(nextGrantId).not.toHaveBeenCalled()
  })

  it('throws when it changes before the next grant’s key is derived', async () => {
    client.status
      .mockResolvedValueOnce({ publicKey: MAIN_KEY })
      .mockResolvedValueOnce({ publicKey: OTHER_KEY })
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(AccountChangedError)
  })
})

describe('fundChainDeps, the site’s stuck requests', () => {
  const ticket = (id: string, verdict: OwnedGrantTicket['verdict']) =>
    ({ id, verdict }) as OwnedGrantTicket
  const open = () => owns(siteGrant(7n, { openTickets: 2n }))

  // The other kind costs what the node's settle costs, which the page could
  // not show beforehand.
  it('finds the ones one minimum fee refunds', async () => {
    open()
    const inactive = ticket('a', 'refundInactive')
    readOverdueTickets.mockResolvedValue([inactive, ticket('b', 'settleLapsed')])
    expect((await deps().readSnapshot()).stuck).toEqual([inactive])
    expect(readOverdueTickets).toHaveBeenCalledWith({ owner: MAIN, grantId: '7' })
  })

  it('does not look when nothing is open', async () => {
    owns(siteGrant(7n))
    await deps().readSnapshot()
    expect(readOverdueTickets).not.toHaveBeenCalled()
  })

  it('goes on without them when they can’t be read', async () => {
    open()
    readOverdueTickets.mockRejectedValue(new Error('offline'))
    expect((await deps().readSnapshot()).stuck).toEqual([])
  })

  it('refunds the snapshot’s, and never fails an approval over them', async () => {
    open()
    readOverdueTickets.mockResolvedValue([ticket('a', 'refundInactive')])
    const d = deps()
    const s = await d.readSnapshot()
    await d.refundStuck(s)
    expect(endTickets).toHaveBeenCalledWith({
      network: 'mainnet',
      owner: MAIN,
      sign,
      minFee: s.minFee,
      tickets: s.stuck,
    })
    endTickets.mockRejectedValueOnce(new Error('offline'))
    await expect(d.refundStuck(s)).resolves.toBeUndefined()
  })
})

describe('fundChainDeps, the router', () => {
  it('quotes for the user’s account', async () => {
    expect(await deps().quoteSwap(761_273n)).toBe(152_255n)
    expect(quoteUsdcForAlgoTarget).toHaveBeenCalledWith(761_273n, { address: MAIN })
  })

  // Its own copy: "could not read what this app has" sent users looking at
  // the wrong thing.
  it('throws a failed quote as one, keeping the router’s error', async () => {
    const routerError = new Error('router 503')
    quoteUsdcForAlgoTarget.mockRejectedValueOnce(routerError)
    const err = await deps()
      .quoteSwap(761_273n)
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(QuoteFailedError)
    expect((err as Error).cause).toBe(routerError)
  })

  // minAlgoMicroalgos is what makes a short quote fail before anything is
  // signed.
  it('swaps from the user’s account, with the floor it was given', async () => {
    await deps().swap(152_255n, 739_100n, () => {})
    expect(convertUsdcToAlgo).toHaveBeenCalledTimes(1)
    expect(convertUsdcToAlgo.mock.calls[0][0]).toMatchObject({
      address: MAIN,
      usdcBaseUnits: 152_255n,
      minAlgoMicroalgos: 739_100n,
    })
  })

  // A swap valid for longer than the watch waits could land after the lock
  // is let go, for the chat tab to sell back.
  it('caps the swap at ten rounds and hands the router the onSigned it was given', async () => {
    const onSigned = vi.fn()
    expect(await deps().swap(152_255n, 739_100n, onSigned)).toEqual({
      confirmedRound: 48_000_123n,
    })
    const options = convertUsdcToAlgo.mock.calls[0][0] as Record<string, unknown>
    expect(options.validRounds).toBe(10n)
    expect(options.onSigned).toBe(onSigned)
  })

  // runFunding holds the read after the swap to this round: a 0 would let a
  // read from before the swap through.
  it.each([
    ['no round', undefined],
    ['round 0', 0n],
  ])('throws for a swap that reports %s', async (_name, confirmedRound) => {
    convertUsdcToAlgo.mockResolvedValueOnce({
      usdcBaseUnits: 0n,
      algoMicroalgos: 0n,
      confirmedRound,
    })
    await expect(deps().swap(152_255n, 739_100n, () => {})).rejects.toBeInstanceOf(
      ConnectChainReadError,
    )
  })

  it('takes round 1 as a round', async () => {
    convertUsdcToAlgo.mockResolvedValueOnce({
      usdcBaseUnits: 0n,
      algoMicroalgos: 0n,
      confirmedRound: 1n,
    })
    expect(await deps().swap(152_255n, 739_100n, () => {})).toEqual({ confirmedRound: 1n })
  })
})

describe('fundChainDeps.watchSwap', () => {
  const REF = { txIds: ['SWAPLEG'], firstValid: 700n, lastValid: 702n }

  it('reads every block, and checks the network it was given, through one client', async () => {
    vi.useFakeTimers()
    const other = { name: 'the algod another tab chose' }
    let firstTry = true
    readCheckedParams.mockImplementation(async () => {
      // The setting moves as soon as the watch has begun.
      currentAlgod = other
      return PARAMS
    })
    readBlockTxIds.mockImplementation(async (round: bigint) => {
      if (round === 701n && firstTry) {
        firstTry = false
        throw new Error('404')
      }
      return round === 701n ? ['SWAPLEG'] : []
    })
    const verdict = deps().watchSwap(REF, 'testnet')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await verdict).toEqual({ kind: 'confirmed', round: 701n })

    expect(readBlockTxIds.mock.calls.map((c) => c[0])).toEqual([700n, 701n, 701n])
    for (const call of [...readCheckedParams.mock.calls, ...readBlockTxIds.mock.calls]) {
      expect(call[2]).toBe(algod)
      expect(call[1]).toBe(8_000)
    }
    expect(readCheckedParams).toHaveBeenCalledTimes(2)
    for (const call of readCheckedParams.mock.calls) expect(call[0]).toBe('testnet')
  })

  // The watch runs with the account's lock held. Its two-minute limit is only
  // as good as the clock it is handed: one that stood still would keep the
  // popup on "Confirming…" for as long as the node stayed out of reach.
  it('gives up after two minutes of a node it cannot read, by a clock that runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    readCheckedParams.mockRejectedValue(new Error('offline'))
    let verdict: unknown = null
    void deps()
      .watchSwap(REF, 'mainnet')
      .then((v) => {
        verdict = v
      })
    await vi.advanceTimersByTimeAsync(117_000)
    expect(verdict).toBeNull()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(verdict).toEqual({ kind: 'unknown' })
    expect(readBlockTxIds).not.toHaveBeenCalled()
  })

  it('says expired only after the network check that follows the last block', async () => {
    expect(await deps().watchSwap(REF, 'mainnet')).toEqual({ kind: 'expired' })
    expect(readBlockTxIds.mock.calls.map((c) => c[0])).toEqual([700n, 701n, 702n])
    expect(readCheckedParams).toHaveBeenCalledTimes(2)
  })
})

describe('fundChainDeps.pause', () => {
  it('waits the time it is given', async () => {
    vi.useFakeTimers()
    let done = false
    void deps()
      .pause(3_000)
      .then(() => {
        done = true
      })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })
})

describe('fundChainDeps.record', () => {
  const OTHER_KEY = new Uint8Array(32).fill(201)

  it('saves the grant under this credential and seals the note to its owner', async () => {
    const cred = freshCredentialId()
    const d = deps(cred)
    const { note } = await d.record(await d.readSnapshot())
    expect(await recorded(cred)).toEqual([
      expect.objectContaining({
        network: 'mainnet',
        origin: ORIGIN,
        escrowAppId: '3628061142',
        grantId: '12',
      }),
    ])
    const { note: codec } = await connectCodecs(client, MAIN)
    const whose = { escrowAppId: 3628061142n, owner: MAIN }
    expect(await openGrantNote(note!, whose, codec)).toEqual({ origin: ORIGIN, grantId: '12' })
  })

  it('derives nothing and writes nothing without a session credential', async () => {
    const open = vi.spyOn(indexedDB, 'open')
    try {
      const d = deps(null)
      const snapshot = await d.readSnapshot()
      await expect(d.record(snapshot)).rejects.toBeInstanceOf(ConnectStoreError)
      expect(client.derive).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  // The worker derives for whichever account is loaded: the keys would be the
  // other account's, and the row unreadable to this one.
  it('writes nothing when the session is another account’s by the record', async () => {
    const cred = freshCredentialId()
    const d = deps(cred)
    const snapshot = await d.readSnapshot()
    client.status.mockResolvedValue({ publicKey: OTHER_KEY })
    await expect(d.record(snapshot)).rejects.toBeInstanceOf(AccountChangedError)
    client.status.mockResolvedValue({ publicKey: MAIN_KEY })
    expect(await recorded(cred)).toEqual([])
  })

  it('writes nothing for an origin no note can carry', async () => {
    const cred = freshCredentialId()
    const d = deps(cred, { origin: 'https://App.example.com' })
    const snapshot = await d.readSnapshot()
    await expect(d.record(snapshot)).rejects.toThrow(/not canonical/)
    expect(await recorded(cred)).toEqual([])
  })
})

describe('fundChainDeps, a whole approval', () => {
  it('makes the grant with the site’s key, at the fee, lease and note it was planned with', async () => {
    const cred = freshCredentialId()
    const ceiling = { algoFromMain: 611_200n, usdcToGrant: 250_000n, swapUsdc: 0n }
    const out = await runFunding(250_000n, [3n], ceiling, deps(cred))
    expect(out).toMatchObject({ kind: 'funded', plan: { creates: true } })
    const [calls, args] = sendGrantCalls.mock.calls[0]
    expect(calls).toBe(out.kind === 'funded' && out.plan.calls)
    expect((calls as { args: unknown[] }[])[1].args.slice(0, 2)).toEqual([12n, agent('12')])
    expect(args).toEqual({
      network: 'mainnet',
      owner: MAIN,
      sign,
      minFee: 1_000n,
      note: expect.any(Uint8Array),
      lease: LEASE,
    })
    expect((await recorded(cred)).map((g) => g.grantId)).toEqual(['12'])
  })
})

// A Settings top-up is for the row's grant, on the row's network, and no
// other. The popup's read takes the site's grant wherever it is, and makes one
// when there is none; a pinned read refuses instead.
describe('fundChainDeps with a pin', () => {
  const ROW: FundPin = { network: 'mainnet', grantId: '7' }
  const pinned = (pin: FundPin = ROW, credentialId: string | null = 'c0ffee') =>
    deps(credentialId, { pin })
  const refusalOf = async (p: Promise<unknown>) => {
    const err = await p.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PinnedGrantError)
    return (err as PinnedGrantError).reason
  }
  const ceiling = { algoFromMain: 10_000_000n, usdcToGrant: 50_000n, swapUsdc: 0n }

  it('reads the row’s grant and no other', async () => {
    owns(siteGrant(7n))
    expect((await pinned().readSnapshot()).grant.id).toBe('7')
    expect(readOwnedGrantsAtFloor).toHaveBeenCalledWith({
      owner: MAIN,
      network: 'mainnet',
      grantId: '7',
    })
  })

  it('refuses another network before any chain read', async () => {
    expect(await refusalOf(pinned({ ...ROW, network: 'testnet' }).readSnapshot())).toBe('network')
    expect(readCheckedParams).not.toHaveBeenCalled()
    expect(client.status).not.toHaveBeenCalled()
    expect(readOwnedGrantsAtFloor).not.toHaveBeenCalled()
  })

  it.each([
    ['is gone', []],
    ['is revoked', [siteGrant(7n, { status: 2 })]],
    ['no longer has the site’s key', [siteGrant(7n, { keys: [] })]],
  ])('refuses one that %s, and records and sends nothing', async (_name, grants) => {
    owns(...grants)
    const cred = freshCredentialId()
    const d = pinned(ROW, cred)
    expect(await refusalOf(runFundingAdding(50_000n, ceiling, d))).toBe('switched-off')
    expect(nextGrantId).not.toHaveBeenCalled()
    expect(await recorded(cred)).toEqual([])
    expect(sendGrantCalls).not.toHaveBeenCalled()
  })

  // Its row offers that by itself.
  it('does not look for stuck requests', async () => {
    owns(siteGrant(7n, { openTickets: 1n }))
    expect((await pinned().readSnapshot()).stuck).toEqual([])
    expect(readOverdueTickets).not.toHaveBeenCalled()
  })

  it.each([
    ['of another network', { network: 'testnet' as const }, 'network'],
    ['of another grant', { grant: { id: '8', agent: agent('8'), held: siteGrant(8n) } }],
    ['of a grant not made yet', { grant: { id: '7', agent: agent('7'), held: null } }],
  ])('writes and sends nothing for a snapshot %s', async (_name, over, reason = 'switched-off') => {
    owns(siteGrant(7n))
    const cred = freshCredentialId()
    const d = pinned(ROW, cred)
    const off = { ...(await d.readSnapshot()), ...over }
    const plan = { calls: [], creates: false } as unknown as Parameters<typeof d.send>[0]
    client.derive.mockClear()
    expect(await refusalOf(d.record(off))).toBe(reason)
    expect(client.derive).not.toHaveBeenCalled()
    expect(await refusalOf(d.send(plan, off, new Uint8Array([1])))).toBe(reason)
    expect(sendGrantCalls).not.toHaveBeenCalled()
    expect(await recorded(cred)).toEqual([])
  })

  // The whole top-up over the real deps: it never asks the worker for a key.
  it('tops up through these deps without ever asking for a seed', async () => {
    const connectGrantSeed = vi.fn()
    const cred = freshCredentialId()
    owns(siteGrant(7n))
    const out = await runTopUp({
      origin: ORIGIN,
      network: 'mainnet',
      rail: 'algorand',
      credentialId: cred,
      addUsdc: 50_000n,
      ceiling,
      policy: { kind: 'list', origins: new Set([ORIGIN]) },
      withLock: (fn) => fn(),
      fund: fundChainDeps({
        origin: ORIGIN,
        mainAddress: MAIN,
        credentialId: cred,
        client: { ...client, connectGrantSeed } as typeof client,
        sign,
        pin: ROW,
      }),
    })
    expect(out).toEqual({ kind: 'added', usdc: 50_000n, converted: false })
    expect(sendGrantCalls).toHaveBeenCalledTimes(1)
    expect(connectGrantSeed).not.toHaveBeenCalled()
  })
})
