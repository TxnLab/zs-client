import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SOURCE = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const TARGET = 'AEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEA5RCDXMI'
const CREATOR = 'AIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBMXPWWNQ'

const CURRENT_APP_ID = 3628061142n
const RETIRED_APP_ID = 3616259864n
const MIN_FEE = 1_000n

// ── Group composer capture ───────────────────────────────────────────────────

interface AxferCall {
  type: 'axfer'
  sender: string
  receiver: string
  assetId: bigint
  amount: bigint
  closeAssetTo?: string
  closeRemainderTo?: string
  staticFee: bigint
  signer: unknown
  note?: string
}
interface PaymentCall {
  type: 'payment'
  sender: string
  receiver: string
  amount: bigint
  closeRemainderTo?: string
  staticFee: bigint
  signer: unknown
  note?: string
}
type GroupCall = AxferCall | PaymentCall

let groupCalls: GroupCall[] = []
let groupSendCount = 0

function createGroupStub() {
  const stub = {
    addAssetTransfer: (p: Record<string, unknown>) => {
      groupCalls.push({
        type: 'axfer',
        sender: p.sender as string,
        receiver: p.receiver as string,
        assetId: p.assetId as bigint,
        amount: p.amount as bigint,
        closeAssetTo: p.closeAssetTo as string | undefined,
        closeRemainderTo: p.closeRemainderTo as string | undefined,
        staticFee: (p.staticFee as { microAlgo: bigint }).microAlgo,
        signer: p.signer,
        note: p.note as string | undefined,
      })
      return stub
    },
    addPayment: (p: Record<string, unknown>) => {
      groupCalls.push({
        type: 'payment',
        sender: p.sender as string,
        receiver: p.receiver as string,
        amount: (p.amount as { microAlgo: bigint }).microAlgo,
        closeRemainderTo: p.closeRemainderTo as string | undefined,
        staticFee: (p.staticFee as { microAlgo: bigint }).microAlgo,
        signer: p.signer,
        note: p.note as string | undefined,
      })
      return stub
    },
    // Not part of this composition — asserted absent.
    addAssetOptIn: () => {
      throw new Error('addAssetOptIn must never be used: the target has no signer here')
    },
    send: async () => {
      groupSendCount += 1
      return {
        txIds: ['G'.repeat(52), 'H'.repeat(52)],
        confirmations: [{ confirmedRound: 4242n }],
      }
    },
  }
  return stub
}

let mockAppsLocalState: { id: bigint }[] = []

vi.mock('./algod', () => ({
  getAlgodClient: () => ({
    accountInformation: (_addr: string) => ({
      do: async () => ({ appsLocalState: mockAppsLocalState }),
    }),
  }),
  getAlgorandClient: () => ({
    getSuggestedParams: async () => ({ minFee: MIN_FEE }),
    newGroup: () => createGroupStub(),
  }),
}))

// Only the two constants the execute module imports; the preflight logic itself
// is covered in its own suite.
vi.mock('./dev-closeout-preflight', () => ({ CLOSEOUT_MAX_ASSETS: 15 }))

interface CloseCall {
  address: string
  appId: bigint
  signer: unknown
}
let closeCalls: CloseCall[] = []
let closeThrowsForApp = new Map<bigint, Error>()

vi.mock('./escrow', () => ({
  composeCloseDeposit: vi.fn(async (address: string, signer: unknown, appId: bigint) => {
    const err = closeThrowsForApp.get(appId)
    if (err) throw err
    closeCalls.push({ address, appId, signer })
    return `close-${appId}`
  }),
}))

// Tag the adapter's output so leg-level signer routing is assertable.
vi.mock('./signer', () => ({
  makeAccountTransactionSigner: vi.fn((signer: unknown, address: string) => {
    const fn = async () => [] as unknown
    Object.assign(fn, { __taggedSigner: signer, __taggedAddress: address })
    return fn
  }),
}))

const stubSigner = { sign: vi.fn(async () => new Uint8Array(64)) }

beforeEach(() => {
  groupCalls = []
  groupSendCount = 0
  closeCalls = []
  closeThrowsForApp = new Map()
  mockAppsLocalState = []
})

afterEach(() => {
  vi.restoreAllMocks()
})

const leg = (over: Record<string, unknown> = {}) => ({
  assetId: 42n,
  amount: 100n,
  destination: TARGET,
  kind: 'transfer' as const,
  unitName: null,
  ...over,
})

describe('runEscrowCloseouts', () => {
  it('closes each app in plan order, current app first', async () => {
    const { runEscrowCloseouts } = await import('./dev-closeout-execute')
    const outcomes = await runEscrowCloseouts(stubSigner, SOURCE, [
      { appId: CURRENT_APP_ID, isCurrent: true, poolMicroalgos: 1_150_000n },
      { appId: RETIRED_APP_ID, isCurrent: false, poolMicroalgos: 900_000n },
    ])
    expect(closeCalls.map((c) => c.appId)).toEqual([CURRENT_APP_ID, RETIRED_APP_ID])
    expect(closeCalls.every((c) => c.address === SOURCE)).toBe(true)
    expect(outcomes).toEqual([
      { appId: CURRENT_APP_ID, txId: `close-${CURRENT_APP_ID}`, reclaimedMicroalgos: 1_150_000n },
      { appId: RETIRED_APP_ID, txId: `close-${RETIRED_APP_ID}`, reclaimedMicroalgos: 900_000n },
    ])
  })

  it('does NOT swallow a failure — later apps are never attempted', async () => {
    // The divergence from reclaimRetiredEscrowDeposits: an app left opted in
    // makes the whole close impossible, so there is nothing to salvage.
    closeThrowsForApp.set(CURRENT_APP_ID, new Error('closeDeposit reverted'))
    const { runEscrowCloseouts } = await import('./dev-closeout-execute')
    await expect(
      runEscrowCloseouts(stubSigner, SOURCE, [
        { appId: CURRENT_APP_ID, isCurrent: true, poolMicroalgos: 0n },
        { appId: RETIRED_APP_ID, isCurrent: false, poolMicroalgos: 900_000n },
      ]),
    ).rejects.toThrow('closeDeposit reverted')
    expect(closeCalls).toEqual([])
  })

  it('reports progress per app before each send', async () => {
    const seen: [bigint, number, number][] = []
    const { runEscrowCloseouts } = await import('./dev-closeout-execute')
    await runEscrowCloseouts(
      stubSigner,
      SOURCE,
      [
        { appId: CURRENT_APP_ID, isCurrent: true, poolMicroalgos: 0n },
        { appId: RETIRED_APP_ID, isCurrent: false, poolMicroalgos: 0n },
      ],
      (appId, index, total) => seen.push([appId, index, total]),
    )
    expect(seen).toEqual([
      [CURRENT_APP_ID, 0, 2],
      [RETIRED_APP_ID, 1, 2],
    ])
  })

  it('is a no-op for an account with no escrow legs', async () => {
    const { runEscrowCloseouts } = await import('./dev-closeout-execute')
    expect(await runEscrowCloseouts(stubSigner, SOURCE, [])).toEqual([])
    expect(closeCalls).toEqual([])
  })
})

describe('assertNoAppLocalState', () => {
  it('resolves when the account holds no app local state', async () => {
    const { assertNoAppLocalState } = await import('./dev-closeout-execute')
    await expect(assertNoAppLocalState(SOURCE)).resolves.toBeUndefined()
  })

  it('throws naming every surviving app id', async () => {
    mockAppsLocalState = [{ id: CURRENT_APP_ID }, { id: 777n }]
    const { assertNoAppLocalState } = await import('./dev-closeout-execute')
    await expect(assertNoAppLocalState(SOURCE)).rejects.toThrow(
      new RegExp(`${CURRENT_APP_ID}, 777`),
    )
  })
})

describe('submitSourceSignedCloseSweep — composition', () => {
  it('emits n asset legs then exactly one closing payment, last', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    const result = await submitSourceSignedCloseSweep({
      sourceAddress: SOURCE,
      signer: stubSigner,
      targetAddress: TARGET,
      assetLegs: [leg({ assetId: 42n }), leg({ assetId: 43n, amount: 7n })],
    })

    expect(groupCalls.map((c) => c.type)).toEqual(['axfer', 'axfer', 'payment'])
    expect(groupSendCount).toBe(1)

    const closing = groupCalls[2] as PaymentCall
    expect(closing.closeRemainderTo).toBe(TARGET)
    expect(closing.amount).toBe(0n)
    expect(closing.receiver).toBe(TARGET)

    // closeRemainderTo appears on the closing payment and nowhere else.
    expect(groupCalls.filter((c) => c.closeRemainderTo !== undefined)).toHaveLength(1)

    expect(result).toMatchObject({
      groupTxId: 'G'.repeat(52),
      confirmedRound: 4242n,
      assetLegCount: 2,
    })
  })

  it('collapses to the single closing payment when there are no asset legs', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    await submitSourceSignedCloseSweep({
      sourceAddress: SOURCE,
      signer: stubSigner,
      targetAddress: TARGET,
      assetLegs: [],
    })
    expect(groupCalls).toHaveLength(1)
    expect(groupCalls[0].type).toBe('payment')
    // The fee payer must exist even at n = 0 — this is why the pooled fee sits
    // on the closing payment rather than on leg 0.
    expect(groupCalls[0].staticFee).toBe(MIN_FEE)
  })

  it('closes each asset position to its own destination', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    await submitSourceSignedCloseSweep({
      sourceAddress: SOURCE,
      signer: stubSigner,
      targetAddress: TARGET,
      assetLegs: [
        leg({ assetId: 42n, amount: 5_000_000n }),
        leg({ assetId: 43n, amount: 0n, destination: CREATOR, kind: 'opt-out' }),
      ],
    })
    const axfers = groupCalls.filter((c): c is AxferCall => c.type === 'axfer')
    expect(axfers[0]).toMatchObject({
      assetId: 42n,
      amount: 5_000_000n,
      receiver: TARGET,
      closeAssetTo: TARGET,
    })
    // Zero-balance opt-out goes to the creator, which is always opted in — so a
    // junk holding never forces the target to opt into an asset it won't hold.
    expect(axfers[1]).toMatchObject({
      assetId: 43n,
      amount: 0n,
      receiver: CREATOR,
      closeAssetTo: CREATOR,
    })
  })

  it('pools the whole group fee onto the closing payment', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    const result = await submitSourceSignedCloseSweep({
      sourceAddress: SOURCE,
      signer: stubSigner,
      targetAddress: TARGET,
      assetLegs: [leg({ assetId: 42n }), leg({ assetId: 43n }), leg({ assetId: 44n })],
    })
    const axfers = groupCalls.filter((c) => c.type === 'axfer')
    expect(axfers.map((c) => c.staticFee)).toEqual([0n, 0n, 0n])
    // 3 legs + 1 closing payment.
    expect(groupCalls[3].staticFee).toBe(MIN_FEE * 4n)
    expect(result.pooledFeeMicroalgos).toBe(MIN_FEE * 4n)
  })

  it('signs every leg with the source signer and requests no destination signer', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    await submitSourceSignedCloseSweep({
      sourceAddress: SOURCE,
      signer: stubSigner,
      targetAddress: TARGET,
      assetLegs: [leg({ assetId: 42n }), leg({ assetId: 43n, destination: CREATOR })],
    })
    const signers = groupCalls.map((c) => c.signer as Record<string, unknown>)
    // Reference identity: one adapter instance, reused — no mixed routing.
    expect(new Set(signers).size).toBe(1)
    expect(signers[0].__taggedSigner).toBe(stubSigner)
    expect(signers[0].__taggedAddress).toBe(SOURCE)
  })

  it('tags every leg with the sentinel note', async () => {
    const { DEV_CLOSEOUT_SENTINEL, submitSourceSignedCloseSweep } =
      await import('./dev-closeout-execute')
    await submitSourceSignedCloseSweep({
      sourceAddress: SOURCE,
      signer: stubSigner,
      targetAddress: TARGET,
      assetLegs: [leg()],
    })
    expect(groupCalls.every((c) => c.note?.startsWith(DEV_CLOSEOUT_SENTINEL))).toBe(true)
  })
})

describe('submitSourceSignedCloseSweep — guards', () => {
  it('refuses to sweep to the source itself', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    await expect(
      submitSourceSignedCloseSweep({
        sourceAddress: SOURCE,
        signer: stubSigner,
        targetAddress: SOURCE,
        assetLegs: [],
      }),
    ).rejects.toThrow('source and target must differ')
    expect(groupCalls).toEqual([])
  })

  it('throws past the group cap before composing anything', async () => {
    const { submitSourceSignedCloseSweep } = await import('./dev-closeout-execute')
    const legs = Array.from({ length: 16 }, (_, i) => leg({ assetId: BigInt(100 + i) }))
    await expect(
      submitSourceSignedCloseSweep({
        sourceAddress: SOURCE,
        signer: stubSigner,
        targetAddress: TARGET,
        assetLegs: legs,
      }),
    ).rejects.toThrow('exceeds the 15')
    expect(groupCalls).toEqual([])
    expect(groupSendCount).toBe(0)
  })
})
