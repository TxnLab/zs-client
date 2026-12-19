import 'fake-indexeddb/auto'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import type { AccountSnapshot, TombstoneReadContext } from './chain'

const MAIN_KEY = new Uint8Array(32).fill(200)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const cardKey = (g: number) => new Uint8Array(32).fill(g + 1)
const tombstoneKey = (g: number) => new Uint8Array(32).fill(g + 101)
const tombstone = (g: number) => algosdk.encodeAddress(tombstoneKey(g))
// The addresses one walk read asks about: generations from..to-1.
const tombstones = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => tombstone(from + i))
const CARD1 = algosdk.encodeAddress(cardKey(1))

const order: string[] = []
let cardOptedIn = false
// The round every account and tombstone read answers at, unless a test says so.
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
// Generation 0 is revoked, so the live card is generation 1's.
let revokedTombstones = new Set([tombstone(0)])
type TombstoneRead = { revoked: boolean[]; mbr: bigint; round: bigint }
async function tombstonesAsRead(
  addresses: readonly string[],
  _ctx: TombstoneReadContext,
): Promise<TombstoneRead> {
  order.push('tombstone')
  return {
    revoked: addresses.map((a) => revokedTombstones.has(a)),
    mbr: 15_700n,
    round: nodeRound,
  }
}
const readTombstones = vi.fn(tombstonesAsRead)
async function accountAsRead(address: string, _ids: unknown): Promise<AccountSnapshot> {
  order.push('account')
  return {
    address,
    balance: address === MAIN ? 3_000_000n : 481_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: 250_000n,
    escrowOptedIn: address === MAIN ? true : cardOptedIn,
    round: nodeRound,
  }
}
const readAccount = vi.fn(accountAsRead)
const resolvePayerDeposit = vi.fn(async (_payer: string) => ({
  algoBalance: 253_100n,
  openTickets: 1n,
}))
const resolveFreeQuotaMbrDue = vi.fn(async (_address: string) => 22_500n)
const quoteUsdcForAlgoTarget = vi.fn(async (_algo: bigint, _options: unknown) => 152_255n)
const convertUsdcToAlgo = vi.fn(
  async (
    _options: unknown,
  ): Promise<{
    usdcBaseUnits: bigint
    algoMicroalgos: bigint
    confirmedRound?: bigint
  }> => ({ usdcBaseUnits: 0n, algoMicroalgos: 0n, confirmedRound: 48_000_123n }),
)
const executeFundGroup = vi.fn(
  async (_group: algosdk.AtomicTransactionComposer, _algod: unknown, _network?: string) => ({
    confirmedRound: 1n,
    txIds: [] as string[],
  }),
)
const algod = { name: 'the algod in use' }
const sendOnceAlgod = { name: 'the algod that sends each request once' }
// What getAlgodClient() answers now: a test can move it, as a change to the
// node setting in another tab would.
let currentAlgod: unknown = algod

vi.mock('./chain', async (importOriginal) => ({
  ConnectChainReadError: (await importOriginal<typeof import('./chain')>()).ConnectChainReadError,
  checkedMinFee: (await importOriginal<typeof import('./chain')>()).checkedMinFee,
  readCheckedParams: (network: string, timeoutMs?: number, a?: unknown) =>
    readCheckedParams(network, timeoutMs, a),
  readBlockTxIds: (round: bigint, timeoutMs?: number, a?: unknown) =>
    readBlockTxIds(round, timeoutMs, a),
  readTombstones: (addresses: readonly string[], ctx: TombstoneReadContext) =>
    readTombstones(addresses, ctx),
  readAccount: (address: string, ids: unknown) => readAccount(address, ids),
}))
vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => currentAlgod,
  getAlgodClientNoRetry: () => sendOnceAlgod,
  resolveAlgodConfig: () => ({ network: 'mainnet', endpoint: '', token: '' }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))
vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => 31566704n,
  resolvePayerDeposit: (payer: string) => resolvePayerDeposit(payer),
  resolveTicketMbr: async () => 115_300n,
  resolveFreeQuotaMbrDue: (address: string) => resolveFreeQuotaMbrDue(address),
}))
vi.mock('../funding/algo-price', () => ({ getLastSeenAlgoUSDPrice: () => 0.2 }))
vi.mock('../funding/convert', async (importOriginal) => ({
  // The real constants, for a whole run through ./fund's planning.
  ...(await importOriginal<typeof import('../funding/convert')>()),
  quoteUsdcForAlgoTarget: (algo: bigint, options: unknown) => quoteUsdcForAlgoTarget(algo, options),
  convertUsdcToAlgo: (options: unknown) => convertUsdcToAlgo(options),
}))
vi.mock('./fund-group', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fund-group')>()),
  executeFundGroup: (group: algosdk.AtomicTransactionComposer, a: unknown, network?: string) =>
    executeFundGroup(group, a, network),
}))

import { ConnectStoreError, listConnectApps } from './app-store'
import { ConnectChainReadError } from './chain'
import { connectCodecs } from './connect-codecs'
import { AccountChangedError, PinnedCardError, QuoteFailedError, runFundingAdding } from './fund'
import { FUND_READ_WALKS, fundChainDeps, type FundPin } from './fund-chain'
import { openFundNote } from './fund-note'
import { planCardFunding } from './fund-plan'
import {
  ReadBehindError,
  raiseRevokeFloor,
  readRevokeFloor,
  resetRevokeFloorForTests,
} from './revoke-floor'
import { GroupExpiredError, GroupRejectedError, GroupUndecidedError } from './send-group'
import { runTopUp } from './top-up'

const ROOT = new Uint8Array(32).map((_, i) => (i * 13 + 5) & 0xff)
const ORIGIN = 'https://app.example.com'
let credSeq = 0
const freshCredentialId = () => `cred-fund-chain-${++credSeq}`

const client = {
  connectKeys: vi.fn(async (_origin: string, generation: number) => ({
    card: cardKey(generation),
    tombstone: tombstoneKey(generation),
  })),
  connectSign: vi.fn(async () => new Uint8Array(64).fill(2)),
  status: vi.fn(async (): Promise<{ publicKey: Uint8Array | null }> => {
    order.push('status')
    return { publicKey: MAIN_KEY }
  }),
  // The real derivation, so the codecs are the ones a later reader would use.
  derive: vi.fn(async (info: string) => deriveAgeIdentityFromRootKey(ROOT, info)),
}
const sign = vi.fn(async () => new Uint8Array(64).fill(1))
const deps = (credentialId: string | null = 'c0ffee', origin = ORIGIN) =>
  fundChainDeps({ origin, mainAddress: MAIN, credentialId, client, sign })

beforeEach(() => {
  order.length = 0
  cardOptedIn = false
  revokedTombstones = new Set([tombstone(0)])
  nodeRound = 9n
  resetRevokeFloorForTests()
  localStorage.clear()
  currentAlgod = algod
  vi.clearAllMocks()
  // clearAllMocks keeps a mockResolvedValue from an earlier test.
  client.status.mockReset().mockImplementation(async () => {
    order.push('status')
    return { publicKey: MAIN_KEY }
  })
  readCheckedParams.mockReset().mockImplementation(paramsAsRead)
  readBlockTxIds.mockReset().mockResolvedValue([])
  readTombstones.mockReset().mockImplementation(tombstonesAsRead)
  readAccount.mockReset().mockImplementation(accountAsRead)
})

describe('fundChainDeps.readSnapshot', () => {
  // On another network every tombstone reads as absent, so the network is
  // proven before any tombstone is trusted.
  it('checks the algod’s network before it reads a tombstone', async () => {
    await deps().readSnapshot()
    expect(order.indexOf('params')).toBe(0)
    expect(order.indexOf('params')).toBeLessThan(order.indexOf('tombstone'))
    expect(readCheckedParams.mock.calls[0][0]).toBe('mainnet')
  })

  it('reads nothing more when the algod serves another network', async () => {
    readCheckedParams.mockRejectedValueOnce(new Error('this algod does not serve mainnet'))
    await expect(deps().readSnapshot()).rejects.toThrow('does not serve')
    expect(readTombstones).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('reads nothing more when the algod reports an absurd minimum fee', async () => {
    readCheckedParams.mockResolvedValueOnce({ ...PARAMS, minFee: 10_001 })
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(ConnectChainReadError)
    expect(readTombstones).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
  })

  // The params are the ones whose network was just proven: the simulate is
  // built for their genesis, so a node on another network refuses it too.
  it('reads the tombstones from the build’s escrow, with the checked params', async () => {
    await deps().readSnapshot()
    const ctx = readTombstones.mock.calls[0][1]
    expect(ctx).toEqual({ escrowAppId: 3628061142n, params: PARAMS })
    expect(ctx.params).toBe(PARAMS)
    for (const call of readTombstones.mock.calls) expect(call[1]).toBe(ctx)
  })

  it('asks about the first batch of generations in one read, then the live one alone', async () => {
    await deps().readSnapshot()
    expect(readTombstones.mock.calls.map((c) => c[0])).toEqual([tombstones(0, 15), [tombstone(1)]])
  })

  it('reads the live generation’s card and the user’s account, with the contract’s ids', async () => {
    const s = await deps().readSnapshot()
    expect(s.generation).toBe(1)
    expect(s.card.address).toBe(CARD1)
    expect(s.main.address).toBe(MAIN)
    const ids = { usdcAssetId: 31566704n, escrowAppId: 3628061142n }
    expect(readAccount).toHaveBeenCalledWith(MAIN, ids)
    expect(readAccount).toHaveBeenCalledWith(CARD1, ids)
  })

  it('carries the network, the fee, the contract’s figures and the last ALGO price', async () => {
    const s = await deps().readSnapshot()
    expect(s).toMatchObject({
      network: 'mainnet',
      minFee: 1_000n,
      ticketMbr: 115_300n,
      quotaDue: 22_500n,
      algoUsdPrice: 0.2,
      cardClass: 'live',
    })
    expect(resolveFreeQuotaMbrDue).toHaveBeenCalledWith(CARD1)
  })

  // The card's auth-addr decides what Approve may do with it: one rekeyed to
  // the user's own account is a revoked card, one rekeyed anywhere else is
  // not the user's to fund.
  it.each([
    ['the user’s account', 'killed', MAIN],
    ['another account', 'foreign', algosdk.encodeAddress(new Uint8Array(32).fill(77))],
  ])('classes a card rekeyed to %s as %s', async (_name, cardClass, authAddress) => {
    readAccount.mockImplementation(async (address: string, ids: unknown) => {
      const read = await accountAsRead(address, ids)
      return address === CARD1 ? { ...read, authAddress } : read
    })
    expect((await deps().readSnapshot()).cardClass).toBe(cardClass)
  })

  // The readonly call answers a zero pool for an account not opted in, but it
  // is a simulate the popup need not wait on.
  it('reads the pool only for a card opted into the escrow app', async () => {
    expect((await deps().readSnapshot()).deposit).toEqual({ algoBalance: 0n, openTickets: 0n })
    expect(resolvePayerDeposit).not.toHaveBeenCalled()

    cardOptedIn = true
    expect((await deps().readSnapshot()).deposit).toEqual({
      algoBalance: 253_100n,
      openTickets: 1n,
    })
    expect(resolvePayerDeposit).toHaveBeenCalledWith(CARD1)
  })
})

// The walk's tombstone reads and the card read can come from different nodes.
// A swept card closes, which clears the auth-addr its revoke wrote, so a node
// behind on the tombstone would show a revoked generation as live, and fund it.
describe('fundChainDeps.readSnapshot, the live tombstone read again', () => {
  const T1 = tombstone(1)
  const CARD2 = algosdk.encodeAddress(cardKey(2))
  const isReRead = (addresses: readonly string[]) => addresses.length === 1

  afterEach(() => {
    vi.useRealTimers()
  })

  it('walks again when the live tombstone reads as set past the card, and takes the next generation', async () => {
    let t1Reads = 0
    readTombstones.mockImplementation(async (addresses: readonly string[]) => {
      order.push('tombstone')
      // The first node answers from before generation 1's revoke; every read
      // after it, from after.
      const revoked = addresses.map((a) => revokedTombstones.has(a) || (a === T1 && t1Reads++ > 0))
      // The node that shows the revoke is at round 12, and so is every read
      // after it.
      if (revoked[addresses.indexOf(T1)]) nodeRound = 12n
      return { revoked, mbr: 15_700n, round: nodeRound }
    })
    const s = await deps().readSnapshot()
    expect(s.generation).toBe(2)
    expect(s.card.address).toBe(CARD2)
    expect(s.card.round).toBe(12n)
    expect(readAccount).toHaveBeenCalledWith(CARD1, expect.anything())
    expect(readAccount).toHaveBeenLastCalledWith(CARD2, expect.anything())
    expect(readTombstones.mock.calls.map((c) => c[0])).toEqual([
      tombstones(0, 15),
      [T1],
      tombstones(0, 15),
      [tombstone(2)],
    ])
  })

  it('gives up after a few walks that each end on a set tombstone', async () => {
    readTombstones.mockImplementation(async (addresses: readonly string[]) => {
      // Every walk's read says live, every read after the accounts says set.
      const afterAccounts = order.at(-1) === 'account'
      order.push('tombstone')
      return {
        revoked: addresses.map((a) => revokedTombstones.has(a) || afterAccounts),
        mbr: 15_700n,
        round: 9n,
      }
    })
    await expect(deps().readSnapshot()).rejects.toThrow(/kept changing/)
    expect(readAccount).toHaveBeenCalledTimes(2 * FUND_READ_WALKS)
  })

  it('reads the live tombstone again until its node is at or past the card’s', async () => {
    vi.useFakeTimers()
    let reReads = 0
    readTombstones.mockImplementation(async (addresses: readonly string[]) => ({
      revoked: addresses.map((a) => revokedTombstones.has(a)),
      mbr: 15_700n,
      // The first re-read comes from a node a round behind the accounts.
      round: isReRead(addresses) && reReads++ === 0 ? 8n : 9n,
    }))
    const pending = deps().readSnapshot()
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await pending).generation).toBe(1)
    expect(readTombstones.mock.calls.map((c) => c[0])).toEqual([tombstones(0, 15), [T1], [T1]])
  })

  it('holds every read to the floor a revoke on this account raised', async () => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    const pending = deps().readSnapshot()
    await vi.advanceTimersByTimeAsync(0)
    // Nothing read from round 9 is taken: the walk's read is asked again.
    expect(readAccount).not.toHaveBeenCalled()
    nodeRound = 12n
    await vi.advanceTimersByTimeAsync(3_000)
    const s = await pending
    expect(s.main.round).toBe(12n)
    expect(s.card.round).toBe(12n)
  })

  it('gives up on a node that never reaches the floor', async () => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    const pending = deps()
      .readSnapshot()
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(await pending).toBeInstanceOf(ReadBehindError)
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('passes a tombstone read that fails straight through, as before the floor', async () => {
    readTombstones.mockRejectedValueOnce(new Error('algod unreachable'))
    await expect(deps().readSnapshot()).rejects.toThrow('algod unreachable')
    expect(readTombstones).toHaveBeenCalledTimes(1)
  })

  it('passes a re-read that fails straight through, and funds nothing from the walk alone', async () => {
    readTombstones
      .mockImplementationOnce(tombstonesAsRead)
      .mockRejectedValueOnce(new ConnectChainReadError('the escrow refused the tombstone read'))
    await expect(deps().readSnapshot()).rejects.toThrow(/refused the tombstone read/)
    expect(readTombstones).toHaveBeenCalledTimes(2)
  })

  // An answer that does not say, for the one address asked about, set or not
  // set, is no answer: it must not read as "not revoked".
  it.each([
    ['no answer', []],
    ['two answers', [false, false]],
    ['an answer that is not a bool', [undefined]],
  ])('throws for a re-read with %s', async (_name, revoked) => {
    readTombstones.mockImplementation(async (addresses: readonly string[], ctx) =>
      isReRead(addresses)
        ? { revoked: revoked as boolean[], mbr: 15_700n, round: 9n }
        : tombstonesAsRead(addresses, ctx),
    )
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(ConnectChainReadError)
  })
})

// Each read is held to a round, and the round is what keeps a node behind a
// revoke from handing out the revoked generation's key again.
describe('fundChainDeps.readSnapshot, the round each read is held to', () => {
  const T1 = tombstone(1)
  const CARD2 = algosdk.encodeAddress(cardKey(2))
  const CARD3 = algosdk.encodeAddress(cardKey(3))

  afterEach(() => {
    vi.useRealTimers()
  })

  // Each generation listed is live to the walk, then revoked by the time its
  // tombstone is read again after the accounts: a revoke landing mid-read.
  function revokedEachTimeAfterTheAccounts(generations: number[]) {
    const landing = new Set(generations.map(tombstone))
    readTombstones.mockImplementation(async (addresses: readonly string[]) => {
      if (order.at(-1) === 'account') {
        for (const a of addresses) {
          if (landing.delete(a)) revokedTombstones.add(a)
        }
      }
      order.push('tombstone')
      return {
        revoked: addresses.map((a) => revokedTombstones.has(a)),
        mbr: 15_700n,
        round: 9n,
      }
    })
  }

  it('walks three times: two revokes landing mid-read still end on the third generation', async () => {
    revokedEachTimeAfterTheAccounts([1, 2])
    const s = await deps().readSnapshot()
    expect(s.generation).toBe(3)
    expect(s.card.address).toBe(CARD3)
  })

  it('gives up on the third revoke in a row, after three walks', async () => {
    revokedEachTimeAfterTheAccounts([1, 2, 3])
    await expect(deps().readSnapshot()).rejects.toThrow(/kept changing/)
    // Main and the card, once per walk.
    expect(readAccount).toHaveBeenCalledTimes(6)
  })

  // The re-read showed generation 1 revoked at round 12. A node still at
  // round 9 shows it live: the next walk must not take its word.
  it('takes no later walk’s tombstones from a node behind the revoke the last walk found', async () => {
    vi.useFakeTimers()
    // Generation 1's tombstone, in each read that asks about it: from before
    // its revoke, after it, before it again, after it.
    const answers = [false, true, false, true]
    let seenRevoke = false
    readTombstones.mockImplementation(async (addresses: readonly string[]) => {
      const at = addresses.indexOf(T1)
      const revoked = addresses.map((a) => revokedTombstones.has(a))
      if (at === -1) return { revoked, mbr: 15_700n, round: seenRevoke ? 12n : 9n }
      revoked[at] = answers.shift() ?? true
      if (revoked[at]) {
        seenRevoke = true
        nodeRound = 12n
      }
      return { revoked, mbr: 15_700n, round: revoked[at] ? 12n : 9n }
    })
    const pending = deps().readSnapshot()
    await vi.advanceTimersByTimeAsync(3_000)
    const s = await pending
    expect(s.generation).toBe(2)
    expect(s.card.address).toBe(CARD2)
    // Generation 1's card was read once, by the walk that then found it revoked.
    expect(readAccount.mock.calls.filter((c) => c[0] === CARD1)).toHaveLength(1)
  })

  // The live tombstone read again must come from a node at least as far on as
  // BOTH accounts: either can be the one read from the node ahead.
  it.each([
    ['the card', CARD1],
    ['the user’s account', MAIN],
  ])(
    'reads the live tombstone again when it is behind %s, and takes the revoke it then shows',
    async (_name, ahead) => {
      vi.useFakeTimers()
      readAccount.mockImplementation(async (address: string, ids: unknown) => ({
        ...(await accountAsRead(address, ids)),
        round: address === ahead ? 11n : 9n,
      }))
      // Generation 1's tombstone: live to the walk, live again from a node at
      // round 10, then set from one at round 11.
      const answers: Array<[boolean, bigint]> = [
        [false, 9n],
        [false, 10n],
        [true, 11n],
      ]
      readTombstones.mockImplementation(async (addresses: readonly string[]) => {
        const at = addresses.indexOf(T1)
        const revoked = addresses.map((a) => revokedTombstones.has(a))
        if (at === -1) return { revoked, mbr: 15_700n, round: 11n }
        const [set, round] = answers.shift() ?? [true, 11n]
        revoked[at] = set
        return { revoked, mbr: 15_700n, round }
      })
      const pending = deps().readSnapshot()
      await vi.advanceTimersByTimeAsync(3_000)
      const s = await pending
      expect(s.generation).toBe(2)
      expect(s.card.address).toBe(CARD2)
    },
  )

  it.each([
    ['the user’s account', MAIN],
    ['the card', CARD1],
  ])('reads %s again when its node is behind the floor', async (_name, behind) => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    nodeRound = 12n
    let firstRead = true
    readAccount.mockImplementation(async (address: string, ids: unknown) => {
      const read = await accountAsRead(address, ids)
      if (address !== behind || !firstRead) return read
      firstRead = false
      return { ...read, round: 11n }
    })
    const pending = deps().readSnapshot()
    await vi.advanceTimersByTimeAsync(3_000)
    const s = await pending
    expect(s.main.round).toBe(12n)
    expect(s.card.round).toBe(12n)
    expect(readAccount).toHaveBeenCalledTimes(4)
  })

  it('gives up with ReadBehindError on accounts that never reach the floor', async () => {
    vi.useFakeTimers()
    raiseRevokeFloor('mainnet', MAIN, 12n)
    nodeRound = 12n
    readAccount.mockImplementation(async (address: string, ids: unknown) => ({
      ...(await accountAsRead(address, ids)),
      round: 11n,
    }))
    let settled = false
    const pending = deps()
      .readSnapshot()
      .catch((e: unknown) => e)
      .finally(() => {
        settled = true
      })
    // Four more reads, three seconds apart: twelve seconds on a node behind.
    await vi.advanceTimersByTimeAsync(11_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const err = await pending
    expect(err).toBeInstanceOf(ReadBehindError)
    expect((err as ReadBehindError).minRound).toBe(12n)
    // One read and four more, each of both accounts.
    expect(readAccount).toHaveBeenCalledTimes(10)
  })
})

// The worker derives for whichever account is loaded. Another tab can load a
// different one, whose tombstone keys would then be judged as this account's.
describe('fundChainDeps.readSnapshot, when the session is another account’s', () => {
  const OTHER_KEY = new Uint8Array(32).fill(201)

  // The last read is the live generation's tombstone, again, after the accounts.
  it('asks whose session it is before the walk and again after it', async () => {
    await deps().readSnapshot()
    const walk = order.filter((step) => step === 'status' || step === 'tombstone')
    expect(walk).toEqual(['status', 'tombstone', 'status', 'tombstone'])
  })

  it('reads no tombstone when the session is already another account’s', async () => {
    client.status.mockResolvedValue({ publicKey: OTHER_KEY })
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(AccountChangedError)
    expect(readTombstones).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('throws when the account changes during the walk', async () => {
    client.status
      .mockResolvedValueOnce({ publicKey: MAIN_KEY })
      .mockResolvedValueOnce({ publicKey: OTHER_KEY })
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(AccountChangedError)
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('throws when the session has been cleared', async () => {
    client.status.mockResolvedValue({ publicKey: null })
    await expect(deps().readSnapshot()).rejects.toBeInstanceOf(AccountChangedError)
  })
})

describe('fundChainDeps, the router', () => {
  it('quotes for the user’s account', async () => {
    expect(await deps().quoteSwap(761_273n)).toBe(152_255n)
    expect(quoteUsdcForAlgoTarget).toHaveBeenCalledWith(761_273n, { address: MAIN })
  })

  // Its own copy: "could not check this app's key" sent users looking at the
  // wrong thing.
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
    try {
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
    } finally {
      vi.useRealTimers()
    }
  })

  // The watch runs with the account's lock held. Its two-minute limit is only
  // as good as the clock it is handed: one that stood still would keep the
  // popup on "Confirming…" for as long as the node stayed out of reach.
  it('gives up after two minutes of a node it cannot read, by a clock that runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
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
    } finally {
      vi.useRealTimers()
    }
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
    try {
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
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('fundChainDeps.send', () => {
  it('builds the plan’s group for the snapshot’s accounts, and each signs its own legs', async () => {
    const d = deps(freshCredentialId())
    const snapshot = await d.readSnapshot()
    const plan = planCardFunding({
      card: { balance: 0n, minBalance: 100_000n, usdc: null, escrowOptedIn: false },
      deposit: { algoBalance: 0n, openTickets: 0n },
      ticketMbr: 115_300n,
      quotaDue: 22_500n,
      minFee: 1_000n,
      targetUsdc: 250_000n,
    })
    let signed: Uint8Array[] = []
    executeFundGroup.mockImplementationOnce(async (group) => {
      signed = await group.gatherSignatures()
      return { confirmedRound: 1n, txIds: [] }
    })

    const { note } = await d.record(snapshot)
    await d.send(plan, snapshot, note)

    // Each account signs as itself. Signed as the other one, a leg would name
    // that account as its authoriser and the network would refuse the group.
    expect(signed).toHaveLength(5)
    for (const blob of signed) {
      expect(algosdk.decodeSignedTransaction(blob).sgnr).toBeUndefined()
    }

    expect(executeFundGroup).toHaveBeenCalledTimes(1)
    const [group, usedAlgod, usedNetwork] = executeFundGroup.mock.calls[0]
    // Sent through the client that sends once: a refusal is then the answer
    // to the only attempt, and "nothing was sent to the app" is true.
    expect(usedAlgod).toBe(sendOnceAlgod)
    expect(usedNetwork).toBe('mainnet')
    // The params that fix the group's network come from the algod it is sent
    // to, read again for the send rather than carried over from the snapshot.
    expect(readCheckedParams).toHaveBeenCalledTimes(2)
    const sendParams = readCheckedParams.mock.calls[1]
    expect(sendParams[2]).toBe(sendOnceAlgod)
    const txns = group.buildGroup().map((t) => t.txn)
    expect(txns.map((t) => t.sender.toString())).toEqual([MAIN, CARD1, CARD1, CARD1, MAIN])
    expect(txns[0].firstValid).toBe(500n)
    expect(sendParams[0]).toBe('mainnet')
    expect(txns[3].applicationCall?.appIndex).toBe(3628061142n)
    // The pool is paid in by the contract's own depositMbr, by its selector.
    const { APP_SPEC } = await import('@txnlab/zerosignal/escrow-client')
    const spec = APP_SPEC.methods.find((m) => m.name === 'depositMbr')!
    expect(txns[3].applicationCall?.appArgs).toEqual([
      new algosdk.ABIMethod({
        name: spec.name,
        args: spec.args.map((a) => ({ type: a.type, name: a.name })),
        returns: { type: spec.returns.type },
      }).getSelector(),
    ])
    expect(txns[4].assetTransfer?.assetIndex).toBe(31566704n)
    // The note record() sealed rides the fee leg, byte for byte, and no other.
    expect(txns[0].note).toEqual(note)
    expect(
      await openFundNote(txns[0].note!, CARD1, (await connectCodecs(client, MAIN)).note),
    ).toEqual({ origin: ORIGIN, generation: 1 })
    for (const txn of txns.slice(1)) expect(txn.note).toEqual(new Uint8Array())
    expect(sign).toHaveBeenCalledTimes(2)
    // The card signs as the generation that was read, not generation 0.
    expect(client.connectSign).toHaveBeenCalledTimes(3)
    for (const call of client.connectSign.mock.calls as unknown[][]) {
      expect(call.slice(0, 2)).toEqual(['https://app.example.com', 1])
    }
  })

  // The node is a setting another tab can change after the read. The group
  // must not be built for, or sent to, a network the approval did not check.
  it('sends nothing when the algod no longer serves the network that was read', async () => {
    const d = deps()
    const snapshot = await d.readSnapshot()
    const plan = planCardFunding({
      card: { balance: 0n, minBalance: 100_000n, usdc: null, escrowOptedIn: false },
      deposit: { algoBalance: 0n, openTickets: 0n },
      ticketMbr: 115_300n,
      quotaDue: 22_500n,
      minFee: 1_000n,
      targetUsdc: 250_000n,
    })
    readCheckedParams.mockRejectedValueOnce(new Error('this algod does not serve mainnet'))

    await expect(d.send(plan, snapshot, new Uint8Array([1]))).rejects.toThrow('does not serve')
    expect(executeFundGroup).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
  })
})

describe('fundChainDeps.record', () => {
  const OTHER_KEY = new Uint8Array(32).fill(201)
  const codecs = () => connectCodecs(client, MAIN)

  it('saves the card under this credential and seals the note to it', async () => {
    const cred = freshCredentialId()
    const d = deps(cred)
    const snapshot = await d.readSnapshot()
    const { note } = await d.record(snapshot)

    const { store, note: noteCodec } = await codecs()
    expect(await listConnectApps(cred, store)).toEqual([
      expect.objectContaining({
        id: `mainnet:${CARD1}`,
        network: 'mainnet',
        origin: ORIGIN,
        generation: 1,
        cardAddress: CARD1,
      }),
    ])
    expect(await openFundNote(note, CARD1, noteCodec)).toEqual({ origin: ORIGIN, generation: 1 })
    // Bound to that card: the same bytes on another card's group do not open.
    expect(await openFundNote(note, MAIN, noteCodec)).toBeNull()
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
    expect(await listConnectApps(cred, (await codecs()).store)).toEqual([])
  })

  it('writes nothing for an origin no note can carry', async () => {
    const cred = freshCredentialId()
    const d = deps(cred, 'https://App.example.com')
    const snapshot = await d.readSnapshot()
    await expect(d.record(snapshot)).rejects.toThrow(/not canonical/)
    expect(await listConnectApps(cred, (await codecs()).store)).toEqual([])
  })
})

// A Settings top-up is for the row's card, on the row's network, and no
// other. The popup's walk moves on to whatever generation is live; a pinned
// read refuses instead.
describe('fundChainDeps with a pin', () => {
  const CARD2 = algosdk.encodeAddress(cardKey(2))
  const ROW: FundPin = { network: 'mainnet', generation: 1, cardAddress: CARD1 }
  const pinned = (pin: FundPin = ROW, credentialId: string | null = 'c0ffee') =>
    fundChainDeps({ origin: ORIGIN, mainAddress: MAIN, credentialId, client, sign, pin })
  const refusalOf = async (p: Promise<unknown>) => {
    const err = await p.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PinnedCardError)
    return (err as PinnedCardError).reason
  }
  // A whole top-up over the pinned deps: the read must refuse before anything
  // is recorded or sent.
  const ceiling = { algoFromMain: 10_000_000n, usdcToCard: 50_000n, swapUsdc: 0n }
  async function expectNothingWrittenOrSent(d: ReturnType<typeof pinned>, cred: string) {
    await expect(runFundingAdding(50_000n, ceiling, d)).rejects.toBeInstanceOf(PinnedCardError)
    expect(await listConnectApps(cred, (await connectCodecs(client, MAIN)).store)).toEqual([])
    expect(executeFundGroup).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(client.connectSign).not.toHaveBeenCalled()
  }
  const plan = () =>
    planCardFunding({
      card: { balance: 481_000n, minBalance: 471_000n, usdc: 250_000n, escrowOptedIn: false },
      deposit: { algoBalance: 0n, openTickets: 0n },
      ticketMbr: 115_300n,
      quotaDue: 22_500n,
      minFee: 1_000n,
      targetUsdc: 300_000n,
    })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads the row’s card when it is the live one', async () => {
    const s = await pinned().readSnapshot()
    expect(s).toMatchObject({ network: 'mainnet', generation: 1, cardClass: 'live' })
    expect(s.card.address).toBe(CARD1)
  })

  it('refuses another network before any chain read', async () => {
    expect(await refusalOf(pinned({ ...ROW, network: 'testnet' }).readSnapshot())).toBe('network')
    expect(readCheckedParams).not.toHaveBeenCalled()
    expect(client.status).not.toHaveBeenCalled()
    expect(readTombstones).not.toHaveBeenCalled()
    expect(readAccount).not.toHaveBeenCalled()
  })

  it('refuses as switched off when the walk finds the row’s generation revoked', async () => {
    revokedTombstones.add(tombstone(1))
    expect(await refusalOf(pinned().readSnapshot())).toBe('switched-off')
    // The popup's read would have taken the next card.
    expect(readAccount).toHaveBeenCalledWith(CARD2, expect.anything())
    const cred = freshCredentialId()
    await expectNothingWrittenOrSent(pinned(ROW, cred), cred)
  })

  it('refuses as switched off when only the re-read finds it, after walking again', async () => {
    let t1Reads = 0
    const revokeLandsMidRead = async (addresses: readonly string[]) => {
      order.push('tombstone')
      const revoked = addresses.map(
        (a) => revokedTombstones.has(a) || (a === tombstone(1) && t1Reads++ > 0),
      )
      return { revoked, mbr: 15_700n, round: nodeRound }
    }
    readTombstones.mockImplementation(revokeLandsMidRead)
    expect(await refusalOf(pinned().readSnapshot())).toBe('switched-off')
    // The walk went round again from the re-read, and ended on generation 2.
    expect(readTombstones.mock.calls.map((c) => c[0])).toEqual([
      tombstones(0, 15),
      [tombstone(1)],
      tombstones(0, 15),
      [tombstone(2)],
    ])

    t1Reads = 0
    readTombstones.mockClear()
    const cred = freshCredentialId()
    await expectNothingWrittenOrSent(pinned(ROW, cred), cred)
  })

  // The re-read finds the row's switch-off, and the row's card already looks
  // the way a switch-off leaves it. The refusal comes from the walk that
  // follows the re-read, never from that card's look before it.
  it.each([
    ['swept', { balance: 0n }],
    ['rekeyed to the user’s account', { authAddress: MAIN }],
  ] as const)(
    'refuses as switched off when only the re-read finds it, the row’s card %s',
    async (_name, over) => {
      let t1Reads = 0
      readTombstones.mockImplementation(async (addresses: readonly string[]) => {
        order.push('tombstone')
        const revoked = addresses.map(
          (a) => revokedTombstones.has(a) || (a === tombstone(1) && t1Reads++ > 0),
        )
        return { revoked, mbr: 15_700n, round: nodeRound }
      })
      readAccount.mockImplementation(async (address: string, ids: unknown) => {
        const read = await accountAsRead(address, ids)
        return address === CARD1 ? { ...read, ...over } : read
      })
      expect(await refusalOf(pinned().readSnapshot())).toBe('switched-off')
    },
  )

  // The usual shape after a switch-off: the next generation is live and was
  // never funded. Where the walk stands decides, not that card's emptiness.
  it('refuses as switched off when the next generation is live and its card is empty', async () => {
    revokedTombstones.add(tombstone(1))
    readAccount.mockImplementation(async (address: string, ids: unknown) => {
      const read = await accountAsRead(address, ids)
      return address === CARD2 ? { ...read, balance: 0n } : read
    })
    expect(await refusalOf(pinned().readSnapshot())).toBe('switched-off')
  })

  it.each([
    ['rekeyed to the user’s account', { authAddress: MAIN }, 'held'],
    [
      'rekeyed elsewhere',
      { authAddress: algosdk.encodeAddress(new Uint8Array(32).fill(77)) },
      'foreign',
    ],
    ['closed by the app', { balance: 0n }, 'closed'],
  ] as const)('refuses a card %s', async (_name, over, reason) => {
    readAccount.mockImplementation(async (address: string, ids: unknown) => {
      const read = await accountAsRead(address, ids)
      return address === CARD1 ? { ...read, ...over } : read
    })
    expect(await refusalOf(pinned().readSnapshot())).toBe(reason)
    const cred = freshCredentialId()
    await expectNothingWrittenOrSent(pinned(ROW, cred), cred)
  })

  it.each([
    ['a generation the walk has not reached', { ...ROW, generation: 2, cardAddress: CARD2 }],
    ['another address for the live generation', { ...ROW, cardAddress: CARD2 }],
  ])('refuses %s as another card', async (_name, pin) => {
    expect(await refusalOf(pinned(pin).readSnapshot())).toBe('other-card')
  })

  it('refuses a generation the walk has passed as switched off, never as another card', async () => {
    expect(await refusalOf(pinned({ ...ROW, generation: 0 }).readSnapshot())).toBe('switched-off')
  })

  it.each([
    ['another network', { network: 'testnet' as const }, 'network'],
    ['another generation', { generation: 2 }, 'switched-off'],
    ['another card', { card: { address: CARD2 } }, 'other-card'],
  ])('record writes nothing for a snapshot of %s', async (_name, over, reason) => {
    const cred = freshCredentialId()
    const d = pinned(ROW, cred)
    const s = await d.readSnapshot()
    const off = { ...s, ...over, card: { ...s.card, ...('card' in over ? over.card : {}) } }
    client.derive.mockClear()
    expect(await refusalOf(d.record(off))).toBe(reason)
    expect(client.derive).not.toHaveBeenCalled()
    expect(await listConnectApps(cred, (await connectCodecs(client, MAIN)).store)).toEqual([])
  })

  it.each([
    ['another network', { network: 'testnet' as const }, 'network'],
    ['another generation', { generation: 2 }, 'switched-off'],
    ['another card', { card: { address: CARD2 } }, 'other-card'],
  ])('send sends nothing for a snapshot of %s', async (_name, over, reason) => {
    const d = pinned()
    const s = await d.readSnapshot()
    const off = { ...s, ...over, card: { ...s.card, ...('card' in over ? over.card : {}) } }
    readCheckedParams.mockClear()
    expect(await refusalOf(d.send(plan(), off, new Uint8Array([1])))).toBe(reason)
    expect(readCheckedParams).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(executeFundGroup).not.toHaveBeenCalled()
  })

  it('raises the floor to the round the group confirmed in', async () => {
    const d = pinned()
    const s = await d.readSnapshot()
    executeFundGroup.mockResolvedValueOnce({ confirmedRound: 777n, txIds: [] })
    await d.send(plan(), s, new Uint8Array([1]))
    expect(readRevokeFloor('mainnet', MAIN)).toBe(777n)
  })

  it.each([
    ['undecided', new GroupUndecidedError(['T'], 888n)],
    ['expired', new GroupExpiredError(['T'], 888n)],
  ])('raises the floor past every round a group %s could land in', async (_name, err) => {
    const d = pinned()
    const s = await d.readSnapshot()
    executeFundGroup.mockRejectedValueOnce(err)
    await expect(d.send(plan(), s, new Uint8Array([1]))).rejects.toBe(err)
    expect(readRevokeFloor('mainnet', MAIN)).toBe(888n)
  })

  it('leaves the floor alone for a group refused outright', async () => {
    const d = pinned()
    const s = await d.readSnapshot()
    const err = new GroupRejectedError(400, 'overspend', ['T'])
    executeFundGroup.mockRejectedValueOnce(err)
    await expect(d.send(plan(), s, new Uint8Array([1]))).rejects.toBe(err)
    expect(readRevokeFloor('mainnet', MAIN)).toBe(0n)
  })

  // The popup's send is as it was.
  it('raises no floor without a pin', async () => {
    const d = deps()
    const s = await d.readSnapshot()
    executeFundGroup.mockResolvedValueOnce({ confirmedRound: 777n, txIds: [] })
    await d.send(plan(), s, new Uint8Array([1]))
    executeFundGroup.mockRejectedValueOnce(new GroupUndecidedError(['T'], 888n))
    await expect(d.send(plan(), s, new Uint8Array([1]))).rejects.toBeInstanceOf(GroupUndecidedError)
    expect(readRevokeFloor('mainnet', MAIN)).toBe(0n)
  })

  // The whole top-up over the real deps: it never asks the worker for a key.
  it('tops up through these deps without ever asking for connectSeed', async () => {
    const connectSeed = vi.fn()
    const cred = freshCredentialId()
    readAccount.mockImplementation(async (address: string, ids: unknown) => {
      const read = await accountAsRead(address, ids)
      return address === MAIN ? { ...read, usdc: 10_000_000n } : read
    })
    executeFundGroup.mockResolvedValueOnce({ confirmedRound: 12n, txIds: [] })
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
        client: { ...client, connectSeed } as typeof client,
        sign,
        pin: ROW,
      }),
    })
    expect(out).toEqual({ kind: 'added', usdc: 50_000n, converted: false })
    expect(executeFundGroup).toHaveBeenCalledTimes(1)
    expect(connectSeed).not.toHaveBeenCalled()
    expect(readRevokeFloor('mainnet', MAIN)).toBe(12n)
  })
})
