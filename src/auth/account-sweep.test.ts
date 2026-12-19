/**
 * Group-composition coverage for `sweepAccount`:
 *
 *  - Full sweep with n=0 holdings: single closing payment.
 *  - Full sweep with n=2 holdings: MBR pre-fund + 2 opt-ins + 2 axfers +
 *    closing payment, in that exact order, with the right signer per leg.
 *  - Full sweep at the boundary n = MAX_FULL_SWEEP_ASSETS (= 7): still a
 *    full sweep, 2·7 + 2 = 16 txns.
 *  - Fallback when n > MAX_FULL_SWEEP_ASSETS: only the known-asset subset
 *    is swept, no `closeRemainderTo` is set, source is left open.
 *  - Invalid args: source == destination throws.
 *
 * Strategy mirrors `sign-submit.test.ts` — stub `getAlgorandClient` to
 * return a composer that records every `addPayment` / `addAssetOptIn` /
 * `addAssetTransfer` call (including which signer instance was attached),
 * and stub `getAlgodClient` so the pre-group `accountInformation` read
 * returns canned holdings. Tests assert on the captured calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SOURCE_ADDR = 'SOURCEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const DEST_ADDR = 'DESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

const USDC_ASSET_ID = 749134291n
const HAY_ASSET_ID = 749134292n

interface PaymentCall {
  kind: 'payment'
  sender: string
  receiver: string
  amountMicroAlgos: bigint
  closeRemainderTo: string | undefined
  signerRef: unknown
}
interface OptInCall {
  kind: 'optin'
  sender: string
  assetId: bigint
  signerRef: unknown
}
interface AxferCall {
  kind: 'axfer'
  sender: string
  receiver: string
  assetId: bigint
  amount: bigint
  closeAssetTo: string | undefined
  signerRef: unknown
}
type ComposerCall = PaymentCall | OptInCall | AxferCall

let groups: ComposerCall[][] = []
let currentGroup: ComposerCall[] | null = null

interface MockAssetHolding {
  assetId: bigint
  amount: bigint
}

let mockAccountInfo: {
  amount: number | bigint
  minBalance: number | bigint
  assets?: MockAssetHolding[]
} = { amount: 0, minBalance: 100_000 }

interface AlgoAmountLike {
  microAlgos: bigint
}

function createGroupStub() {
  const g = {
    addPayment(params: {
      sender: string
      receiver: string
      amount: AlgoAmountLike
      closeRemainderTo?: string
      signer?: unknown
    }) {
      currentGroup!.push({
        kind: 'payment',
        sender: params.sender,
        receiver: params.receiver,
        amountMicroAlgos: BigInt(params.amount.microAlgos),
        closeRemainderTo: params.closeRemainderTo,
        signerRef: params.signer,
      })
      return g
    },
    addAssetOptIn(params: { sender: string; assetId: bigint; signer?: unknown }) {
      currentGroup!.push({
        kind: 'optin',
        sender: params.sender,
        assetId: params.assetId,
        signerRef: params.signer,
      })
      return g
    },
    addAssetTransfer(params: {
      sender: string
      receiver: string
      assetId: bigint
      amount: bigint
      closeAssetTo?: string
      signer?: unknown
    }) {
      currentGroup!.push({
        kind: 'axfer',
        sender: params.sender,
        receiver: params.receiver,
        assetId: params.assetId,
        amount: params.amount,
        closeAssetTo: params.closeAssetTo,
        signerRef: params.signer,
      })
      return g
    },
    async send() {
      const ids = currentGroup!.map((_, i) => `SWEEP_TX_${groups.length}_${i}`)
      const confirmations = currentGroup!.map(() => ({
        confirmedRound: 4242n,
      }))
      return { txIds: ids, confirmations }
    },
  }
  return g
}

vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => ({
    accountInformation: (_addr: string) => ({
      do: async () => mockAccountInfo,
    }),
  }),
  getAlgorandClient: () => ({
    newGroup: () => {
      currentGroup = []
      groups.push(currentGroup)
      return createGroupStub()
    },
  }),
}))

// The fallback path's known-asset set now sources USDC from the escrow
// contract's global state via `resolveUsdcAssetId` (HAY still comes from
// VITE_ZS_HAY_ASA_ID). Stub the escrow read so these tests stay
// hermetic; the id is read inside the async closure, so the top-level
// const reference is safe.
vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: vi.fn(async () => USDC_ASSET_ID),
}))

// Stub the makeAccountTransactionSigner adapter so we can verify which
// underlying byte-signer was routed to each leg. The real adapter wraps a
// Signer into a TransactionSigner; for the composition tests we only care
// that the source legs got the source byte-signer reference and the dest
// legs got the dest byte-signer reference. We tag the returned function
// object so the assertion can compare references.
vi.mock('../algorand/signer', () => ({
  makeAccountTransactionSigner: (signer: unknown, address: string) => {
    const fn = async () => [] as unknown
    ;(fn as unknown as { __taggedSigner: unknown }).__taggedSigner = signer
    ;(fn as unknown as { __taggedAddress: string }).__taggedAddress = address
    return fn
  },
}))

function makeSigner(label: string) {
  return {
    __label: label,
    sign: vi.fn(async (_msg: Uint8Array) => new Uint8Array(64)),
  }
}

function taggedSignerOf(call: ComposerCall): unknown {
  return (call.signerRef as { __taggedSigner: unknown }).__taggedSigner
}

beforeEach(() => {
  vi.stubEnv('VITE_ZS_HAY_ASA_ID', HAY_ASSET_ID.toString())
  groups = []
  currentGroup = null
  mockAccountInfo = { amount: 0, minBalance: 100_000 }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('sweepAccount — full sweep (happy path)', () => {
  it('n=0 holdings collapses to a single closeRemainderTo payment', async () => {
    mockAccountInfo = { amount: 5_000_000, minBalance: 100_000, assets: [] }
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    const result = await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
    })

    expect(result.status).toBe('full-sweep-closed')
    expect(result.sourceClosed).toBe(true)
    expect(result.assetIdsSwept).toEqual([])
    expect(groups).toHaveLength(1)
    const g = groups[0]
    expect(g).toHaveLength(1)
    expect(g[0].kind).toBe('payment')
    const pay = g[0] as PaymentCall
    expect(pay.sender).toBe(SOURCE_ADDR)
    expect(pay.receiver).toBe(DEST_ADDR)
    expect(pay.amountMicroAlgos).toBe(0n)
    expect(pay.closeRemainderTo).toBe(DEST_ADDR)
    expect(taggedSignerOf(pay)).toBe(sourceSigner)
  })

  it('n=2 holdings: MBR pre-fund + 2 opt-ins + 2 axfers + closing payment in order', async () => {
    mockAccountInfo = {
      amount: 5_000_000,
      minBalance: 300_000,
      assets: [
        { assetId: USDC_ASSET_ID, amount: 1_234_000n },
        { assetId: HAY_ASSET_ID, amount: 5_678_000n },
      ],
    }
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    const result = await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
    })

    expect(result.status).toBe('full-sweep-closed')
    expect(result.assetIdsSwept).toEqual([USDC_ASSET_ID, HAY_ASSET_ID])

    const g = groups[0]
    expect(g).toHaveLength(2 + 2 * 2) // = 6

    // [0] MBR pre-fund — source → dest.
    expect(g[0].kind).toBe('payment')
    const mbr = g[0] as PaymentCall
    expect(mbr.sender).toBe(SOURCE_ADDR)
    expect(mbr.receiver).toBe(DEST_ADDR)
    // base + 2·per-asset + 2·minFee = 100_000 + 200_000 + 2_000 = 302_000.
    expect(mbr.amountMicroAlgos).toBe(302_000n)
    expect(mbr.closeRemainderTo).toBeUndefined()
    expect(taggedSignerOf(mbr)).toBe(sourceSigner)

    // [1..2] dest opt-ins.
    for (let i = 0; i < 2; i++) {
      const oi = g[1 + i] as OptInCall
      expect(oi.kind).toBe('optin')
      expect(oi.sender).toBe(DEST_ADDR)
      expect(taggedSignerOf(oi)).toBe(destinationSigner)
    }
    expect((g[1] as OptInCall).assetId).toBe(USDC_ASSET_ID)
    expect((g[2] as OptInCall).assetId).toBe(HAY_ASSET_ID)

    // [3..4] source axfers with closeAssetTo.
    for (let i = 0; i < 2; i++) {
      const ax = g[3 + i] as AxferCall
      expect(ax.kind).toBe('axfer')
      expect(ax.sender).toBe(SOURCE_ADDR)
      expect(ax.receiver).toBe(DEST_ADDR)
      expect(ax.closeAssetTo).toBe(DEST_ADDR)
      expect(taggedSignerOf(ax)).toBe(sourceSigner)
    }
    expect((g[3] as AxferCall).assetId).toBe(USDC_ASSET_ID)
    expect((g[3] as AxferCall).amount).toBe(1_234_000n)
    expect((g[4] as AxferCall).assetId).toBe(HAY_ASSET_ID)
    expect((g[4] as AxferCall).amount).toBe(5_678_000n)

    // [5] closing payment.
    expect(g[5].kind).toBe('payment')
    const close = g[5] as PaymentCall
    expect(close.sender).toBe(SOURCE_ADDR)
    expect(close.receiver).toBe(DEST_ADDR)
    expect(close.amountMicroAlgos).toBe(0n)
    expect(close.closeRemainderTo).toBe(DEST_ADDR)
    expect(taggedSignerOf(close)).toBe(sourceSigner)
  })

  it('n=7 (boundary) fits a full sweep in the 16-txn cap', async () => {
    const assets = Array.from({ length: 7 }, (_, i) => ({
      assetId: BigInt(1000 + i),
      amount: BigInt(10_000 + i),
    }))
    mockAccountInfo = { amount: 10_000_000, minBalance: 800_000, assets }
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    const result = await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
    })

    expect(result.status).toBe('full-sweep-closed')
    expect(groups[0]).toHaveLength(2 + 2 * 7) // 16
    expect(result.assetIdsSwept.length).toBe(7)
    expect(result.sourceClosed).toBe(true)
  })
})

describe('sweepAccount — fallback (n > MAX_FULL_SWEEP_ASSETS)', () => {
  it('n=8 (over cap): sweeps only the known-asset subset and leaves source open', async () => {
    // 8 ASAs: USDC, HAY, and 6 junk ASAs.
    const junk = Array.from({ length: 6 }, (_, i) => ({
      assetId: BigInt(9000 + i),
      amount: BigInt(1n),
    }))
    mockAccountInfo = {
      amount: 50_000_000,
      minBalance: 900_000,
      assets: [
        { assetId: USDC_ASSET_ID, amount: 1_000_000n },
        ...junk,
        { assetId: HAY_ASSET_ID, amount: 2_000_000n },
      ],
    }

    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    const result = await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
    })

    expect(result.status).toBe('partial-known-assets')
    expect(result.sourceClosed).toBe(false)
    expect(new Set(result.assetIdsSwept.map((id) => id.toString()))).toEqual(
      new Set([USDC_ASSET_ID.toString(), HAY_ASSET_ID.toString()]),
    )
    expect(result.sourceHoldingsObserved).toBe(8)

    const g = groups[0]
    // Layout: MBR pre-fund + 2 opt-ins + 2 axfers + non-closing ALGO pay = 6 txns.
    expect(g).toHaveLength(2 + 2 * 2)

    // No leg sets closeRemainderTo — source must stay open.
    for (const c of g) {
      if (c.kind === 'payment') {
        expect((c as PaymentCall).closeRemainderTo).toBeUndefined()
      }
    }

    // The two opt-ins and two axfers target only the known assets.
    const optIns = g.filter((c) => c.kind === 'optin') as OptInCall[]
    const axfers = g.filter((c) => c.kind === 'axfer') as AxferCall[]
    expect(new Set(optIns.map((o) => o.assetId.toString()))).toEqual(
      new Set([USDC_ASSET_ID.toString(), HAY_ASSET_ID.toString()]),
    )
    expect(new Set(axfers.map((a) => a.assetId.toString()))).toEqual(
      new Set([USDC_ASSET_ID.toString(), HAY_ASSET_ID.toString()]),
    )
    // Every axfer closes its asset position (so source's per-asset MBR is
    // released on swept assets even in the partial path).
    for (const a of axfers) {
      expect(a.closeAssetTo).toBe(DEST_ADDR)
    }

    // Final ALGO payment doesn't close source (sourceClosed=false).
    const lastPay = [...g].reverse().find((c) => c.kind === 'payment') as PaymentCall
    expect(lastPay.sender).toBe(SOURCE_ADDR)
    expect(lastPay.receiver).toBe(DEST_ADDR)
    expect(lastPay.closeRemainderTo).toBeUndefined()
  })

  it('accepts a caller-provided knownAssetIds list (does not depend on env)', async () => {
    mockAccountInfo = {
      amount: 20_000_000,
      minBalance: 900_000,
      assets: Array.from({ length: 8 }, (_, i) => ({
        assetId: BigInt(100 + i),
        amount: BigInt(1000),
      })),
    }
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    const result = await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
      knownAssetIds: [102n, 105n],
    })

    expect(result.status).toBe('partial-known-assets')
    expect(new Set(result.assetIdsSwept.map((id) => id.toString()))).toEqual(
      new Set(['102', '105']),
    )
  })
})

// When the destination has already been touched by the cold-start faucet
// path (`ensureSessionFunded`) before the account move runs, the
// sweep must (a) skip its MBR pre-fund leg and (b) skip opt-in legs for
// any asset the destination is already opted into. Without that, the
// group would either inflate the close balance redundantly or — worse —
// fail at consensus on a duplicate opt-in.
describe('sweepAccount — destination-aware (migration after cold-start faucet)', () => {
  it('skips MBR pre-fund and opt-in for an already-opted-in dest asset', async () => {
    mockAccountInfo = {
      amount: 5_000_000,
      minBalance: 300_000,
      assets: [
        { assetId: USDC_ASSET_ID, amount: 1_234_000n },
        { assetId: HAY_ASSET_ID, amount: 5_678_000n },
      ],
    }
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    const result = await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
      destinationState: {
        // Cold-start gave dest 2 ALGO and opted into vUSDC.
        algoMicroalgos: 2_000_000n,
        optedInAssetIds: [USDC_ASSET_ID],
      },
    })

    expect(result.status).toBe('full-sweep-closed')
    expect(result.assetIdsSwept).toEqual([USDC_ASSET_ID, HAY_ASSET_ID])

    const g = groups[0]
    // No MBR pre-fund payment, 1 opt-in (HAY only — vUSDC already opted),
    // 2 axfers (both source holdings), 1 closing payment = 4 legs total.
    expect(g).toHaveLength(4)

    // No source→dest payment with a non-zero amount: dest is already
    // funded, so the MBR leg is suppressed.
    const payments = g.filter((c) => c.kind === 'payment') as PaymentCall[]
    for (const p of payments) {
      expect(p.amountMicroAlgos).toBe(0n)
    }

    // Single opt-in, for HAY only.
    const optIns = g.filter((c) => c.kind === 'optin') as OptInCall[]
    expect(optIns).toHaveLength(1)
    expect(optIns[0].assetId).toBe(HAY_ASSET_ID)
    expect(optIns[0].sender).toBe(DEST_ADDR)
    expect(taggedSignerOf(optIns[0])).toBe(destinationSigner)

    // Both axfers still emitted — source closes both positions onto dest.
    const axfers = g.filter((c) => c.kind === 'axfer') as AxferCall[]
    expect(axfers).toHaveLength(2)
    for (const a of axfers) {
      expect(a.sender).toBe(SOURCE_ADDR)
      expect(a.closeAssetTo).toBe(DEST_ADDR)
    }
    expect(new Set(axfers.map((a) => a.assetId.toString()))).toEqual(
      new Set([USDC_ASSET_ID.toString(), HAY_ASSET_ID.toString()]),
    )

    // Closing payment present, closeRemainderTo=dest.
    const close = g[g.length - 1] as PaymentCall
    expect(close.kind).toBe('payment')
    expect(close.closeRemainderTo).toBe(DEST_ADDR)
    expect(close.amountMicroAlgos).toBe(0n)
  })

  it('drops the MBR pre-fund when dest is funded even with no opted-in assets', async () => {
    mockAccountInfo = {
      amount: 4_000_000,
      minBalance: 200_000,
      assets: [{ assetId: HAY_ASSET_ID, amount: 1n }],
    }
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')

    const { sweepAccount } = await import('./account-sweep.ts')
    await sweepAccount({
      sourceAddress: SOURCE_ADDR,
      sourceSigner,
      destinationAddress: DEST_ADDR,
      destinationSigner,
      destinationState: {
        algoMicroalgos: 10_000_000n,
        optedInAssetIds: [],
      },
    })

    const g = groups[0]
    // 1 opt-in + 1 axfer + 1 close = 3 legs (no MBR pre-fund).
    expect(g).toHaveLength(3)
    expect(g[0].kind).toBe('optin')
    expect(g[1].kind).toBe('axfer')
    expect(g[2].kind).toBe('payment')
    expect((g[2] as PaymentCall).closeRemainderTo).toBe(DEST_ADDR)
  })
})

describe('sweepAccount — invalid args', () => {
  it('throws when source equals destination', async () => {
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')
    const { sweepAccount } = await import('./account-sweep.ts')
    await expect(
      sweepAccount({
        sourceAddress: SOURCE_ADDR,
        sourceSigner,
        destinationAddress: SOURCE_ADDR,
        destinationSigner,
      }),
    ).rejects.toThrow(/differ/)
  })

  it('throws when either address is empty', async () => {
    const sourceSigner = makeSigner('source')
    const destinationSigner = makeSigner('dest')
    const { sweepAccount } = await import('./account-sweep.ts')
    await expect(
      sweepAccount({
        sourceAddress: '',
        sourceSigner,
        destinationAddress: DEST_ADDR,
        destinationSigner,
      }),
    ).rejects.toThrow(/required/)
  })
})
