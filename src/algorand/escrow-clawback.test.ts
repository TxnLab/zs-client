import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PAYER_ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const CURRENT_APP_ID = 3628061142n
const RETIRED_APP_ID = 3616259864n
const OTHER_RETIRED_APP_ID = 3600000000n
const TICKET_MBR = 100_000n

// ZeroSignalEscrow local schema fingerprint. A non-escrow app the account
// happens to be opted into carries some other schema.
const ESCROW_SCHEMA = { numUint: 6, numByteSlice: 0 }
const NON_ESCROW_SCHEMA = { numUint: 2, numByteSlice: 1 }

interface LocalState {
  id: bigint
  schema: { numUint: number; numByteSlice: number }
}

let mockAppsLocalState: LocalState[] = []

// payerDeposit responses keyed by app id. A value is a deposit tuple; an Error
// simulates the readonly probe failing (a look-alike app lacking the selector).
let depositByApp: Map<bigint, { algoBalance: bigint; openTickets: bigint } | Error> = new Map()

// Per-app overrides to force a reclaim tx to revert (loop-resilience test).
let closeThrowsForApp: Map<bigint, Error> = new Map()

interface CloseCall {
  address: string
  appId: bigint
}
interface WithdrawCall {
  address: string
  amount: bigint
  appId: bigint
}
let closeCalls: CloseCall[] = []
let withdrawCalls: WithdrawCall[] = []

vi.mock('./algod', () => ({
  getAlgodClient: () => ({
    accountInformation: (_addr: string) => ({
      do: async () => ({ appsLocalState: mockAppsLocalState }),
    }),
  }),
}))

vi.mock('./escrow-app-id', () => ({
  resolveEscrowAppId: () => CURRENT_APP_ID,
}))

vi.mock('./escrow', () => ({
  resolvePayerDeposit: vi.fn(async (_payer: string, appId: bigint) => {
    const entry = depositByApp.get(appId)
    if (entry === undefined) throw new Error(`no fixture for app ${appId}`)
    if (entry instanceof Error) throw entry
    return entry
  }),
  resolveTicketMbrForApp: vi.fn(async (_appId: bigint) => TICKET_MBR),
  composeCloseDeposit: vi.fn(async (address: string, _signer: unknown, appId: bigint) => {
    const err = closeThrowsForApp.get(appId)
    if (err) throw err
    closeCalls.push({ address, appId })
    return 'C'.repeat(52)
  }),
  composeWithdrawMbr: vi.fn(
    async (address: string, amount: bigint, _signer: unknown, appId: bigint) => {
      withdrawCalls.push({ address, amount, appId })
      return 'W'.repeat(52)
    },
  ),
}))

vi.mock('./signer', () => ({
  makeAccountTransactionSigner: vi.fn(() => async () => []),
}))

const stubSigner = { sign: vi.fn(async () => new Uint8Array(64)) }

beforeEach(() => {
  mockAppsLocalState = []
  depositByApp = new Map()
  closeThrowsForApp = new Map()
  closeCalls = []
  withdrawCalls = []
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('reclaimRetiredEscrowDeposits', () => {
  it('no-ops (no probe, no reclaim) when the account has no opted-in apps', async () => {
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const { resolvePayerDeposit } = await import('./escrow')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(0n)
    expect(resolvePayerDeposit).not.toHaveBeenCalled()
  })

  it('skips the current escrow app (never probes or reclaims it)', async () => {
    mockAppsLocalState = [{ id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }]
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 500_000n, openTickets: 0n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const { resolvePayerDeposit } = await import('./escrow')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(0n)
    expect(resolvePayerDeposit).not.toHaveBeenCalled()
    expect(closeCalls).toHaveLength(0)
  })

  it('filters out apps without the escrow local schema before probing', async () => {
    mockAppsLocalState = [{ id: OTHER_RETIRED_APP_ID, schema: NON_ESCROW_SCHEMA }]
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const { resolvePayerDeposit } = await import('./escrow')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(0n)
    // Schema fingerprint doesn't match → never even probed.
    expect(resolvePayerDeposit).not.toHaveBeenCalled()
  })

  it('closes a retired pool with a live balance and no open tickets', async () => {
    mockAppsLocalState = [{ id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }]
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 1_153_000n, openTickets: 0n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(1_153_000n)
    expect(closeCalls).toEqual([{ address: PAYER_ADDRESS, appId: RETIRED_APP_ID }])
    expect(withdrawCalls).toHaveLength(0)
  })

  it('closes a drained-but-opted-in retired pool to free its local MBR (reclaims 0)', async () => {
    mockAppsLocalState = [{ id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }]
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 0n, openTickets: 0n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(0n)
    // Still closed — opts out and releases the local-schema MBR lock.
    expect(closeCalls).toEqual([{ address: PAYER_ADDRESS, appId: RETIRED_APP_ID }])
  })

  it('withdraws only the unreserved slice when a retired pool has live tickets', async () => {
    mockAppsLocalState = [{ id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }]
    // reserved = 2 × TICKET_MBR (100_000) = 200_000; available = 800_000 − 200_000.
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 800_000n, openTickets: 2n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(600_000n)
    expect(withdrawCalls).toEqual([
      { address: PAYER_ADDRESS, amount: 600_000n, appId: RETIRED_APP_ID },
    ])
    // Never closed — tickets are still live, so it stays opted in.
    expect(closeCalls).toHaveLength(0)
  })

  it('does nothing for a fully-reserved retired pool (no withdrawable slice)', async () => {
    mockAppsLocalState = [{ id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }]
    // balance == reserved (2 × 100_000) → available 0.
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 200_000n, openTickets: 2n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(0n)
    expect(withdrawCalls).toHaveLength(0)
    expect(closeCalls).toHaveLength(0)
  })

  it('skips a look-alike app whose payerDeposit probe throws, without aborting the sweep', async () => {
    mockAppsLocalState = [
      { id: OTHER_RETIRED_APP_ID, schema: ESCROW_SCHEMA }, // look-alike: probe throws
      { id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }, // real: reclaimed
    ]
    depositByApp.set(OTHER_RETIRED_APP_ID, new Error('logic eval error: method not found'))
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 500_000n, openTickets: 0n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(500_000n)
    expect(closeCalls).toEqual([{ address: PAYER_ADDRESS, appId: RETIRED_APP_ID }])
  })

  it('continues the sweep when one reclaim tx reverts', async () => {
    mockAppsLocalState = [
      { id: OTHER_RETIRED_APP_ID, schema: ESCROW_SCHEMA }, // close reverts
      { id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }, // close succeeds
    ]
    depositByApp.set(OTHER_RETIRED_APP_ID, { algoBalance: 300_000n, openTickets: 0n })
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 500_000n, openTickets: 0n })
    closeThrowsForApp.set(OTHER_RETIRED_APP_ID, new Error('overspend: cannot pay fee'))
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    // Only the successful close counts toward the reclaimed total.
    expect(total).toBe(500_000n)
    expect(closeCalls).toEqual([{ address: PAYER_ADDRESS, appId: RETIRED_APP_ID }])
  })

  it('sums reclaimed balances across multiple retired escrows', async () => {
    mockAppsLocalState = [
      { id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }, // skipped
      { id: OTHER_RETIRED_APP_ID, schema: ESCROW_SCHEMA },
      { id: RETIRED_APP_ID, schema: ESCROW_SCHEMA },
    ]
    depositByApp.set(OTHER_RETIRED_APP_ID, { algoBalance: 400_000n, openTickets: 0n })
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 700_000n, openTickets: 0n })
    const { reclaimRetiredEscrowDeposits } = await import('./escrow-clawback')
    const total = await reclaimRetiredEscrowDeposits(stubSigner, PAYER_ADDRESS)
    expect(total).toBe(1_100_000n)
    expect(closeCalls.map((c) => c.appId).sort()).toEqual(
      [OTHER_RETIRED_APP_ID, RETIRED_APP_ID].sort(),
    )
  })
})

describe('classifyAppsLocalState', () => {
  // The 6/0 local-schema fingerprint has two consumers now — this reclaim path
  // and the local-dev close-out pre-flight — so it lives here and is asserted
  // here. Pure, so no fixtures or mocks are involved.
  it('separates escrow-shaped apps from everything else', async () => {
    const { classifyAppsLocalState } = await import('./escrow-clawback')
    const result = classifyAppsLocalState(
      [
        { id: RETIRED_APP_ID, schema: ESCROW_SCHEMA },
        { id: 777n, schema: NON_ESCROW_SCHEMA },
      ],
      CURRENT_APP_ID,
    )
    expect(result.escrowCandidateAppIds).toEqual([RETIRED_APP_ID])
    expect(result.foreignAppIds).toEqual([777n])
    expect(result.currentAppOptedIn).toBe(false)
  })

  it('puts the current app first regardless of algod ordering', async () => {
    // The close-out drains the live pool before the retired ones, so order is
    // part of the contract rather than incidental.
    const { classifyAppsLocalState } = await import('./escrow-clawback')
    const result = classifyAppsLocalState(
      [
        { id: OTHER_RETIRED_APP_ID, schema: ESCROW_SCHEMA },
        { id: CURRENT_APP_ID, schema: ESCROW_SCHEMA },
        { id: RETIRED_APP_ID, schema: ESCROW_SCHEMA },
      ],
      CURRENT_APP_ID,
    )
    expect(result.escrowCandidateAppIds).toEqual([
      CURRENT_APP_ID,
      OTHER_RETIRED_APP_ID,
      RETIRED_APP_ID,
    ])
    expect(result.currentAppOptedIn).toBe(true)
  })

  it('treats a missing schema as foreign rather than escrow-shaped', async () => {
    const { classifyAppsLocalState } = await import('./escrow-clawback')
    const result = classifyAppsLocalState([{ id: 12n }], CURRENT_APP_ID)
    expect(result.escrowCandidateAppIds).toEqual([])
    expect(result.foreignAppIds).toEqual([12n])
  })

  it('accepts number-typed ids and schema fields from algod', async () => {
    const { classifyAppsLocalState } = await import('./escrow-clawback')
    const result = classifyAppsLocalState(
      [{ id: 55, schema: { numUint: 6, numByteSlice: 0 } }],
      CURRENT_APP_ID,
    )
    expect(result.escrowCandidateAppIds).toEqual([55n])
  })

  it('returns empty lists for an account with no opt-ins', async () => {
    const { classifyAppsLocalState } = await import('./escrow-clawback')
    expect(classifyAppsLocalState([], CURRENT_APP_ID)).toEqual({
      escrowCandidateAppIds: [],
      foreignAppIds: [],
      currentAppOptedIn: false,
    })
  })
})
