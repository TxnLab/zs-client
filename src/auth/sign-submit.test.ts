/**
 * Covers ensureSessionFunded's decision tree. The funder vs self-funding
 * path is selected by PRESENCE of VITE_FUNDER_MNEMONIC (`hasFunder()`):
 *
 *   Funder configured (TestNet dev):
 *     1. Brand-new account (algo balance < seed threshold, not opted in)
 *        → 3-tx atomic group: ALGO seed + opt-in + fund
 *     2. Cold-start, has ALGO but not opted in (recoverable existing
 *        account) → 2-tx atomic group: opt-in + fund
 *   No funder (MainNet / static build):
 *     3. ALGO below the bare-minimum self-opt-in floor → 'needs-funding'
 *        (no group; the deposit watcher re-invokes once ALGO lands)
 *     4. ALGO at/above the floor → 'self-opted-in' (single user-signed
 *        opt-in; no seed, no grant)
 *   Either gate:
 *     5. Opted into USDC → noop unconditionally (already seeded; no
 *        balance check, no top-up)
 *     6. An on-chain read/submit error → 'failed' (non-throwing)
 *
 * Strategy: stub `getAlgorandClient` to return an algorand-client-shaped
 * fake whose `newGroup()` records every `addPayment` / `addAssetOptIn` /
 * `addAssetTransfer` invocation, and stub `getAlgodClient` so the
 * pre-group `accountInformation` read returns canned state. Tests
 * assert on the captured group composition.
 */
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const USDC_ASSET_ID = 749134291n
// A key no one holds: a fixed seed, so no account on any network is behind it.
const FUNDER_MNEMONIC = algosdk.mnemonicFromSeed(new Uint8Array(32).fill(7))
const PAYER_ADDR = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

interface PaymentCall {
  kind: 'payment'
  sender: string
  receiver: string
  amountMicroAlgos: bigint
  signerPresent: boolean
}
interface OptInCall {
  kind: 'optin'
  sender: string
  assetId: bigint
  signerPresent: boolean
}
interface AxferCall {
  kind: 'axfer'
  sender: string
  receiver: string
  assetId: bigint
  amount: bigint
  signerPresent: boolean
}
type ComposerCall = PaymentCall | OptInCall | AxferCall

let groups: ComposerCall[][] = []
let currentGroup: ComposerCall[] | null = null

let mockAccountInfo: {
  amount: number
  // Read by the MBR-deposit affordability pre-check (spendable = amount −
  // minBalance). Optional/defaulted so the funding-group tests that don't touch
  // the deposit path can keep passing `{ amount }`.
  minBalance?: number
  assets?: Array<{ assetId: bigint; amount: bigint; isFrozen: boolean }>
} = { amount: 0 }

// Minimal AlgoAmount-shaped object matcher: the real class exposes a
// `.microAlgos` getter; the composer stub only reads that field.
interface AlgoAmountLike {
  microAlgos: bigint
}

function createGroupStub() {
  const g = {
    addPayment(params: {
      sender: string
      receiver: string
      amount: AlgoAmountLike
      signer?: unknown
    }) {
      currentGroup!.push({
        kind: 'payment',
        sender: params.sender,
        receiver: params.receiver,
        amountMicroAlgos: BigInt(params.amount.microAlgos),
        signerPresent: params.signer !== undefined,
      })
      return g
    },
    addAssetOptIn(params: { sender: string; assetId: bigint; signer?: unknown }) {
      currentGroup!.push({
        kind: 'optin',
        sender: params.sender,
        assetId: params.assetId,
        signerPresent: params.signer !== undefined,
      })
      return g
    },
    addAssetTransfer(params: {
      sender: string
      receiver: string
      assetId: bigint
      amount: bigint
      signer?: unknown
    }) {
      currentGroup!.push({
        kind: 'axfer',
        sender: params.sender,
        receiver: params.receiver,
        assetId: params.assetId,
        amount: params.amount,
        signerPresent: params.signer !== undefined,
      })
      return g
    },
    async send() {
      onSend?.()
      if (sendGate) await sendGate
      if (sendError) {
        // One-shot: consumed on throw, so a follow-up submission in the same
        // test (a queued caller re-running after the leader failed) succeeds.
        const err = sendError
        sendError = null
        throw err
      }
      const ids = currentGroup!.map((_, i) => `STUB_TX_${groups.length}_${i}`)
      const confirmations = currentGroup!.map(() => ({
        confirmedRound: 1001n,
      }))
      return { txIds: ids, confirmations }
    },
  }
  return g
}

// Gates + fault injection for the concurrency suites below. Both stubs resolve
// synchronously by default, so without a way to hold a call open mid-flight
// there is no window in which two callers can be observed racing — which is
// precisely the bug under test. `onSend` fires as a group is submitted, so a
// test can simulate the leader's opt-in landing on chain.
let accountInfoGate: Promise<void> | null = null
let sendGate: Promise<void> | null = null
let sendError: Error | null = null
let onSend: (() => void) | null = null

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

/** Yield a macrotask so every pending microtask chain runs to its next real
 * block. All the stubs here are async-but-immediate, so one turn is enough to
 * drive a caller from entry to whichever gate it parks on. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0))

vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => ({
    accountInformation: (_addr: string) => ({
      do: async () => {
        if (accountInfoGate) await accountInfoGate
        return mockAccountInfo
      },
    }),
  }),
  getAlgorandClient: () => ({
    newGroup: () => {
      currentGroup = []
      groups.push(currentGroup)
      return createGroupStub()
    },
    // Consumed by the MBR-deposit affordability pre-check (assertMbrDepositAffordable).
    getSuggestedParams: async () => ({ minFee: 1_000 }),
  }),
}))

// USDC asset id now comes from the escrow contract's global state via
// `resolveUsdcAssetId` (src/algorand/escrow.ts), not an env var. Stub it so
// these composition tests stay hermetic — no escrow client / algod globals
// read. The id is read inside the async closure, so referencing the
// top-level const here is safe (matches the algod mock's `do:` pattern).
//
// The prepaid-pool surface ensureMbrDeposit consumes (resolveTicketMbr /
// resolvePayerDeposit / isEscrowOptedIn / composeDepositMbr) is also stubbed
// here, driven by the mutable mock* vars below. Defaults make the pool look
// already-funded (algoBalance >= target) so ensureMbrDeposit no-ops for the
// existing ensureSessionFunded group-composition tests, leaving their captured
// groups untouched.
const MOCK_TICKET_MBR = 100_000n
// One-time free-quota box MBR. Defaults to 0n so the existing sizing
// expectations below stay exact (and so they keep covering the
// app-predates-the-quota case); the dedicated test flips it.
let mockFreeQuotaMbr = 0n
// Whether the account already holds a free-quota box — once it does the term is
// already spent and must drop out of the sizing target entirely.
let mockHasQuotaBox = false
let mockPayerAlgoBalance = 10_000_000n // >> target (slots × MBR): pool is funded → no-op
let mockPayerOpenTickets = 0n
let mockIsEscrowOptedIn = true
const composeDepositMbrCalls: Array<{ amount: bigint; optIn: boolean }> = []
const composeDepositMbrMock = vi.fn(async (_addr: string, amount: bigint, optIn: boolean) => {
  composeDepositMbrCalls.push({ amount, optIn })
  return 'P'.repeat(52)
})

vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: vi.fn(async () => USDC_ASSET_ID),
  resolveTicketMbr: vi.fn(async () => MOCK_TICKET_MBR),
  resolveFreeQuotaMbrDue: vi.fn(async () => (mockHasQuotaBox ? 0n : mockFreeQuotaMbr)),
  resolvePayerDeposit: vi.fn(async () => ({
    algoBalance: mockPayerAlgoBalance,
    openTickets: mockPayerOpenTickets,
  })),
  isEscrowOptedIn: vi.fn(async () => mockIsEscrowOptedIn),
  composeDepositMbr: composeDepositMbrMock,
}))

// makeAccountTransactionSigner is called by ensureMbrDeposit to adapt the
// session signer; stub it to a no-op TransactionSigner so we don't drag in the
// real ARC-52 signing path.
vi.mock('../algorand/signer', () => ({
  makeAccountTransactionSigner: vi.fn(() => async () => []),
}))

// ensureSessionFunded now runs a retired-deposit clawback before the MBR
// deposit. Stub the sweep to a controlled spy so the group-composition tests
// stay hermetic; the reclaim logic itself is covered in escrow-clawback.test.ts.
// The mutable `reclaimShouldThrow` drives the once-per-session-latch tests.
let reclaimShouldThrow: Error | null = null
const reclaimMock = vi.fn(async () => {
  if (reclaimShouldThrow) throw reclaimShouldThrow
  return 0n
})
vi.mock('../algorand/escrow-clawback', () => ({
  reclaimRetiredEscrowDeposits: reclaimMock,
}))

const makeStubSigner = () => {
  const calls: Uint8Array[] = []
  return {
    calls,
    sign: vi.fn(async (msg: Uint8Array) => {
      calls.push(msg)
      return new Uint8Array(64).fill(0x42)
    }),
  }
}

beforeEach(() => {
  vi.stubEnv('VITE_FUNDER_MNEMONIC', FUNDER_MNEMONIC)
  mockAccountInfo = { amount: 0 }
  groups = []
  currentGroup = null
  mockPayerAlgoBalance = 10_000_000n
  mockPayerOpenTickets = 0n
  mockIsEscrowOptedIn = true
  composeDepositMbrCalls.length = 0
  composeDepositMbrMock.mockClear()
  reclaimShouldThrow = null
  reclaimMock.mockClear()
  accountInfoGate = null
  sendGate = null
  sendError = null
  onSend = null
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('ensureSessionFunded — registration leg (atomic group)', () => {
  it('brand-new account (no ALGO, not opted in): 3-tx group with ALGO seed + opt-in + fund', async () => {
    mockAccountInfo = { amount: 0, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('algo-seeded-and-funded')
    expect(groups).toHaveLength(1)
    const group = groups[0]
    expect(group).toHaveLength(3)

    // [0] funder→user 3 ALGO seed (covers USDC + escrow-pool MBR/deposit).
    expect(group[0].kind).toBe('payment')
    const seed = group[0] as PaymentCall
    expect(seed.receiver).toBe(PAYER_ADDR)
    expect(seed.amountMicroAlgos).toBe(3_000_000n)
    expect(seed.signerPresent).toBe(true)
    expect(seed.sender).not.toBe(PAYER_ADDR) // funder

    // [1] user self opt-in to USDC.
    expect(group[1].kind).toBe('optin')
    const optIn = group[1] as OptInCall
    expect(optIn.sender).toBe(PAYER_ADDR)
    expect(optIn.assetId).toBe(USDC_ASSET_ID)
    expect(optIn.signerPresent).toBe(true)

    // [2] funder→user 1,000 USDC fund.
    expect(group[2].kind).toBe('axfer')
    const fund = group[2] as AxferCall
    expect(fund.receiver).toBe(PAYER_ADDR)
    expect(fund.assetId).toBe(USDC_ASSET_ID)
    expect(fund.amount).toBe(1_000_000_000n)
    expect(fund.signerPresent).toBe(true)
    expect(fund.sender).toBe(seed.sender) // same funder
  })

  it('cold-start, ALGO present but not opted in: 2-tx group (no seed)', async () => {
    // 5 ALGO — well above the seed threshold (full-setup requirement), so no seed leg.
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('opted-in-and-funded')
    expect(groups).toHaveLength(1)
    const group = groups[0]
    expect(group).toHaveLength(2)
    expect(group[0].kind).toBe('optin')
    expect(group[1].kind).toBe('axfer')
    const fund = group[1] as AxferCall
    expect(fund.amount).toBe(1_000_000_000n)
  })

  it('critically underfunded ALGO + not opted in: includes seed leg (recovery path)', async () => {
    // 199_000 µ — exactly the failed-cold-start state: balance dropped
    // below threshold after the prior opt-in fee. The seed leg restores
    // headroom in the same atomic group as the next opt-in attempt.
    mockAccountInfo = { amount: 199_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('algo-seeded-and-funded')
    expect(groups[0]).toHaveLength(3)
    expect(groups[0][0].kind).toBe('payment')
  })
})

describe('ensureSessionFunded — already-seeded noop', () => {
  it('opted in, high balance: noop (no group built)', async () => {
    mockAccountInfo = {
      amount: 5_000_000,
      assets: [{ assetId: USDC_ASSET_ID, amount: 8_000_000_000n, isFrozen: false }],
    }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('noop')
    expect(groups).toHaveLength(0)
    expect(signer.sign).not.toHaveBeenCalled()
  })

  it('opted in, low balance: still noop — opt-in means seeded, no top-up', async () => {
    // A spent-down account is opted in, so it was already seeded once.
    // The auto top-up was removed: opt-in presence alone short-circuits
    // to noop regardless of how low the USDC balance has dipped.
    mockAccountInfo = {
      amount: 5_000_000,
      assets: [{ assetId: USDC_ASSET_ID, amount: 1n, isFrozen: false }],
    }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('noop')
    expect(groups).toHaveLength(0)
    expect(signer.sign).not.toHaveBeenCalled()
  })
})

describe('ensureSessionFunded — no funder configured (self-funding)', () => {
  // With VITE_FUNDER_MNEMONIC unset, `hasFunder()` is false and the account
  // self-funds its USDC opt-in from user-deposited ALGO — the MainNet /
  // static shape. (Before the funder-absence gate, an empty mnemonic threw
  // and surfaced as 'failed'; now it routes to self-funding.)
  it('ALGO below the deposit lane floor: needs-funding (non-fatal, no group)', async () => {
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    // 0.5 ALGO — below every floor.
    mockAccountInfo = { amount: 500_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('needs-funding')
    // No on-chain activity — the deposit watcher re-invokes once ALGO lands.
    expect(groups).toHaveLength(0)
    expect(signer.sign).not.toHaveBeenCalled()
  })

  it('DEFERS a partial deposit that would provision at the trial floor', async () => {
    // The lane split, and the whole point of it. 3 ALGO clears the bare-minimum
    // viable floor, so this used to opt in, spend the ALGO down into MBR, swap
    // the remainder, and hand back ~$0.07 — below the fee reserve, unspendable.
    // The deposit lane now waits, leaving the deposit whole as ALGO until it can
    // complete the entire journey.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 3_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('needs-funding')
    // Load-bearing: NOTHING is spent. No opt-in, no MBR, and — because the
    // autoswap watcher's swap phase is gated behind this opt-in settling — no
    // conversion either. The user's 3 ALGO is exactly where they left it.
    expect(groups).toHaveLength(0)
    expect(signer.sign).not.toHaveBeenCalled()
  })

  it('provisions that same balance on the TRIAL lane, where the grant is the floor', async () => {
    // The sponsor grant IS ~0.736, so the trial lane has to keep provisioning at
    // the bare minimum or the free trial stops working entirely. Same balance,
    // same account, different lane, opposite outcome.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 800_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR, { lane: 'trial' })

    expect(got.state).toBe('self-opted-in')
    expect(groups).toHaveLength(1)
  })

  it('infers the trial lane from an in-flight trial when no lane is passed', async () => {
    // The default matters for callers that don't know the lane — chiefly the
    // autoswap watcher's opt-in poller, which is the retry path when the trial's
    // own provisioning call fails. Without this it would retry a sponsor-granted
    // account against the deposit floor and never provision it.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 800_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')
    const { setTrialStatus } = await import('../onboarding/trial-signal.ts')

    setTrialStatus({ kind: 'provisioning' })
    try {
      expect((await ensureSessionFunded(signer, PAYER_ADDR)).state).toBe('self-opted-in')
    } finally {
      setTrialStatus({ kind: 'idle' })
    }
  })

  it('falls back to the deposit lane when no trial is running', async () => {
    // Same balance, idle trial store — the default must not leak the trial floor
    // to a self-depositor, which would reopen the provisioned-but-broke state.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 800_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    expect((await ensureSessionFunded(signer, PAYER_ADDR)).state).toBe('needs-funding')
    expect(groups).toHaveLength(0)
  })

  it('ALGO at/above the deposit lane floor: self-opted-in via a single user-signed opt-in', async () => {
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    // 5 ALGO — clears the deposit lane's minimum.
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('self-opted-in')
    expect(groups).toHaveLength(1)
    const group = groups[0]
    // Single tx: the user's own USDC opt-in. No funder seed, no grant.
    expect(group).toHaveLength(1)
    expect(group[0].kind).toBe('optin')
    const optIn = group[0] as OptInCall
    expect(optIn.sender).toBe(PAYER_ADDR)
    expect(optIn.assetId).toBe(USDC_ASSET_ID)
    expect(optIn.signerPresent).toBe(true)
  })

  it('already opted in: still noop, regardless of the funder gate', async () => {
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = {
      amount: 3_000_000,
      assets: [{ assetId: USDC_ASSET_ID, amount: 0n, isFrozen: false }],
    }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    // Opt-in presence short-circuits before the funder/self-funding branch.
    expect(got.state).toBe('noop')
    expect(groups).toHaveLength(0)
  })
})

describe('ensureSessionFunded — per-address serialization', () => {
  // Distinct address per case: the chain map and the reclaim latch are both
  // module-level and survive `it` blocks, so fresh keys keep these deterministic
  // regardless of test order.
  const OPTED_IN = [{ assetId: USDC_ASSET_ID, amount: 0n, isFrozen: false }]

  it('serializes two concurrent callers: exactly one opt-in group is composed', async () => {
    // The regression test. `ensureSessionFunded` is a read-then-write with a
    // multi-second await between the halves, and five callers can enter it with
    // no guard between them (the trial, the autoswap opt-in poller, cold and
    // warm start, and a cancelled-but-still-running autoswap effect). Two
    // overlapping callers both read "not opted in" and both submit — and since
    // the opt-in is fully deterministic and algokit caches suggested params for
    // 3s, the two submissions are BYTE-IDENTICAL, so algod 400s the loser with
    // `TransactionPool.Remember: transaction already in ledger`.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const gate = deferred()
    sendGate = gate.promise

    const leader = ensureSessionFunded(signer, 'ADDR_SERIALIZE_CONCURRENT')
    await flush() // leader composes its group and parks in send()
    const follower = ensureSessionFunded(signer, 'ADDR_SERIALIZE_CONCURRENT')
    await flush() // unguarded, the follower would compose a second group here

    // The leader's opt-in lands while the follower is still queued.
    mockAccountInfo.assets = OPTED_IN
    gate.resolve()

    const [a, b] = await Promise.all([leader, follower])
    expect(a.state).toBe('self-opted-in')
    // Truthful for its OWN lane — the follower re-read and found the account
    // opted in, rather than inheriting the leader's verdict.
    expect(b.state).toBe('noop')
    expect(groups).toHaveLength(1)
  })

  it('does not let a follower inherit the leader’s lane', async () => {
    // Guards the choice of SERIALIZE over COALESCE. Coalescing (the
    // `ensureMbrDeposit` shape) would hand this trial-lane follower the deposit
    // lane's 'needs-funding' verdict — and `useSponsorTrial` ignores the return
    // value and completes onboarding regardless, stranding a sponsor-granted
    // account that every later `currentLane()` reads as 'deposit' and measures
    // against the 5 ALGO floor. Permanently stuck, marked onboarded.
    //
    // Note this passes both before and after the guard lands: it fails only
    // against a coalescing implementation.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    // Clears MIN_VIABLE (trial floor), below DEPOSIT_LANE_MIN.
    mockAccountInfo = { amount: 800_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const gate = deferred()
    accountInfoGate = gate.promise

    const depositCaller = ensureSessionFunded(signer, 'ADDR_SERIALIZE_LANES', { lane: 'deposit' })
    await flush()
    const trialCaller = ensureSessionFunded(signer, 'ADDR_SERIALIZE_LANES', { lane: 'trial' })
    await flush()
    gate.resolve()

    expect((await depositCaller).state).toBe('needs-funding')
    expect((await trialCaller).state).toBe('self-opted-in')
    expect(groups).toHaveLength(1)
  })

  it('captures the lane at CALL time, not at run time', async () => {
    // Load-bearing for the refactor: `lane = currentLane()` must keep resolving
    // in the caller's turn, not inside the queued body. Resolving it later would
    // hand a trial that has since flipped to 'ready' the deposit lane's floor.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 800_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')
    const { setTrialStatus } = await import('../onboarding/trial-signal.ts')

    const gate = deferred()
    accountInfoGate = gate.promise

    setTrialStatus({ kind: 'provisioning' })
    const pending = ensureSessionFunded(signer, 'ADDR_SERIALIZE_LANE_CAPTURE')
    setTrialStatus({ kind: 'idle' }) // trial moves on before the body runs
    gate.resolve()

    try {
      expect((await pending).state).toBe('self-opted-in')
    } finally {
      setTrialStatus({ kind: 'idle' })
    }
  })

  it('a leader that fails does not poison the chain', async () => {
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const gate = deferred()
    sendGate = gate.promise
    sendError = new Error('algod down')

    const leader = ensureSessionFunded(signer, 'ADDR_SERIALIZE_FAILURE')
    await flush()
    const follower = ensureSessionFunded(signer, 'ADDR_SERIALIZE_FAILURE')
    await flush()
    gate.resolve()

    expect((await leader).state).toBe('failed')
    // The account is still not opted in, so the follower genuinely composes its
    // own group — proving a queued caller RE-RUNS rather than inheriting, and
    // that the chain link swallows the leader's rejection instead of cascading.
    expect((await follower).state).toBe('self-opted-in')
    expect(groups).toHaveLength(2)
  })

  it('clears the chain slot so a later call re-reads on-chain state', async () => {
    // A retained tail would leave every subsequent caller parked behind a
    // settled promise forever; this times out rather than fails if that regresses.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    expect((await ensureSessionFunded(signer, 'ADDR_SERIALIZE_SLOT')).state).toBe('self-opted-in')
    // Stub state is unchanged (still not opted in), so a fresh read must
    // compose a second group.
    expect((await ensureSessionFunded(signer, 'ADDR_SERIALIZE_SLOT')).state).toBe('self-opted-in')
    expect(groups).toHaveLength(2)
  })
})

describe('ensureSessionFunded — benign duplicate submission', () => {
  const ALREADY_IN_LEDGER =
    'Network request error. Received status 400 (): TransactionPool.Remember: ' +
    'transaction already in ledger: 67CUR6HCKJXF6GHMLE2F4UDNQ3KC72S3Y7AT3WANZWMN5CP3XEWQ'
  const OPTED_IN = [{ assetId: USDC_ASSET_ID, amount: 0n, isFrozen: false }]

  it('treats "already in ledger" as success once the chain corroborates it', async () => {
    // The per-address chain is per-JS-CONTEXT, so it cannot see a second browser
    // tab on the same passkey account, nor a caller whose read hit a
    // load-balanced algod node still a round behind the one that confirmed.
    // Either way the named transaction is our own byte-identical opt-in, and it
    // is in the ledger — indistinguishable from success.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    sendError = new Error(ALREADY_IN_LEDGER)
    onSend = () => {
      mockAccountInfo.assets = OPTED_IN
    }

    const got = await ensureSessionFunded(signer, 'ADDR_DUPLICATE_BENIGN')

    expect(got.state).toBe('self-opted-in')
    expect(groups).toHaveLength(1)
  })

  it('still reports failed when "already in ledger" is NOT corroborated', async () => {
    // Anti-masking: the error STRING never decides the outcome, it only buys a
    // confirming re-read. An uncorroborated claim still fails loudly.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    sendError = new Error(ALREADY_IN_LEDGER)

    const got = await ensureSessionFunded(signer, 'ADDR_DUPLICATE_UNCONFIRMED')

    expect(got.state).toBe('failed')
    expect(got.error).toMatch(/already in ledger/)
  })

  it('does not classify an unrelated 400 as benign', async () => {
    // The account IS opted in by the time the re-read would run — deliberately,
    // so this proves the CLASSIFIER gates the rescue rather than the re-read.
    // Masking a real 400 here would leave an account unprovisioned while every
    // caller reported success.
    vi.stubEnv('VITE_FUNDER_MNEMONIC', '')
    mockAccountInfo = { amount: 5_000_000, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    sendError = new Error(
      'Network request error. Received status 400 (): overspend (account ADDR, tried to spend 5000000)',
    )
    onSend = () => {
      mockAccountInfo.assets = OPTED_IN
    }

    const got = await ensureSessionFunded(signer, 'ADDR_DUPLICATE_UNRELATED')

    expect(got.state).toBe('failed')
    expect(got.error).toMatch(/overspend/)
  })
})

describe('ensureSessionFunded — failure surfacing', () => {
  it('returns failed (non-throwing) when an on-chain read throws', async () => {
    const { resolveUsdcAssetId } = await import('../algorand/escrow')
    vi.mocked(resolveUsdcAssetId).mockRejectedValueOnce(new Error('algod down'))
    mockAccountInfo = { amount: 0, assets: [] }
    const signer = makeStubSigner()
    const { ensureSessionFunded } = await import('./sign-submit.ts')

    const got = await ensureSessionFunded(signer, PAYER_ADDR)

    expect(got.state).toBe('failed')
    expect(got.error).toMatch(/algod down/)
    // Failed before any composer activity — atomicity preserved: nothing
    // half-applied.
    expect(groups).toHaveLength(0)
  })
})

describe('ensureMbrDeposit — prepaid ticket-MBR pool', () => {
  beforeEach(() => {
    // The affordability pre-check reads the payer's own account (amount −
    // minBalance). Default to a comfortably-funded wallet so the deposit tests
    // exercise composition; the unaffordable case overrides it below.
    mockAccountInfo = { amount: 5_000_000, minBalance: 271_000 }
  })

  it('no-ops when the pool already covers the working set (algoBalance >= target)', async () => {
    // Default mockPayerAlgoBalance (10 ALGO) >> target (slots × MBR), so the
    // pool already covers it: ensureMbrDeposit returns false, deposits nothing.
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    const deposited = await ensureMbrDeposit(signer, PAYER_ADDR)
    expect(deposited).toBe(false)
    expect(composeDepositMbrMock).not.toHaveBeenCalled()
  })

  it('deposits the shortfall, opting in (optIn=true) when not yet opted in', async () => {
    mockPayerAlgoBalance = 0n // empty pool
    mockIsEscrowOptedIn = false // first deposit → opt-in
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    const deposited = await ensureMbrDeposit(signer, PAYER_ADDR)
    expect(deposited).toBe(true)
    expect(composeDepositMbrMock).toHaveBeenCalledTimes(1)
    // target = MOCK_TICKET_MBR (100_000) × MBR_DEPOSIT_SLOTS (default 10) =
    // 1_000_000; shortfall = target − algoBalance(0) = 1_000_000.
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 1_000_000n, optIn: true })
  })

  it('tops up (optIn=false) when already opted in but under target', async () => {
    mockPayerAlgoBalance = 400_000n // partially funded, < 1_000_000 target
    mockIsEscrowOptedIn = true
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    const deposited = await ensureMbrDeposit(signer, PAYER_ADDR)
    expect(deposited).toBe(true)
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 600_000n, optIn: false })
  })

  // The account's first free (max_price 0) ticket makes open() create its
  // free-quota box and permanently debit this from the pool, so it has to be in
  // the deposit target — otherwise `zs fund`-equivalent sizing reports the pool
  // fully backed and the first free message fails on the contract's pool guard.
  it('adds the one-time free-quota box MBR to the deposit target', async () => {
    mockFreeQuotaMbr = 22_500n
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = false
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(true)
    // 10 slots × 100_000 + 22_500 one-time box MBR.
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 1_022_500n, optIn: true })
    mockFreeQuotaMbr = 0n
  })

  // The quota-box MBR (22_500) is SMALLER than one ticket slot (100_000), so
  // the slot-granular sizing can't express it. An account whose pool predates
  // the quota holds exactly N whole slots and owes only the sub-slot box term —
  // and can plausibly afford that while being unable to afford another whole
  // slot. It must still get funded, or its first free message reverts forever
  // with `insufficient MBR deposit for free-quota box` and the client never
  // even tries.
  it('tops up the sub-slot free-quota MBR for a pool that predates the quota', async () => {
    mockFreeQuotaMbr = 22_500n
    mockPayerAlgoBalance = 3n * MOCK_TICKET_MBR // exactly 3 slots, no spare
    mockIsEscrowOptedIn = true
    // Spendable covers the 22_500 box term but nowhere near another 100_000 slot.
    mockAccountInfo = { amount: 300_000, minBalance: 240_000 } // 60_000 − 2_000 fee = 58_000
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(true)
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 22_500n, optIn: false })
    mockFreeQuotaMbr = 0n
  })

  // ...and it must not thrash: once the box term is covered, the next pass is a
  // no-op rather than re-depositing it every time.
  it('does not re-deposit the free-quota MBR once the pool already holds it', async () => {
    mockFreeQuotaMbr = 22_500n
    mockPayerAlgoBalance = 3n * MOCK_TICKET_MBR + 22_500n
    mockIsEscrowOptedIn = true
    mockAccountInfo = { amount: 300_000, minBalance: 240_000 }
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(false)
    expect(composeDepositMbrMock).not.toHaveBeenCalled()
    mockFreeQuotaMbr = 0n
  })

  // Exactness: once the account has a quota box the term can never be charged
  // again, so it must leave the target — otherwise the pool would carry a
  // permanent idle copy of it.
  it('drops the free-quota term once the account already has a box', async () => {
    mockFreeQuotaMbr = 22_500n
    mockHasQuotaBox = true
    mockPayerAlgoBalance = 10n * MOCK_TICKET_MBR // exactly the working set
    mockIsEscrowOptedIn = true
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(false)
    expect(composeDepositMbrMock).not.toHaveBeenCalled()
    mockFreeQuotaMbr = 0n
    mockHasQuotaBox = false
  })

  // The quota term is added on TOP of the slot target, but the slot count is
  // sized against the full spendable balance — so at the affordability boundary
  // the two together can exceed what the wallet holds. Composing that deposit
  // overspends and algod rejects the group with exactly the opaque error the
  // MbrDepositUnaffordableError path exists to pre-empt. The term is dropped
  // instead: slots are load-bearing (a pool with slots and no quota box still
  // serves paid models; the reverse serves nothing).
  it('never composes a deposit larger than the wallet can spend', async () => {
    mockFreeQuotaMbr = 22_500n
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = true
    // Spendable = 302_000 − 200_000 − 2_000 fee = exactly one 100_000 slot,
    // with nothing left for the 22_500 box term.
    mockAccountInfo = { amount: 302_000, minBalance: 200_000 }
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(true)
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 100_000n, optIn: false })
    expect(composeDepositMbrCalls[0].amount).toBeLessThanOrEqual(100_000n)
    mockFreeQuotaMbr = 0n
  })

  // ...and the omission is self-healing: the deposit above leaves the pool
  // holding a whole slot, so the next pass takes the sub-slot quota-only branch
  // and picks the term up. Without this the drop would be permanent.
  it('picks up the dropped quota term on the next pass', async () => {
    mockFreeQuotaMbr = 22_500n
    mockPayerAlgoBalance = MOCK_TICKET_MBR // the slot funded by the pass above
    mockIsEscrowOptedIn = true
    // Now affords the box term but still not another whole slot.
    mockAccountInfo = { amount: 260_000, minBalance: 200_000 } // 58_000 spendable
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(true)
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 22_500n, optIn: false })
    mockFreeQuotaMbr = 0n
  })

  it('single-flights concurrent calls: two simultaneous calls deposit once', async () => {
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = false
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    // Fire both before awaiting — they must share the one in-flight promise so
    // they can't each read algoBalance<target and both submit a shortfall.
    const [a, b] = await Promise.all([
      ensureMbrDeposit(signer, PAYER_ADDR),
      ensureMbrDeposit(signer, PAYER_ADDR),
    ])
    expect(a).toBe(true)
    expect(b).toBe(true)
    expect(composeDepositMbrMock).toHaveBeenCalledTimes(1)
  })

  it('throws MbrDepositUnaffordableError (no deposit) when spendable ALGO is short', async () => {
    // Pool below target so a deposit is wanted, but the wallet's spendable ALGO
    // (amount − minBalance) can't cover shortfall + fee + opt-in MBR. The
    // deposit must NOT be composed — surface the actionable ALGO shortfall
    // instead of an opaque overspend.
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = false // first deposit → opt-in MBR added to the need
    mockAccountInfo = { amount: 300_000, minBalance: 271_000 } // ~29k spendable
    const signer = makeStubSigner()
    const { ensureMbrDeposit, isMbrDepositUnaffordable, MbrDepositUnaffordableError } =
      await import('./sign-submit.ts')
    let thrown: unknown
    try {
      await ensureMbrDeposit(signer, PAYER_ADDR)
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(MbrDepositUnaffordableError)
    expect(isMbrDepositUnaffordable(thrown)).toBe(true)
    expect(String((thrown as Error).message)).toMatch(/add ALGO/)
    expect(composeDepositMbrMock).not.toHaveBeenCalled()
  })

  // The group fee is part of what a slot costs: a wallet one µALGO short of
  // slot + fee must not compose a deposit algod would refuse as an overspend.
  it('counts the deposit group fee against what the wallet can spend', async () => {
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = true
    mockAccountInfo = { amount: 200_000 + Number(MOCK_TICKET_MBR) + 2_000 - 1, minBalance: 200_000 }
    const signer = makeStubSigner()
    const { ensureMbrDeposit, isMbrDepositUnaffordable } = await import('./sign-submit.ts')
    const err = await ensureMbrDeposit(signer, PAYER_ADDR).catch((e: unknown) => e)
    expect(isMbrDepositUnaffordable(err)).toBe(true)
    expect(composeDepositMbrMock).not.toHaveBeenCalled()
  })

  it('sizes the working set from VITE_ZS_MBR_DEPOSIT_SLOTS', async () => {
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = true
    vi.stubEnv('VITE_ZS_MBR_DEPOSIT_SLOTS', '3')
    vi.resetModules()
    try {
      const signer = makeStubSigner()
      const { ensureMbrDeposit } = await import('./sign-submit.ts')
      expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(true)
      expect(composeDepositMbrCalls[0]).toEqual({ amount: 3n * MOCK_TICKET_MBR, optIn: false })
    } finally {
      // Later tests import the module cached with the default working set.
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  // A pool backing one slot can still serve, so a wallet that can't add a
  // second reads as "nothing deposited", not as unaffordable: the open path
  // then reports mbr_pool_exhausted rather than asking for ALGO.
  it('reports no deposit, without throwing, when the pool backs exactly one slot', async () => {
    mockPayerAlgoBalance = MOCK_TICKET_MBR
    mockIsEscrowOptedIn = true
    mockAccountInfo = { amount: 250_000, minBalance: 200_000 } // 50_000 spendable
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    expect(await ensureMbrDeposit(signer, PAYER_ADDR)).toBe(false)
    expect(composeDepositMbrMock).not.toHaveBeenCalled()
  })

  it('proceeds with the deposit when spendable ALGO exactly covers the need', async () => {
    // Boundary: spendable == need (shortfall 1_000_000 + fee 2_000 + opt-in MBR
    // 271_000 = 1_273_000). Must NOT trip the affordability guard.
    mockPayerAlgoBalance = 0n
    mockIsEscrowOptedIn = false
    mockAccountInfo = { amount: 1_273_000 + 271_000, minBalance: 271_000 }
    const signer = makeStubSigner()
    const { ensureMbrDeposit } = await import('./sign-submit.ts')
    const deposited = await ensureMbrDeposit(signer, PAYER_ADDR)
    expect(deposited).toBe(true)
    expect(composeDepositMbrCalls[0]).toEqual({ amount: 1_000_000n, optIn: true })
  })
})

describe('ensureRetiredDepositsReclaimed — once-per-session latch', () => {
  // Distinct address per case: the latch is process-lifetime by design, so the
  // module-level reconciled set persists across `it` blocks (and other suites'
  // ensureSessionFunded calls latch PAYER_ADDR). Fresh keys keep counts
  // deterministic regardless of test order.
  it('runs the sweep once and latches the address (second call is a no-op)', async () => {
    const signer = makeStubSigner()
    const { ensureRetiredDepositsReclaimed } = await import('./sign-submit.ts')
    await ensureRetiredDepositsReclaimed(signer, 'ADDR_LATCH_ONCE')
    await ensureRetiredDepositsReclaimed(signer, 'ADDR_LATCH_ONCE')
    expect(reclaimMock).toHaveBeenCalledTimes(1)
  })

  it('coalesces concurrent callers onto one in-flight sweep', async () => {
    const signer = makeStubSigner()
    let release: (() => void) | null = null
    reclaimMock.mockImplementationOnce(
      () => new Promise<bigint>((res) => (release = () => res(0n))),
    )
    const { ensureRetiredDepositsReclaimed } = await import('./sign-submit.ts')
    const a = ensureRetiredDepositsReclaimed(signer, 'ADDR_LATCH_CONCURRENT')
    const b = ensureRetiredDepositsReclaimed(signer, 'ADDR_LATCH_CONCURRENT')
    // Both dispatched before the sweep resolves → they share one invocation.
    expect(reclaimMock).toHaveBeenCalledTimes(1)
    release!()
    await Promise.all([a, b])
  })

  it('does not latch on failure — a later call retries the sweep', async () => {
    const signer = makeStubSigner()
    reclaimShouldThrow = new Error('accountInformation down')
    const { ensureRetiredDepositsReclaimed } = await import('./sign-submit.ts')
    await expect(ensureRetiredDepositsReclaimed(signer, 'ADDR_LATCH_RETRY')).rejects.toThrow(
      /accountInformation down/,
    )
    reclaimShouldThrow = null
    await ensureRetiredDepositsReclaimed(signer, 'ADDR_LATCH_RETRY')
    expect(reclaimMock).toHaveBeenCalledTimes(2)
  })
})
