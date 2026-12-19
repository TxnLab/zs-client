import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Valid Algorand addresses (correct checksums) — `isValidAddress` is real here.
const SOURCE = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const TARGET = 'AEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEA5RCDXMI'
const CREATOR = 'AIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBMXPWWNQ'
const BAD_ADDRESS = 'NOTANADDRESS'

const CURRENT_APP_ID = 3628061142n
const RETIRED_APP_ID = 3616259864n
const MIN_FEE = 1_000n

const ESCROW_SCHEMA = { numUint: 6, numByteSlice: 0 }
const NON_ESCROW_SCHEMA = { numUint: 2, numByteSlice: 1 }

interface AccountFixture {
  amount: bigint
  minBalance: bigint
  assets: { assetId: bigint; amount: bigint; isFrozen: boolean }[]
  appsLocalState: { id: bigint; schema: { numUint: number; numByteSlice: number } }[]
  createdApps?: { id: bigint }[]
  createdAssets?: { index: bigint }[]
  totalCreatedApps: number
  totalCreatedAssets: number
}

function account(over: Partial<AccountFixture> = {}): AccountFixture {
  return {
    amount: 5_000_000n,
    minBalance: 100_000n,
    assets: [],
    appsLocalState: [],
    totalCreatedApps: 0,
    totalCreatedAssets: 0,
    ...over,
  }
}

let accounts = new Map<string, AccountFixture>()
let depositByApp = new Map<bigint, { algoBalance: bigint; openTickets: bigint } | Error>()
let assetByIdFixture = new Map<
  bigint,
  { creator: string; unitName?: string } | Error | 'no-params'
>()

vi.mock('./algod', () => ({
  getAlgodClient: () => ({
    accountInformation: (addr: string) => ({
      do: async () => {
        const fixture = accounts.get(addr)
        if (!fixture) throw new Error(`no account fixture for ${addr}`)
        return fixture
      },
    }),
    getAssetByID: (assetId: bigint) => ({
      do: async () => {
        const entry = assetByIdFixture.get(assetId)
        if (entry === undefined) throw new Error(`no asset fixture for ${assetId}`)
        if (entry instanceof Error) throw entry
        if (entry === 'no-params') return { index: assetId }
        return { index: assetId, params: { creator: entry.creator, unitName: entry.unitName } }
      },
    }),
  }),
  getAlgorandClient: () => ({
    getSuggestedParams: async () => ({ minFee: MIN_FEE }),
  }),
}))

vi.mock('./escrow-app-id', () => ({
  resolveEscrowAppId: () => CURRENT_APP_ID,
}))

vi.mock('./escrow', () => ({
  resolvePayerDeposit: vi.fn(async (_payer: string, appId: bigint) => {
    const entry = depositByApp.get(appId)
    if (entry === undefined) throw new Error(`no deposit fixture for app ${appId}`)
    if (entry instanceof Error) throw entry
    return entry
  }),
}))

beforeEach(() => {
  accounts = new Map([
    [SOURCE, account()],
    [TARGET, account({ amount: 2_000_000n })],
  ])
  depositByApp = new Map()
  assetByIdFixture = new Map()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** Narrow to `blocked` and return the codes, so assertions read as sets. */
function codesOf(result: { kind: string; reasons?: { code: string }[] }): string[] {
  expect(result.kind).toBe('blocked')
  return (result.reasons ?? []).map((r) => r.code)
}

describe('resolveCloseoutTarget', () => {
  it('reads VITE_ZS_DEV_CLOSEOUT_TARGET', async () => {
    vi.stubEnv('VITE_ZS_DEV_CLOSEOUT_TARGET', TARGET)
    const { resolveCloseoutTarget } = await import('./dev-closeout-preflight')
    expect(resolveCloseoutTarget()).toBe(TARGET)
  })

  it('returns an empty string when unset, so the dialog still opens', async () => {
    vi.stubEnv('VITE_ZS_DEV_CLOSEOUT_TARGET', '')
    const { resolveCloseoutTarget } = await import('./dev-closeout-preflight')
    expect(resolveCloseoutTarget()).toBe('')
  })
})

describe('preflightCloseout — target validation', () => {
  it('blocks a malformed target without touching algod', async () => {
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, BAD_ADDRESS)
    expect(codesOf(result)).toEqual(['invalid-target'])
  })

  it('blocks when the target is the source account', async () => {
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, SOURCE)
    expect(codesOf(result)).toEqual(['target-is-source'])
  })

  it('blocks a zero-balance target — algod reports nonexistent accounts that way', async () => {
    accounts.set(TARGET, account({ amount: 0n }))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    expect(codesOf(result)).toContain('target-not-found')
  })

  it('trims surrounding whitespace off a pasted target', async () => {
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, `  ${TARGET}\n`)
    expect(result.kind).toBe('ready')
    if (result.kind !== 'ready') return
    expect(result.plan.targetAddress).toBe(TARGET)
  })
})

describe('preflightCloseout — app local state', () => {
  it('blocks on a non-escrow app the account is opted into', async () => {
    accounts.set(SOURCE, account({ appsLocalState: [{ id: 777n, schema: NON_ESCROW_SCHEMA }] }))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    expect(codesOf(result)).toContain('foreign-app-local-state')
    if (result.kind !== 'blocked') return
    const reason = result.reasons.find((r) => r.code === 'foreign-app-local-state')
    expect(reason).toMatchObject({ appIds: [777n] })
  })

  it('blocks on a fingerprint look-alike whose payerDeposit probe throws', async () => {
    // The divergence from reclaimRetiredEscrowDeposits, which SKIPS these: a
    // look-alike opt-in still blocks the account close and we cannot free it.
    accounts.set(SOURCE, account({ appsLocalState: [{ id: 999n, schema: ESCROW_SCHEMA }] }))
    depositByApp.set(999n, new Error('no payerDeposit selector'))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([{ code: 'foreign-app-local-state', appIds: [999n] }])
  })

  it('blocks on live tickets in the current escrow', async () => {
    accounts.set(
      SOURCE,
      account({ appsLocalState: [{ id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }] }),
    )
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 1_150_000n, openTickets: 1n })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([
      { code: 'live-tickets', appId: CURRENT_APP_ID, openTickets: 1n },
    ])
  })

  it('blocks on live tickets in a RETIRED escrow too', async () => {
    accounts.set(
      SOURCE,
      account({ appsLocalState: [{ id: RETIRED_APP_ID, schema: ESCROW_SCHEMA }] }),
    )
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 500_000n, openTickets: 2n })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([
      { code: 'live-tickets', appId: RETIRED_APP_ID, openTickets: 2n },
    ])
  })

  it('plans a zero-balance escrow leg — the CloseOut frees the local state', async () => {
    accounts.set(
      SOURCE,
      account({ appsLocalState: [{ id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }] }),
    )
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 0n, openTickets: 0n })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)
    expect(result.plan.escrows).toEqual([
      { appId: CURRENT_APP_ID, isCurrent: true, poolMicroalgos: 0n },
    ])
  })

  it('orders the current escrow ahead of retired ones', async () => {
    accounts.set(
      SOURCE,
      account({
        appsLocalState: [
          { id: RETIRED_APP_ID, schema: ESCROW_SCHEMA },
          { id: CURRENT_APP_ID, schema: ESCROW_SCHEMA },
        ],
      }),
    )
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 1_150_000n, openTickets: 0n })
    depositByApp.set(RETIRED_APP_ID, { algoBalance: 900_000n, openTickets: 0n })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)
    expect(result.plan.escrows.map((e) => e.appId)).toEqual([CURRENT_APP_ID, RETIRED_APP_ID])
    expect(result.plan.escrows.map((e) => e.isCurrent)).toEqual([true, false])
  })
})

describe('preflightCloseout — asset legs', () => {
  it('blocks when the target is not opted into a held asset, naming it', async () => {
    accounts.set(
      SOURCE,
      account({ assets: [{ assetId: 31566704n, amount: 5_000_000n, isFrozen: false }] }),
    )
    assetByIdFixture.set(31566704n, { creator: CREATOR, unitName: 'USDC' })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([
      { code: 'target-not-opted-in', assetId: 31566704n, unitName: 'USDC' },
    ])
  })

  it('plans a transfer leg to the target when the target IS opted in', async () => {
    accounts.set(
      SOURCE,
      account({ assets: [{ assetId: 31566704n, amount: 5_000_000n, isFrozen: false }] }),
    )
    accounts.set(
      TARGET,
      account({
        amount: 2_000_000n,
        assets: [{ assetId: 31566704n, amount: 0n, isFrozen: false }],
      }),
    )
    assetByIdFixture.set(31566704n, { creator: CREATOR, unitName: 'USDC' })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)
    expect(result.plan.assetLegs).toEqual([
      {
        assetId: 31566704n,
        amount: 5_000_000n,
        destination: TARGET,
        kind: 'transfer',
        unitName: 'USDC',
      },
    ])
  })

  it('opts a ZERO-balance holding out to the creator, needing no target opt-in', async () => {
    accounts.set(SOURCE, account({ assets: [{ assetId: 42n, amount: 0n, isFrozen: false }] }))
    assetByIdFixture.set(42n, { creator: CREATOR, unitName: 'JUNK' })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)
    expect(result.plan.assetLegs).toEqual([
      { assetId: 42n, amount: 0n, destination: CREATOR, kind: 'opt-out', unitName: 'JUNK' },
    ])
  })

  it('blocks a frozen holding', async () => {
    accounts.set(SOURCE, account({ assets: [{ assetId: 42n, amount: 100n, isFrozen: true }] }))
    assetByIdFixture.set(42n, { creator: CREATOR })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([{ code: 'frozen-holding', assetId: 42n }])
  })

  it('blocks an unreadable zero-balance asset — a destroyed asset has no creator', async () => {
    accounts.set(SOURCE, account({ assets: [{ assetId: 42n, amount: 0n, isFrozen: false }] }))
    assetByIdFixture.set(42n, new Error('asset does not exist'))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([
      { code: 'asset-unreadable', assetId: 42n, message: 'asset does not exist' },
    ])
  })

  it('still plans a held asset whose metadata read failed — only the label is lost', async () => {
    accounts.set(SOURCE, account({ assets: [{ assetId: 42n, amount: 7n, isFrozen: false }] }))
    accounts.set(
      TARGET,
      account({ amount: 2_000_000n, assets: [{ assetId: 42n, amount: 0n, isFrozen: false }] }),
    )
    assetByIdFixture.set(42n, new Error('algod hiccup'))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)
    expect(result.plan.assetLegs).toEqual([
      { assetId: 42n, amount: 7n, destination: TARGET, kind: 'transfer', unitName: null },
    ])
  })

  it('blocks past the group cap, before reading any asset metadata', async () => {
    const assets = Array.from({ length: 16 }, (_, i) => ({
      assetId: BigInt(100 + i),
      amount: 0n,
      isFrozen: false,
    }))
    accounts.set(SOURCE, account({ assets }))
    const { CLOSEOUT_MAX_ASSETS, preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([
      { code: 'too-many-assets', count: 16, max: CLOSEOUT_MAX_ASSETS },
    ])
    // No asset fixtures were registered, so a metadata read would have thrown.
  })

  it('accepts exactly the cap', async () => {
    const assets = Array.from({ length: 15 }, (_, i) => ({
      assetId: BigInt(100 + i),
      amount: 0n,
      isFrozen: false,
    }))
    accounts.set(SOURCE, account({ assets }))
    for (const a of assets) assetByIdFixture.set(a.assetId, { creator: CREATOR })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)
    expect(result.plan.assetLegs).toHaveLength(15)
  })
})

describe('preflightCloseout — created apps and assets', () => {
  it('blocks an account that created an app', async () => {
    accounts.set(SOURCE, account({ createdApps: [{ id: 555n }], totalCreatedApps: 1 }))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([{ code: 'created-apps', appIds: [555n] }])
  })

  it('blocks an account that created an asset', async () => {
    accounts.set(SOURCE, account({ createdAssets: [{ index: 666n }], totalCreatedAssets: 1 }))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([{ code: 'created-assets', assetIds: [666n] }])
  })

  it('falls back to the totals when algod omits the arrays', async () => {
    accounts.set(SOURCE, account({ totalCreatedApps: 2, totalCreatedAssets: 3 }))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    expect(codesOf(result)).toEqual(['created-apps', 'created-assets'])
  })
})

describe('preflightCloseout — fees, estimates and local-only', () => {
  it('reports local-only for a dust account with nothing on chain', async () => {
    accounts.set(SOURCE, account({ amount: 500n }))
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    expect(result.kind).toBe('local-only')
  })

  it('blocks when ALGO cannot cover the pooled fees, reporting the shortfall', async () => {
    // One non-zero ASA leg + the closing payment = 2×minFee, and 500µA of ALGO.
    accounts.set(
      SOURCE,
      account({ amount: 500n, assets: [{ assetId: 42n, amount: 9n, isFrozen: false }] }),
    )
    accounts.set(
      TARGET,
      account({ amount: 2_000_000n, assets: [{ assetId: 42n, amount: 0n, isFrozen: false }] }),
    )
    assetByIdFixture.set(42n, { creator: CREATOR })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'blocked') throw new Error(`expected blocked, got ${result.kind}`)
    expect(result.reasons).toEqual([
      { code: 'insufficient-algo-for-fees', shortfallMicroalgos: 2n * MIN_FEE - 500n },
    ])
  })

  it('counts the escrow pool refund toward fee coverage', async () => {
    // Same dust balance, but a pool refund lands before the group spends.
    accounts.set(
      SOURCE,
      account({
        amount: 500n,
        assets: [{ assetId: 42n, amount: 9n, isFrozen: false }],
        appsLocalState: [{ id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }],
      }),
    )
    accounts.set(
      TARGET,
      account({ amount: 2_000_000n, assets: [{ assetId: 42n, amount: 0n, isFrozen: false }] }),
    )
    assetByIdFixture.set(42n, { creator: CREATOR })
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 1_150_000n, openTickets: 0n })
    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    expect(result.kind).toBe('ready')
  })

  it('computes the fee estimate and the remainder', async () => {
    accounts.set(
      SOURCE,
      account({
        amount: 3_000_000n,
        assets: [
          { assetId: 42n, amount: 9n, isFrozen: false },
          { assetId: 43n, amount: 0n, isFrozen: false },
        ],
        appsLocalState: [{ id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }],
      }),
    )
    accounts.set(
      TARGET,
      account({ amount: 2_000_000n, assets: [{ assetId: 42n, amount: 0n, isFrozen: false }] }),
    )
    assetByIdFixture.set(42n, { creator: CREATOR })
    assetByIdFixture.set(43n, { creator: CREATOR })
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 1_150_000n, openTickets: 0n })

    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    if (result.kind !== 'ready') throw new Error(`expected ready, got ${result.kind}`)

    // 1 escrow × 2×minFee (outer + inner) + (2 legs + 1 close) × minFee.
    const expectedFee = MIN_FEE * 2n * 1n + MIN_FEE * 3n
    expect(result.plan.minFeeMicroalgos).toBe(MIN_FEE)
    expect(result.plan.estimatedFeeMicroalgos).toBe(expectedFee)
    expect(result.plan.estimatedAlgoToTargetMicroalgos).toBe(3_000_000n + 1_150_000n - expectedFee)
  })
})

describe('preflightCloseout — reason collection', () => {
  it('collects every applicable blocker rather than stopping at the first', async () => {
    accounts.set(
      SOURCE,
      account({
        totalCreatedApps: 1,
        assets: [
          { assetId: 42n, amount: 9n, isFrozen: false }, // target not opted in
          { assetId: 43n, amount: 1n, isFrozen: true }, // frozen
        ],
        appsLocalState: [
          { id: 777n, schema: NON_ESCROW_SCHEMA }, // foreign app
          { id: CURRENT_APP_ID, schema: ESCROW_SCHEMA }, // live tickets
        ],
      }),
    )
    assetByIdFixture.set(42n, { creator: CREATOR })
    assetByIdFixture.set(43n, { creator: CREATOR })
    depositByApp.set(CURRENT_APP_ID, { algoBalance: 0n, openTickets: 3n })

    const { preflightCloseout } = await import('./dev-closeout-preflight')
    const result = await preflightCloseout(SOURCE, TARGET)
    expect(codesOf(result).sort()).toEqual(
      [
        'created-apps',
        'foreign-app-local-state',
        'frozen-holding',
        'live-tickets',
        'target-not-opted-in',
      ].sort(),
    )
  })
})
