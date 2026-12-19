import { SwapComposer } from '@txnlab/haystack-router'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Signer } from '../auth/sign-submit'
import { capOwnLegValidity, convertUsdcToAlgo, type ReverseConvertOptions } from './convert'
import type { SerializedSwapQuote, WireSwapTransaction } from './router-wire'

// The real SwapComposer and real algosdk transactions throughout: what the
// tests pin is which bytes reach algod, so only the network edges are fakes.

const USDC = 31566704n
const ROUTER_APP = 1002541853n
const OPT_IN_APP = 777
const FIRST = 50_000_000n
const CONFIRMED = FIRST + 4n
const QUOTED_ALGO = 5_000_000n

const USER = algosdk.generateAccount()
const ROUTER = algosdk.generateAccount()

function params(firstValid: bigint, lastValid: bigint, fee = 0n): algosdk.SuggestedParams {
  return {
    flatFee: true,
    fee,
    minFee: 1_000n,
    firstValid,
    lastValid,
    genesisID: 'mainnet-v1.0',
    genesisHash: new Uint8Array(32).fill(7),
  }
}

function callerLeg(firstValid = FIRST, lastValid = FIRST + 1_000n): algosdk.Transaction {
  return algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: USER.addr,
    receiver: ROUTER.addr,
    assetIndex: USDC,
    amount: 1_000_000n,
    suggestedParams: params(firstValid, lastValid, 13_000n),
  })
}

function routerLeg(firstValid = FIRST, lastValid = FIRST + 1_000n): algosdk.Transaction {
  return algosdk.makeApplicationNoOpTxnFromObject({
    sender: ROUTER.addr,
    appIndex: ROUTER_APP,
    suggestedParams: params(firstValid, lastValid),
  })
}

// The router's wire shape: the secret key arrives as a JSON object of byte
// values, which the SDK reads back with Object.values.
const ROUTER_SIGNATURE: WireSwapTransaction['signature'] = {
  type: 'secret_key',
  value: Object.fromEntries(Array.from(ROUTER.sk, (b, i) => [String(i), b])),
}

function wire(legs: { txn: algosdk.Transaction; own: boolean }[]): WireSwapTransaction[] {
  algosdk.assignGroupID(legs.map((l) => l.txn))
  return legs.map(({ txn, own }) => ({
    data: algosdk.bytesToBase64(algosdk.encodeUnsignedTransaction(txn)),
    group: algosdk.bytesToBase64(txn.group!),
    logicSigBlob: false,
    signature: own ? false : ROUTER_SIGNATURE,
  }))
}

function quote(requiredAppOptIns: number[] = []): SerializedSwapQuote {
  return {
    quote: QUOTED_ALGO.toString(),
    amount: '1000000',
    fromASAID: Number(USDC),
    toASAID: 0,
    type: 'fixed-input',
    requiredAppOptIns,
    flattenedRoute: {},
  } as unknown as SerializedSwapQuote
}

interface Chain {
  quote: SerializedSwapQuote
  txns: WireSwapTransaction[]
  optInParams: algosdk.SuggestedParams
  posted: Uint8Array[]
  sendError?: Error
  log: string[]
}

let chain: Chain

const fetchSwapQuote = vi.fn(async () => chain.quote)
const fetchSwapTxns = vi.fn(async () => ({ txns: chain.txns }))

vi.mock('./router', async () => {
  const wireModule = await vi.importActual<typeof import('./router-wire')>('./router-wire')
  return {
    fetchSwapQuote: () => fetchSwapQuote(),
    fetchSwapTxns: () => fetchSwapTxns(),
    deserializeSwapQuote: wireModule.deserializeSwapQuote,
  }
})

const fakeAlgod = {
  accountInformation: () => ({ do: async () => ({ appsLocalState: [{ id: ROUTER_APP }] }) }),
  getTransactionParams: () => ({ do: async () => chain.optInParams }),
  sendRawTransaction: (stxns: Uint8Array[]) => ({
    do: async () => {
      chain.log.push('send')
      chain.posted.push(...stxns.map((s) => s.slice()))
      if (chain.sendError) throw chain.sendError
      return { txid: '' }
    },
  }),
  status: () => ({ do: async () => ({ lastRound: CONFIRMED - 1n }) }),
  pendingTransactionInformation: () => ({ do: async () => ({ confirmedRound: CONFIRMED }) }),
  statusAfterBlock: () => ({ do: async () => ({}) }),
}

vi.mock('../algorand/algod', () => ({
  resolveAlgodConfig: () => ({ network: 'mainnet', endpoint: '', token: '' }),
  getAlgodClient: () => fakeAlgod,
}))

vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => USDC,
}))

vi.mock('./balances', () => ({ submitUsdcOptIn: vi.fn() }))

const sign = vi.fn(async (_message: Uint8Array) => {
  chain.log.push('sign')
  return new Uint8Array(64)
})
const signer: Signer = { sign: (message) => sign(message) }

function convert(extra: Partial<ReverseConvertOptions> = {}) {
  return convertUsdcToAlgo({
    signer,
    address: USER.addr.toString(),
    usdcBaseUnits: 1_000_000n,
    ...extra,
  })
}

const postedTxns = () => chain.posted.map((blob) => algosdk.decodeSignedTransaction(blob).txn)
const postedCaller = () => postedTxns().filter((t) => t.sender.toString() === USER.addr.toString())

beforeEach(() => {
  chain = {
    quote: quote(),
    txns: wire([
      { txn: callerLeg(), own: true },
      { txn: routerLeg(), own: false },
    ]),
    optInParams: params(FIRST, FIRST + 1_000n),
    posted: [],
    log: [],
  }
  sign.mockClear()
  fetchSwapQuote.mockClear()
  fetchSwapTxns.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('convertUsdcToAlgo onSigned', () => {
  it('is called once, after signing and before the send', async () => {
    const onSigned = vi.fn(() => {
      chain.log.push('onSigned')
    })
    await convert({ onSigned })
    expect(onSigned).toHaveBeenCalledTimes(1)
    expect(chain.log).toEqual(['sign', 'onSigned', 'send'])
  })

  it('is never called when signing throws', async () => {
    sign.mockRejectedValueOnce(new Error('passkey refused'))
    const onSigned = vi.fn()
    await expect(convert({ onSigned })).rejects.toThrow('passkey refused')
    expect(onSigned).not.toHaveBeenCalled()
    expect(chain.posted).toEqual([])
  })

  it('has been called when the send throws', async () => {
    chain.sendError = new Error('node unreachable')
    const onSigned = vi.fn(() => {
      chain.log.push('onSigned')
    })
    await expect(convert({ onSigned })).rejects.toThrow('node unreachable')
    expect(onSigned).toHaveBeenCalledTimes(1)
    expect(chain.log).toEqual(['sign', 'onSigned', 'send'])
  })

  it('stops the send when it throws', async () => {
    const onSigned = vi.fn(() => {
      throw new Error('could not record')
    })
    await expect(convert({ onSigned })).rejects.toThrow('could not record')
    expect(chain.posted).toEqual([])
  })

  it('reports the ids of the blobs actually posted, in order', async () => {
    chain.quote = quote([OPT_IN_APP])
    const onSigned = vi.fn()
    await convert({ onSigned })
    const ids = postedTxns().map((t) => t.txID())
    expect(ids).toHaveLength(3)
    expect(onSigned.mock.calls[0][0].txIds).toEqual(ids)
  })
})

describe('convertUsdcToAlgo validRounds', () => {
  it('posts the caller leg valid exactly validRounds after its first, the router leg untouched', async () => {
    await convert({ validRounds: 10n })
    const [caller, router] = postedTxns()
    expect(caller.sender.toString()).toBe(USER.addr.toString())
    expect(caller.firstValid).toBe(FIRST)
    expect(caller.lastValid).toBe(FIRST + 10n)
    expect(router.sender.toString()).toBe(ROUTER.addr.toString())
    expect(router.firstValid).toBe(FIRST)
    expect(router.lastValid).toBe(FIRST + 1_000n)
    expect(caller.group).toBeDefined()
    expect(router.group).toEqual(caller.group)
  })

  it('leaves a caller leg already under the cap at its own last-valid', async () => {
    chain.txns = wire([
      { txn: callerLeg(FIRST, FIRST + 5n), own: true },
      { txn: routerLeg(), own: false },
    ])
    await convert({ validRounds: 10n })
    expect(postedCaller()[0].lastValid).toBe(FIRST + 5n)
  })

  it('caps both of two caller legs', async () => {
    chain.txns = wire([
      { txn: callerLeg(FIRST, FIRST + 1_000n), own: true },
      { txn: routerLeg(), own: false },
      { txn: callerLeg(FIRST + 2n, FIRST + 900n), own: true },
    ])
    await convert({ validRounds: 10n })
    expect(postedCaller().map((t) => [t.firstValid, t.lastValid])).toEqual([
      [FIRST, FIRST + 10n],
      [FIRST + 2n, FIRST + 12n],
    ])
  })

  it('starts the window at our node’s round when the router built from stale params', async () => {
    // Seen on mainnet: the router's legs 64 rounds behind the chain. A cap
    // counted from the router's first-valid would have ended 54 rounds ago,
    // and the swap would be refused on arrival.
    const now = FIRST + 64n
    chain.optInParams = params(now, now + 1_000n)
    const onSigned = vi.fn()
    await convert({ validRounds: 10n, onSigned })
    const [caller, router] = postedTxns()
    expect([caller.firstValid, caller.lastValid]).toEqual([now, now + 10n])
    expect([router.firstValid, router.lastValid]).toEqual([FIRST, FIRST + 1_000n])
    // What the swap watch reads blocks over.
    expect(onSigned.mock.calls[0][0]).toMatchObject({ firstValid: now, lastValid: now + 10n })
  })

  it('throws before anything is signed when the router’s leg expired before our round', async () => {
    chain.optInParams = params(FIRST + 1_001n, FIRST + 2_001n)
    const onSigned = vi.fn()
    await expect(convert({ validRounds: 10n, onSigned })).rejects.toThrow(/expired at round/)
    expect(sign).not.toHaveBeenCalled()
    expect(onSigned).not.toHaveBeenCalled()
    expect(chain.posted).toEqual([])
  })

  it('throws before anything is signed when no leg is the caller’s', async () => {
    chain.txns = wire([{ txn: routerLeg(), own: false }])
    const composerSign = vi.spyOn(SwapComposer.prototype, 'sign')
    await expect(convert({ validRounds: 10n })).rejects.toThrow(/no transaction for this account/)
    expect(sign).not.toHaveBeenCalled()
    expect(composerSign).not.toHaveBeenCalled()
    expect(chain.posted).toEqual([])
  })

  it('refuses a signed group wider than asked, before onSigned and the send', async () => {
    // Stands in for an SDK that rebuilt the caller's leg and dropped the cap.
    const wide = callerLeg(FIRST, FIRST + 11n)
    vi.spyOn(SwapComposer.prototype, 'sign').mockResolvedValue([
      wide.attachSignature(USER.addr, new Uint8Array(64)),
    ])
    const onSigned = vi.fn()
    await expect(convert({ validRounds: 10n, onSigned })).rejects.toThrow(/more than the 10/)
    expect(onSigned).not.toHaveBeenCalled()
    expect(chain.posted).toEqual([])
  })
})

describe('convertUsdcToAlgo reported window', () => {
  // Group order is [SDK opt-in, caller, router]; the latest first-valid comes
  // from the first leg and the earliest last-valid from the last, so no single
  // leg's rounds can pass for the window.
  beforeEach(() => {
    chain.quote = quote([OPT_IN_APP])
    chain.optInParams = params(FIRST + 5n, FIRST + 1_005n)
    chain.txns = wire([
      { txn: callerLeg(FIRST, FIRST + 1_000n), own: true },
      { txn: routerLeg(FIRST + 1n, FIRST + 990n), own: false },
    ])
  })

  it('is the max first-valid and min last-valid over every leg, the opt-in included', async () => {
    const onSigned = vi.fn()
    await convert({ onSigned })
    const posted = postedTxns()
    expect(posted.map((t) => t.type)).toEqual(['appl', 'axfer', 'appl'])
    expect(posted[0].applicationCall?.appIndex).toBe(BigInt(OPT_IN_APP))
    expect(onSigned.mock.calls[0][0]).toMatchObject({
      firstValid: FIRST + 5n,
      lastValid: FIRST + 990n,
    })
  })

  it('narrows to the capped caller leg when validRounds is set, counted from our node’s round', async () => {
    const onSigned = vi.fn()
    await convert({ validRounds: 10n, onSigned })
    expect(onSigned.mock.calls[0][0]).toMatchObject({
      firstValid: FIRST + 5n,
      lastValid: FIRST + 15n,
    })
  })
})

describe('convertUsdcToAlgo with neither option', () => {
  it('posts the router’s own last-valid and never calls sign() before execute()', async () => {
    const composerSign = vi.spyOn(SwapComposer.prototype, 'sign')
    await convert()
    expect(postedCaller()[0].lastValid).toBe(FIRST + 1_000n)
    expect(composerSign).not.toHaveBeenCalled()
    expect(chain.posted).toHaveLength(2)
  })

  it('keeps the router’s rounds on the autoswap path and with onSigned alone, however far our node is ahead', async () => {
    chain.optInParams = params(FIRST + 64n, FIRST + 1_064n)
    await convert()
    expect(postedCaller().map((t) => [t.firstValid, t.lastValid])).toEqual([
      [FIRST, FIRST + 1_000n],
    ])
    chain.posted = []
    await convert({ onSigned: () => {} })
    expect(postedCaller().map((t) => [t.firstValid, t.lastValid])).toEqual([
      [FIRST, FIRST + 1_000n],
    ])
  })

  it('still refuses a drifted quote before any transaction is fetched or signed', async () => {
    await expect(convert({ minAlgoMicroalgos: QUOTED_ALGO + 1n })).rejects.toThrow(/drifted/)
    expect(fetchSwapTxns).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(chain.posted).toEqual([])
  })
})

describe('convertUsdcToAlgo confirmedRound', () => {
  it('is returned with neither option', async () => {
    expect((await convert()).confirmedRound).toBe(CONFIRMED)
  })

  it('is returned on the bounded path', async () => {
    expect((await convert({ validRounds: 10n, onSigned: () => {} })).confirmedRound).toBe(CONFIRMED)
  })
})

describe('capOwnLegValidity', () => {
  const lastValidOf = (t: WireSwapTransaction) =>
    algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(t.data)).lastValid

  it('leaves a leg already at the cap byte-for-byte alone', () => {
    const txns = wire([
      { txn: callerLeg(FIRST, FIRST + 10n), own: true },
      { txn: routerLeg(), own: false },
    ])
    const capped = capOwnLegValidity(txns, 10n, FIRST)
    expect(capped[0]).toBe(txns[0])
    expect(capped[1]).toBe(txns[1])
  })

  it('leaves a leg whose first-valid is ahead of our node’s round on its own first-valid', () => {
    const txns = wire([
      { txn: callerLeg(FIRST + 2n, FIRST + 1_002n), own: true },
      { txn: routerLeg(), own: false },
    ])
    const [leg] = capOwnLegValidity(txns, 10n, FIRST)
    const t = algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(leg.data))
    expect([t.firstValid, t.lastValid]).toEqual([FIRST + 2n, FIRST + 12n])
  })

  it('raises a stale first-valid to our node’s round and caps from there', () => {
    const txns = wire([
      { txn: callerLeg(FIRST, FIRST + 1_000n), own: true },
      { txn: routerLeg(), own: false },
    ])
    const [leg, router] = capOwnLegValidity(txns, 10n, FIRST + 1n)
    const t = algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(leg.data))
    expect([t.firstValid, t.lastValid]).toEqual([FIRST + 1n, FIRST + 11n])
    expect(router).toBe(txns[1])
  })

  it('keeps a router last-valid that is already under the cap', () => {
    const txns = wire([
      { txn: callerLeg(FIRST, FIRST + 20n), own: true },
      { txn: routerLeg(), own: false },
    ])
    const [leg] = capOwnLegValidity(txns, 10n, FIRST + 15n)
    const t = algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(leg.data))
    expect([t.firstValid, t.lastValid]).toEqual([FIRST + 15n, FIRST + 20n])
  })

  it('caps a leg one round over the cap, and changes nothing else in it', () => {
    const txns = wire([
      { txn: callerLeg(FIRST, FIRST + 11n), own: true },
      { txn: routerLeg(), own: false },
    ])
    const capped = capOwnLegValidity(txns, 10n, FIRST)
    expect(lastValidOf(capped[0])).toBe(FIRST + 10n)
    const before = algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(txns[0].data))
    const after = algosdk.decodeUnsignedTransaction(algosdk.base64ToBytes(capped[0].data))
    ;(before as { lastValid: bigint }).lastValid = FIRST + 10n
    expect(algosdk.encodeUnsignedTransaction(after)).toEqual(
      algosdk.encodeUnsignedTransaction(before),
    )
    expect(capped[1]).toBe(txns[1])
  })

  it('throws when no leg is the caller’s', () => {
    expect(() => capOwnLegValidity(wire([{ txn: routerLeg(), own: false }]), 10n, FIRST)).toThrow(
      /no transaction for this account/,
    )
  })
})
