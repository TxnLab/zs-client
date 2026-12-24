import { SimulateFailedError } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Network } from '../algorand/algod'

const accountInformation = vi.fn()
const getTransactionParams = vi.fn()
const getBlockTxids = vi.fn()
const simulateTransactions = vi.fn()
vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => ({
    accountInformation,
    getTransactionParams,
    getBlockTxids,
    simulateTransactions,
  }),
}))

import {
  ConnectChainReadError,
  ConnectWrongNetworkError,
  checkedMinFee,
  MAX_MIN_FEE_MICROALGOS,
  readAccount,
  readBlockTxIds,
  readCheckedParams,
  readTombstones,
  SIMULATE_BACKDATE_ROUNDS,
  TOMBSTONE_READ_MAX,
  type TombstoneReadContext,
} from './chain'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))

beforeEach(() => {
  accountInformation.mockReset()
  getTransactionParams.mockReset()
  getBlockTxids.mockReset()
  simulateTransactions.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const ESCROW_APP = 3628061142n
const MAINNET_HASH = Uint8Array.from(atob('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='), (c) =>
  c.charCodeAt(0),
)
// The contract's two readonly methods, written out: the read's calls are
// checked against these, not against the SDK's own table.
const hasTombstone = new algosdk.ABIMethod({
  name: 'hasTombstone',
  args: [{ type: 'address', name: 'account' }],
  returns: { type: 'bool' },
})
const mbrForTombstone = new algosdk.ABIMethod({
  name: 'mbrForTombstone',
  args: [],
  returns: { type: 'uint64' },
})
const CTX: TombstoneReadContext = {
  escrowAppId: ESCROW_APP,
  params: {
    fee: 0,
    flatFee: false,
    firstValid: 500n,
    lastValid: 1_500n,
    genesisID: 'mainnet-v1.0',
    genesisHash: MAINNET_HASH,
    minFee: 1_000,
  },
}
const tombKey = (n: number) => new Uint8Array(32).fill(n)
const TOMB = (n: number) => algosdk.encodeAddress(tombKey(n))

// ARC-4: a method's return is its last log, behind 151f7c75.
const logged = (...value: number[]) => Uint8Array.of(0x15, 0x1f, 0x7c, 0x75, ...value)
const boolLog = (set: boolean) => logged(set ? 0x80 : 0x00)
const uint64Log = (n: bigint) => logged(...algosdk.bigIntToBytes(n, 8))
const result = (logs?: unknown[]) => ({ txnResult: { poolError: '', logs } })

// What algosdk hands back, field for field.
function simulated(txnResults: unknown[], over: Record<string, unknown> = {}) {
  simulateTransactions.mockReturnValue({
    do: async () => ({ lastRound: 77n, txnGroups: [{ txnResults }], version: 2, ...over }),
  })
}
function answers(set: boolean[], mbr = 15_700n) {
  simulated([...set.map((s) => result([boolLog(s)])), result([uint64Log(mbr)])])
}
const request = (call = 0) =>
  simulateTransactions.mock.calls[call][0] as algosdk.modelsv2.SimulateRequest
const sent = (call = 0) => request(call).txnGroups[0].txns.map((s) => s.txn)

describe('readTombstones', () => {
  it('reads each address’s tombstone in order, the cost of one and the round', async () => {
    answers([true, false, true])
    expect(await readTombstones([TOMB(1), TOMB(2), TOMB(3)], CTX)).toEqual({
      revoked: [true, false, true],
      mbr: 15_700n,
      round: 77n,
    })
    expect(simulateTransactions).toHaveBeenCalledTimes(1)
  })

  it('asks the escrow, as the escrow, one hasTombstone per address and then mbrForTombstone', async () => {
    answers([false, false])
    await readTombstones([TOMB(1), TOMB(2)], CTX)
    const txns = sent()
    expect(txns).toHaveLength(3)
    const appAddress = algosdk.getApplicationAddress(ESCROW_APP).toString()
    for (const txn of txns) {
      expect(txn.sender.toString()).toBe(appAddress)
      expect(txn.applicationCall?.appIndex).toBe(ESCROW_APP)
      expect(txn.genesisHash).toEqual(MAINNET_HASH)
      // One group, so the whole answer is read at one round.
      expect(txn.group).toEqual(txns[0].group)
    }
    expect(txns[0].group).toBeDefined()
    expect(txns[0].applicationCall?.appArgs).toEqual([hasTombstone.getSelector(), tombKey(1)])
    expect(txns[1].applicationCall?.appArgs).toEqual([hasTombstone.getSelector(), tombKey(2)])
    expect(txns[2].applicationCall?.appArgs).toEqual([mbrForTombstone.getSelector()])
  })

  // The params can come from a node ahead of the one that answers: built
  // from their own first round, a node one round behind refuses the read.
  it('is valid from well before the params’ round, for the longest a transaction may be', async () => {
    answers([false])
    await readTombstones([TOMB(1)], CTX)
    const given = BigInt(CTX.params.firstValid)
    for (const txn of sent()) {
      expect(txn.firstValid).toBe(given - SIMULATE_BACKDATE_ROUNDS)
      expect(txn.lastValid).toBe(given - SIMULATE_BACKDATE_ROUNDS + 1000n)
    }
    expect(SIMULATE_BACKDATE_ROUNDS).toBeGreaterThanOrEqual(10n)
  })

  // Never round 0: the canonical encoding omits a first round of 0, and no
  // node takes a transaction valid from before the chain began.
  it.each([
    [7n, 1n],
    [SIMULATE_BACKDATE_ROUNDS, 1n],
    [SIMULATE_BACKDATE_ROUNDS + 1n, 1n],
    [SIMULATE_BACKDATE_ROUNDS + 2n, 2n],
  ])('from params at round %s, is valid from round %s', async (given, firstValid) => {
    answers([false])
    await readTombstones([TOMB(1)], { ...CTX, params: { ...CTX.params, firstValid: given } })
    for (const txn of sent()) {
      expect(txn.firstValid).toBe(firstValid)
      expect(txn.lastValid).toBe(firstValid + 1000n)
    }
  })

  // Named, not left to the node: the revoke writes the same name, so one
  // that drifted from the contract's must fail the read.
  it('names each tombstone’s box, r and the key, on its own call, and lets the node fill in nothing', async () => {
    answers([false, true])
    await readTombstones([TOMB(1), TOMB(2)], CTX)
    const txns = sent()
    // The empty references after each are the SDK's read budget.
    const empty = (length: number) =>
      Array.from({ length }, () => ({ appIndex: 0n, name: new Uint8Array() }))
    expect(txns[0].applicationCall?.boxes).toEqual([
      { appIndex: 0n, name: Uint8Array.of(0x72, ...tombKey(1)) },
      ...empty(4),
    ])
    expect(txns[1].applicationCall?.boxes).toEqual([
      { appIndex: 0n, name: Uint8Array.of(0x72, ...tombKey(2)) },
      ...empty(4),
    ])
    expect(txns[2].applicationCall?.boxes).toEqual(empty(5))
    for (const txn of txns) expect(txn.applicationCall?.access ?? []).toEqual([])
    expect(request().allowEmptySignatures).toBe(true)
    expect(request().allowUnnamedResources).toBeFalsy()
    for (const stxn of request().txnGroups[0].txns) expect(stxn.sig).toBeUndefined()
  })

  it('reads the cost alone for no address', async () => {
    answers([])
    expect(await readTombstones([], CTX)).toEqual({ revoked: [], mbr: 15_700n, round: 77n })
    expect(sent().map((t) => t.applicationCall?.appArgs)).toEqual([[mbrForTombstone.getSelector()]])
    // Alone in its group, the call must bring its own read budget: algod
    // refuses one whose references don't cover the escrow's program size.
    expect(sent()[0].applicationCall?.boxes).toEqual(
      Array.from({ length: 5 }, () => ({ appIndex: 0n, name: new Uint8Array() })),
    )
  })

  it('reads fifteen addresses in one group of sixteen', async () => {
    const fifteen = Array.from({ length: TOMBSTONE_READ_MAX }, (_, i) => TOMB(i + 1))
    answers(fifteen.map((_, i) => i === 14))
    const read = await readTombstones(fifteen, CTX)
    expect(read.revoked.filter(Boolean)).toHaveLength(1)
    expect(read.revoked[14]).toBe(true)
    expect(sent()).toHaveLength(16)
    expect(TOMBSTONE_READ_MAX).toBe(15)
  })

  it('refuses a sixteenth address, and asks nothing', async () => {
    const sixteen = Array.from({ length: 16 }, (_, i) => TOMB(i + 1))
    const err = await readTombstones(sixteen, CTX).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect((err as Error).message).toMatch(/at most 15/)
    expect(simulateTransactions).not.toHaveBeenCalled()
  })

  // Two identical calls cannot share a group: the node refuses the group.
  it('refuses an address named twice, and asks nothing', async () => {
    const err = await readTombstones([TOMB(1), TOMB(2), TOMB(1)], CTX).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect((err as Error).message).toMatch(/twice/)
    expect(simulateTransactions).not.toHaveBeenCalled()
  })

  it('reads through the client it is handed, not the current one', async () => {
    const own = vi.fn().mockReturnValue({
      do: async () => ({
        lastRound: 5n,
        txnGroups: [{ txnResults: [result([boolLog(true)]), result([uint64Log(1n)])] }],
      }),
    })
    const algod = { simulateTransactions: own } as unknown as algosdk.Algodv2
    expect(await readTombstones([TOMB(1)], CTX, 1_000, algod)).toEqual({
      revoked: [true],
      mbr: 1n,
      round: 5n,
    })
    expect(own).toHaveBeenCalledTimes(1)
    expect(simulateTransactions).not.toHaveBeenCalled()
  })
})

// An unread tombstone is not an absent one: nothing but the app's own clean
// `false` may read as "not revoked".
describe('readTombstones, an answer that is not plainly the app’s', () => {
  it('throws for a group the app refused, and says why', async () => {
    simulated([result([boolLog(false)])], {
      txnGroups: [
        {
          failureMessage: 'transaction 0: invalid Box reference',
          txnResults: [result([boolLog(false)]), result([uint64Log(15_700n)])],
        },
      ],
    })
    const err = await readTombstones([TOMB(1)], CTX).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect((err as Error).message).toMatch(/invalid Box reference/)
  })

  it.each([
    ['too few results', [result([boolLog(false)])]],
    [
      'too many results',
      [result([boolLog(false)]), result([uint64Log(1n)]), result([uint64Log(1n)])],
    ],
    ['no results', []],
  ])('throws for %s', async (_name, txnResults) => {
    simulated(txnResults)
    await expect(readTombstones([TOMB(1)], CTX)).rejects.toThrow(ConnectChainReadError)
  })

  it.each([
    ['no round', { lastRound: undefined }],
    ['round 0', { lastRound: 0n }],
    ['no group', { txnGroups: [] }],
    ['no list of groups', { txnGroups: undefined }],
    [
      'two groups',
      {
        txnGroups: [
          { txnResults: [result([boolLog(false)]), result([uint64Log(1n)])] },
          { txnResults: [result([boolLog(false)]), result([uint64Log(1n)])] },
        ],
      },
    ],
    ['a group with no list of results', { txnGroups: [{}] }],
  ])('throws for an answer with %s', async (_name, over) => {
    simulated([result([boolLog(false)]), result([uint64Log(15_700n)])], over)
    await expect(readTombstones([TOMB(1)], CTX)).rejects.toThrow(ConnectChainReadError)
  })

  // Each of these is the hasTombstone call's result, beside a good cost.
  it.each([
    ['no logs', undefined],
    ['an empty log list', []],
    ['a last log with no return prefix', [Uint8Array.of(0x80)]],
    ['a last log with a wrong prefix', [Uint8Array.of(0x15, 0x1f, 0x7c, 0x76, 0x00)]],
    ['a prefix and no value', [logged()]],
    ['a value two bytes long', [logged(0x00, 0x00)]],
    ['a byte that is not a bool', [logged(0x01)]],
    // What a method that returned a uint64 would log: 0 must not read as false.
    ['a uint64 where the bool should be', [uint64Log(0n)]],
    // The return is the LAST log: an earlier one that looks right says nothing.
    ['a good return followed by another log', [boolLog(false), Uint8Array.of(1, 2, 3)]],
    ['a log that is not bytes', ['FR98dQA=']],
    ['a txn result missing', 'no txnResult'],
  ])('throws for a tombstone answer with %s', async (_name, logs) => {
    const first = logs === 'no txnResult' ? {} : result(logs as unknown[] | undefined)
    simulated([first, result([uint64Log(15_700n)])])
    await expect(readTombstones([TOMB(1)], CTX)).rejects.toThrow(ConnectChainReadError)
  })

  it('throws when any one answer of several is unreadable, the others clean', async () => {
    simulated([result([boolLog(false)]), result([]), result([uint64Log(15_700n)])])
    await expect(readTombstones([TOMB(1), TOMB(2)], CTX)).rejects.toThrow(ConnectChainReadError)
  })

  it.each([
    ['no logs', undefined],
    ['a cost of 0', [uint64Log(0n)]],
    ['a cost four bytes long', [logged(0, 0, 0x3d, 0x54)]],
    ['a cost with no return prefix', [algosdk.bigIntToBytes(15_700n, 8)]],
  ])('throws for a cost answer with %s', async (_name, logs) => {
    simulated([result([boolLog(false)]), result(logs)])
    await expect(readTombstones([TOMB(1)], CTX)).rejects.toThrow(ConnectChainReadError)
  })

  // Every failure leaves as the one type the callers' retry and "couldn't
  // read the chain" paths know, with what the SDK threw behind it.
  it('throws a failed request as a chain read error, with the failure as its cause', async () => {
    const failure = new Error('Network request error. Received status 503')
    simulateTransactions.mockReturnValue({
      do: async () => {
        throw failure
      },
    })
    const err = await readTombstones([TOMB(1)], CTX).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect((err as Error).message).toMatch(/503/)
    // The SDK wraps the request's error in its own; the original is under it.
    const causes: unknown[] = []
    for (let c = (err as Error).cause; c !== undefined; c = (c as Error).cause) causes.push(c)
    expect(causes).toContain(failure)
  })

  // A node's own words reach the message. Whatever they say, a failed read
  // is not the wrong-network refusal, which no retry gets past.
  it.each([
    [
      'a failed request',
      () =>
        simulateTransactions.mockReturnValue({
          do: async () => {
            throw new Error(
              'Network request error. Received status 400: this algod does not serve mainnet',
            )
          },
        }),
    ],
    [
      'a refused group',
      () =>
        simulated([], {
          txnGroups: [{ failureMessage: 'this algod does not serve mainnet', txnResults: [] }],
        }),
    ],
  ])('never reads %s as an algod on another network, whatever it says', async (_name, serve) => {
    serve()
    const err = (await readTombstones([TOMB(1)], CTX).catch((e: unknown) => e)) as Error
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect(err).not.toBeInstanceOf(ConnectWrongNetworkError)
    expect(err.message).toMatch(/does not serve/)
  })

  it('names the app’s refusal as the cause of a refused read', async () => {
    simulated([], {
      txnGroups: [{ failureMessage: 'logic eval error: assert failed pc=1', txnResults: [] }],
    })
    const err = (await readTombstones([TOMB(1)], CTX).catch((e: unknown) => e)) as Error
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect(err.cause).toBeInstanceOf(SimulateFailedError)
  })

  // The app's usual algod client (algokit's) drops a request's options, so
  // the SDK's abort signal never reaches fetch through it: this client takes
  // none either, and the read must still end.
  it('throws when algod never answers, through a client that takes no abort signal', async () => {
    vi.useFakeTimers()
    simulateTransactions.mockReturnValue({ do: () => new Promise(() => {}) })
    const settled = readTombstones([TOMB(1)], CTX, 1_000).catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    const err = (await settled) as Error
    // The deadline's own error, as every other read here throws it: not a
    // failure of the SDK's wrapped a second time.
    expect(err).toBeInstanceOf(ConnectChainReadError)
    expect(err.message).toBe('algod did not answer in time')
    expect(err.cause).toBeUndefined()
  })

  it('hands the request its deadline too, for a client that does take one', async () => {
    vi.useFakeTimers()
    // The SDK builds the signal with AbortSignal.timeout, which runs on Node's
    // own timers in this environment, out of the fake clock's reach.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const c = new AbortController()
      setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms)
      return c.signal
    })
    let signal: AbortSignal | undefined
    simulateTransactions.mockReturnValue({
      do: (_headers: unknown, options?: { signal?: AbortSignal }) => {
        signal = options?.signal
        return new Promise(() => {})
      },
    })
    const settled = expect(readTombstones([TOMB(1)], CTX, 1_000)).rejects.toThrow(
      ConnectChainReadError,
    )
    await vi.advanceTimersByTimeAsync(999)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await settled
    expect(signal?.aborted).toBe(true)
  })

  it('waits 15 seconds by default, and leaves no timer behind an answer', async () => {
    vi.useFakeTimers()
    // The request's own deadline is an AbortSignal.timeout, which jsdom runs
    // on a timer nothing can clear; out of the way, the count below is the
    // race's alone.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
    simulateTransactions.mockReturnValue({ do: () => new Promise(() => {}) })
    let settled = false
    const read = readTombstones([TOMB(1)], CTX).catch((err: unknown) => {
      settled = true
      return err
    })
    await vi.advanceTimersByTimeAsync(14_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await read).toBeInstanceOf(ConnectChainReadError)

    answers([true])
    expect((await readTombstones([TOMB(1)], CTX, 1_000)).revoked).toEqual([true])
    expect(vi.getTimerCount()).toBe(0)
  })
})

// Through algosdk's own client and decoder, from the bytes a node or a
// gateway in front of one could send back with a 200.
describe('readTombstones, through algosdk’s decoder', () => {
  function serving(body: Uint8Array): algosdk.Algodv2 {
    const http = {
      get: async () => Promise.reject(new Error('unused')),
      delete: async () => Promise.reject(new Error('unused')),
      post: async () => ({ body, status: 200, headers: {} }),
    }
    // A BaseHTTPClient in place of a token: the server argument is unused.
    return new algosdk.Algodv2(http as unknown as algosdk.BaseHTTPClient, '')
  }

  function encoded(logs: Uint8Array[][], lastRound = 88n): Uint8Array {
    const stxn = new algosdk.SignedTransaction({
      txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: algosdk.getApplicationAddress(ESCROW_APP),
        receiver: algosdk.getApplicationAddress(ESCROW_APP),
        amount: 0,
        suggestedParams: CTX.params,
      }),
    })
    return algosdk.encodeMsgpack(
      new algosdk.modelsv2.SimulateResponse({
        lastRound,
        version: 2,
        txnGroups: [
          new algosdk.modelsv2.SimulateTransactionGroupResult({
            txnResults: logs.map(
              (l) =>
                new algosdk.modelsv2.SimulateTransactionResult({
                  txnResult: new algosdk.modelsv2.PendingTransactionResponse({
                    poolError: '',
                    txn: stxn,
                    logs: l,
                  }),
                }),
            ),
          }),
        ],
      }),
    )
  }

  it('reads a node’s own answer', async () => {
    const algod = serving(encoded([[boolLog(true)], [boolLog(false)], [uint64Log(15_700n)]]))
    expect(await readTombstones([TOMB(1), TOMB(2)], CTX, 1_000, algod)).toEqual({
      revoked: [true, false],
      mbr: 15_700n,
      round: 88n,
    })
  })

  // algosdk decodes an empty msgpack map as round 0 with no groups, and a
  // group with no fields as one with no results and no failure.
  it.each([
    ['an empty map', Uint8Array.of(0x80)],
    [
      'a group with nothing in it',
      algosdk.msgpackRawEncode(new Map([['txn-groups', [new Map()]]])),
    ],
    [
      'a round and a group with nothing in it',
      algosdk.msgpackRawEncode(
        new Map<string, unknown>([
          ['last-round', 9],
          ['txn-groups', [new Map()]],
        ]),
      ),
    ],
  ])('throws for %s', async (_name, body) => {
    await expect(readTombstones([TOMB(1)], CTX, 1_000, serving(body))).rejects.toThrow(
      ConnectChainReadError,
    )
  })

  // algosdk refuses to decode these itself: the read fails, whoever names it.
  it.each([
    ['an error body in JSON', new TextEncoder().encode('{"message":"rate limited"}')],
    ['a page of HTML', new TextEncoder().encode('<html>bad gateway</html>')],
    ['nothing at all', new Uint8Array()],
    ['msgpack nil', Uint8Array.of(0xc0)],
  ])('throws for %s', async (_name, body) => {
    await expect(readTombstones([TOMB(1)], CTX, 1_000, serving(body))).rejects.toThrow()
  })
})

const USDC = 31566704n
const ESCROW = 3628061142n
const IDS = { usdcAssetId: USDC, escrowAppId: ESCROW }
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))

// The escrow app's local state as algosdk 3.6 decodes it: keys as bytes.
const uintValue = (uint: bigint) => ({ bytes: new Uint8Array(), type: 2, uint })
const keyOf = (name: string) => new TextEncoder().encode(name)
const local = (pool: bigint, tickets: bigint) => [
  { key: keyOf('a'), value: uintValue(pool) },
  { key: keyOf('o'), value: uintValue(tickets) },
]

function account(fields: Record<string, unknown>) {
  accountInformation.mockReturnValue({
    do: async () => ({ address: CARD, round: 9n, amount: 0n, minBalance: 100_000n, ...fields }),
  })
}

describe('readAccount', () => {
  it('reads an account algod has never seen as holding nothing', async () => {
    account({})
    expect(await readAccount(CARD, IDS)).toEqual({
      address: CARD,
      balance: 0n,
      minBalance: 100_000n,
      authAddress: null,
      usdc: null,
      escrowOptedIn: false,
      round: 9n,
      escrowLocal: null,
    })
  })

  it('reads the balance, the USDC holding, the escrow opt-in and the auth address', async () => {
    account({
      amount: 481_000n,
      minBalance: 471_000n,
      authAddr: algosdk.Address.fromString(MAIN),
      assets: [
        { assetId: 7n, amount: 99n },
        { assetId: USDC, amount: 250_000n },
      ],
      appsLocalState: [{ id: 5n }, { id: ESCROW, keyValue: local(253_100n, 0n) }],
    })
    expect(await readAccount(CARD, IDS)).toEqual({
      address: CARD,
      balance: 481_000n,
      minBalance: 471_000n,
      authAddress: MAIN,
      usdc: 250_000n,
      escrowOptedIn: true,
      round: 9n,
      escrowLocal: { algoBalance: 253_100n, openTickets: 0n },
    })
  })

  // The read after a swap is held to the swap's round by this figure.
  it('carries the round algod read the account at', async () => {
    account({ round: 48_211_004n })
    expect((await readAccount(CARD, IDS)).round).toBe(48_211_004n)
  })

  it('reads through the client it is handed, not the current one', async () => {
    const own = vi.fn().mockReturnValue({
      do: async () => ({ address: CARD, round: 7n, amount: 5n, minBalance: 100_000n }),
    })
    const algod = { accountInformation: own } as unknown as algosdk.Algodv2
    expect(await readAccount(CARD, IDS, 1_000, algod)).toMatchObject({ balance: 5n, round: 7n })
    expect(own).toHaveBeenCalledWith(CARD)
    expect(accountInformation).not.toHaveBeenCalled()
  })

  // Opted in and holding nothing is not the same as not opted in: only the
  // second needs the opt-in leg and its 0.1 ALGO.
  it('tells an empty USDC holding from none', async () => {
    account({ amount: 200_000n, assets: [{ assetId: USDC, amount: 0n }] })
    expect((await readAccount(CARD, IDS)).usdc).toBe(0n)
  })

  it('counts neither another asset nor another app', async () => {
    account({ amount: 1n, assets: [{ assetId: 7n, amount: 5n }], appsLocalState: [{ id: 5n }] })
    expect(await readAccount(CARD, IDS)).toMatchObject({ usdc: null, escrowOptedIn: false })
  })

  // An error body read as an empty card would be funded as a new one.
  it('throws for a body that is not this account', async () => {
    accountInformation.mockReturnValue({ do: async () => ({ address: '', round: 0n, amount: 0n }) })
    await expect(readAccount(CARD, IDS)).rejects.toThrow(ConnectChainReadError)
    account({ address: OTHER })
    await expect(readAccount(CARD, IDS)).rejects.toThrow(ConnectChainReadError)
    account({ round: 0n })
    await expect(readAccount(CARD, IDS)).rejects.toThrow(ConnectChainReadError)
  })

  it('throws when algod never answers', async () => {
    vi.useFakeTimers()
    accountInformation.mockReturnValue({ do: () => new Promise(() => {}) })
    const settled = expect(readAccount(CARD, IDS, 1_000)).rejects.toThrow(
      'algod did not answer in time',
    )
    await vi.advanceTimersByTimeAsync(1_000)
    await settled
  })
})

describe('readAccount, the escrow app’s local state', () => {
  it('reads the pool and the ticket count from the same answer', async () => {
    account({
      amount: 481_000n,
      appsLocalState: [{ id: ESCROW, keyValue: local(253_100n, 2n) }],
    })
    const card = await readAccount(CARD, IDS)
    expect(card.escrowLocal).toEqual({ algoBalance: 253_100n, openTickets: 2n })
    expect(card.escrowOptedIn).toBe(true)
  })

  it('is null for an account not opted in, whatever other apps it holds', async () => {
    account({ appsLocalState: [{ id: 5n, keyValue: local(9n, 9n) }] })
    expect((await readAccount(CARD, IDS)).escrowLocal).toBeNull()
  })

  it('reads the keys in any order, beside the contract’s other locals', async () => {
    account({
      appsLocalState: [
        {
          id: ESCROW,
          keyValue: [
            { key: keyOf('r1'), value: uintValue(7n) },
            { key: keyOf('o'), value: uintValue(1n) },
            { key: keyOf('a'), value: uintValue(115_300n) },
          ],
        },
      ],
    })
    expect((await readAccount(CARD, IDS)).escrowLocal).toEqual({
      algoBalance: 115_300n,
      openTickets: 1n,
    })
  })

  // algod's JSON carries the key as base64. algosdk 3.6 decodes it to bytes
  // (pinned below with its own decoder), but its model also takes the text.
  it('takes a key given as algod’s base64 text', async () => {
    account({
      appsLocalState: [
        {
          id: ESCROW,
          keyValue: [
            { key: 'YQ==', value: uintValue(5n) },
            { key: 'bw==', value: uintValue(3n) },
          ],
        },
      ],
    })
    expect((await readAccount(CARD, IDS)).escrowLocal).toEqual({
      algoBalance: 5n,
      openTickets: 3n,
    })
  })

  it('passes over a key that is not base64, and reads the pool from its own key', async () => {
    account({
      appsLocalState: [
        {
          id: ESCROW,
          keyValue: [
            { key: '%%', value: uintValue(7n) },
            { key: keyOf('a'), value: uintValue(5n) },
            { key: keyOf('o'), value: uintValue(3n) },
          ],
        },
      ],
    })
    expect((await readAccount(CARD, IDS)).escrowLocal).toEqual({
      algoBalance: 5n,
      openTickets: 3n,
    })
  })

  // A decoder may hand each key as a view into one larger buffer: only the
  // view's own bytes are the key.
  it('reads a key that is a view into a larger buffer', async () => {
    const shared = keyOf('xaoy')
    account({
      appsLocalState: [
        {
          id: ESCROW,
          keyValue: [
            { key: shared.subarray(1, 2), value: uintValue(5n) },
            { key: shared.subarray(2, 3), value: uintValue(3n) },
          ],
        },
      ],
    })
    expect((await readAccount(CARD, IDS)).escrowLocal).toEqual({
      algoBalance: 5n,
      openTickets: 3n,
    })
  })

  it('reads algod’s own JSON, decoded by algosdk, as bytes keys', async () => {
    const body = JSON.stringify({
      address: CARD,
      amount: 481000,
      'amount-without-pending-rewards': 481000,
      'min-balance': 471000,
      'pending-rewards': 0,
      rewards: 0,
      round: 67543198,
      status: 'Offline',
      'total-apps-opted-in': 1,
      'total-assets-opted-in': 1,
      'total-created-apps': 0,
      'total-created-assets': 0,
      'apps-local-state': [
        {
          id: Number(ESCROW),
          'key-value': [
            { key: 'YQ==', value: { bytes: '', type: 2, uint: 253100 } },
            { key: 'bw==', value: { bytes: '', type: 2, uint: 0 } },
          ],
          schema: { 'num-byte-slice': 0, 'num-uint': 6 },
        },
      ],
    })
    const decoded = algosdk.decodeJSON(body, algosdk.modelsv2.Account)
    expect(decoded.appsLocalState?.[0].keyValue?.[0].key).toBeInstanceOf(Uint8Array)
    accountInformation.mockReturnValue({ do: async () => decoded })
    expect((await readAccount(CARD, IDS)).escrowLocal).toEqual({
      algoBalance: 253_100n,
      openTickets: 0n,
    })
  })

  // A missing ticket count read as zero would let a sweep close the card's
  // USDC holding with a request open, and that request's refund would go to
  // the escrow's treasury.
  it.each([
    ['no local state at all', undefined],
    ['no ticket count', [{ key: keyOf('a'), value: uintValue(1n) }]],
    ['no pool', [{ key: keyOf('o'), value: uintValue(0n) }]],
    [
      'a ticket count stored as bytes',
      [
        { key: keyOf('a'), value: uintValue(1n) },
        { key: keyOf('o'), value: { bytes: new Uint8Array([1]), type: 1, uint: 0n } },
      ],
    ],
    [
      'a key that only starts with the name',
      [
        { key: keyOf('a'), value: uintValue(1n) },
        { key: keyOf('ox'), value: uintValue(0n) },
      ],
    ],
    // Text that is not base64 names no key at all, the pool's least of all.
    [
      'a pool key that is not base64',
      [
        { key: '%%', value: uintValue(1n) },
        { key: keyOf('o'), value: uintValue(0n) },
      ],
    ],
    [
      'a key that is not bytes or text',
      [
        { key: keyOf('a'), value: uintValue(1n) },
        { key: 111, value: uintValue(0n) },
      ],
    ],
  ])('throws for an opted-in account with %s', async (_name, keyValue) => {
    account({ appsLocalState: [{ id: ESCROW, keyValue }] })
    await expect(readAccount(CARD, IDS)).rejects.toThrow(ConnectChainReadError)
  })

  // A hand-built answer, or another decoder, can give a uint as a JS number.
  const numberValue = (uint: number) => ({ bytes: new Uint8Array(), type: 2, uint })

  it('reads a uint of 0 given as a number as 0, not as missing', async () => {
    account({
      appsLocalState: [
        {
          id: ESCROW,
          keyValue: [
            { key: keyOf('a'), value: numberValue(253_100) },
            { key: keyOf('o'), value: numberValue(0) },
          ],
        },
      ],
    })
    expect((await readAccount(CARD, IDS)).escrowLocal).toEqual({
      algoBalance: 253_100n,
      openTickets: 0n,
    })
  })

  it.each([
    ['a negative number', -1],
    ['a number past the safe integers', 2 ** 53],
  ])('throws for a ticket count given as %s', async (_name, tickets) => {
    account({
      appsLocalState: [
        {
          id: ESCROW,
          keyValue: [
            { key: keyOf('a'), value: uintValue(1n) },
            { key: keyOf('o'), value: numberValue(tickets) },
          ],
        },
      ],
    })
    await expect(readAccount(CARD, IDS)).rejects.toThrow(ConnectChainReadError)
  })
})

// How every Connect read starts: the network proven, then the fee bounded.
describe('readCheckedParams, then checkedMinFee', () => {
  const checkedFeeOf = async (network: Network, timeoutMs?: number) => ({
    minFee: checkedMinFee(await readCheckedParams(network, timeoutMs)),
  })
  const MAINNET = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
  const TESTNET = 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='
  const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

  function serves(hash: Uint8Array | undefined, minFee: number | undefined = 1000) {
    getTransactionParams.mockReturnValue({ do: async () => ({ genesisHash: hash, minFee }) })
  }

  it.each([
    ['mainnet', MAINNET],
    ['testnet', TESTNET],
  ] as const)(
    'passes an algod that serves %s, and reports its minimum fee',
    async (network, hash) => {
      serves(bytes(hash), 1000)
      expect(await checkedFeeOf(network)).toEqual({ minFee: 1000n })
    },
  )

  it.each([
    ['mainnet', TESTNET],
    ['testnet', MAINNET],
  ] as const)('refuses, for %s, an algod on the other network', async (network, hash) => {
    serves(bytes(hash))
    await expect(checkedFeeOf(network)).rejects.toThrow(ConnectChainReadError)
  })

  it('refuses an answer with no genesis hash', async () => {
    serves(undefined)
    await expect(checkedFeeOf('mainnet')).rejects.toThrow(ConnectChainReadError)
  })

  it('takes a localnet algod at its word, whatever its genesis', async () => {
    serves(new Uint8Array(32).fill(9), 1000)
    expect(await checkedFeeOf('localnet')).toEqual({ minFee: 1000n })
  })

  // A zero fee would build a group the network refuses, after the swap.
  it.each([[0], [undefined]])('refuses a minimum fee of %j', async (minFee) => {
    getTransactionParams.mockReturnValue({
      do: async () => ({ genesisHash: bytes(MAINNET), minFee }),
    })
    await expect(checkedFeeOf('mainnet')).rejects.toThrow(ConnectChainReadError)
  })

  // The node is a user setting, and every group pays legs times this.
  it('takes a minimum fee of ten times the protocol’s, and refuses one µALGO more', async () => {
    serves(bytes(MAINNET), 10_000)
    expect(await checkedFeeOf('mainnet')).toEqual({ minFee: 10_000n })
    expect(MAX_MIN_FEE_MICROALGOS).toBe(10_000n)
    serves(bytes(MAINNET), 10_001)
    await expect(checkedFeeOf('mainnet')).rejects.toThrow(ConnectChainReadError)
  })

  it('throws when algod never answers', async () => {
    vi.useFakeTimers()
    getTransactionParams.mockReturnValue({ do: () => new Promise(() => {}) })
    const settled = expect(checkedFeeOf('mainnet', 1_000)).rejects.toThrow(
      'algod did not answer in time',
    )
    await vi.advanceTimersByTimeAsync(1_000)
    await settled
  })
})

describe('readCheckedParams', () => {
  const MAINNET = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='
  const hash = Uint8Array.from(atob(MAINNET), (c) => c.charCodeAt(0))

  // The send builds its group from these: they must be the algod's own, whole.
  it('hands back the algod’s params once its network is proven', async () => {
    const params = { genesisHash: hash, genesisID: 'mainnet-v1.0', firstValid: 7n, minFee: 1000 }
    getTransactionParams.mockReturnValue({ do: async () => params })
    expect(await readCheckedParams('mainnet')).toBe(params)
  })

  it('hands back nothing from an algod on another network', async () => {
    getTransactionParams.mockReturnValue({
      do: async () => ({ genesisHash: new Uint8Array(32).fill(1), minFee: 1000 }),
    })
    const err = await readCheckedParams('mainnet').catch((e: unknown) => e)
    // Its own type, and still a chain read error to whatever only asks that.
    expect(err).toBeInstanceOf(ConnectWrongNetworkError)
    expect(err).toBeInstanceOf(ConnectChainReadError)
  })

  it('reads through the client it is handed, not the current one', async () => {
    const params = { genesisHash: hash, minFee: 1000 }
    const own = vi.fn().mockReturnValue({ do: async () => params })
    const algod = { getTransactionParams: own } as unknown as algosdk.Algodv2
    expect(await readCheckedParams('mainnet', 1_000, algod)).toBe(params)
    expect(own).toHaveBeenCalledTimes(1)
    expect(getTransactionParams).not.toHaveBeenCalled()
  })
})

describe('readBlockTxIds', () => {
  const body = (text: string) => new TextEncoder().encode(text)
  function serves(text: string) {
    getBlockTxids.mockReturnValue({ doRaw: async () => body(text) })
  }

  it('returns the ids in the block', async () => {
    serves('{"blockTxids":["AAAA","BBBB"]}')
    expect(await readBlockTxIds(1_234n)).toEqual(['AAAA', 'BBBB'])
    expect(getBlockTxids).toHaveBeenCalledWith(1_234n)
  })

  it('returns an empty list for a block that holds no transaction', async () => {
    serves('{"blockTxids":[]}')
    expect(await readBlockTxIds(1_234n)).toEqual([])
  })

  // algosdk's own decoder turns each of these into an empty list: a block
  // with nothing in it, so a swap that landed there would read as lost.
  it.each([
    ['an empty object', '{}'],
    ['an error body', '{"message":"rate limited"}'],
    ['a null list', '{"blockTxids":null}'],
    ['a list of non-strings', '{"blockTxids":[1,2]}'],
    ['not JSON', '<html>bad gateway</html>'],
    ['JSON null', 'null'],
  ])('throws for %s', async (_name, text) => {
    serves(text)
    await expect(readBlockTxIds(1_234n)).rejects.toThrow(ConnectChainReadError)
  })

  it('passes an HTTP error on: a round that does not exist yet is a 404', async () => {
    const notYet = new Error('Network request error. Received status 404')
    getBlockTxids.mockReturnValue({ doRaw: async () => Promise.reject(notYet) })
    await expect(readBlockTxIds(1_234n)).rejects.toBe(notYet)
  })

  it('throws when algod never answers', async () => {
    vi.useFakeTimers()
    getBlockTxids.mockReturnValue({ doRaw: () => new Promise(() => {}) })
    let settled = false
    const read = readBlockTxIds(1_234n, 8_000).catch((err: unknown) => {
      settled = true
      return err
    })
    await vi.advanceTimersByTimeAsync(7_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await read).toBeInstanceOf(ConnectChainReadError)
  })

  it('reads through the client it is handed, not the current one', async () => {
    const own = vi.fn().mockReturnValue({ doRaw: async () => body('{"blockTxids":["CCCC"]}') })
    const algod = { getBlockTxids: own } as unknown as algosdk.Algodv2
    expect(await readBlockTxIds(9n, 1_000, algod)).toEqual(['CCCC'])
    expect(own).toHaveBeenCalledWith(9n)
    expect(getBlockTxids).not.toHaveBeenCalled()
  })
})
