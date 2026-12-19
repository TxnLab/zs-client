import { cleanup, renderHook } from '@testing-library/react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HTTPError } from '@txnlab/haystack-router'

import { fakeLocks } from '../test/fake-locks'
import type { AccountBalances } from './balances'

// Drive the autoswap watcher in a funder build (hasFunder → true), so its
// phase-1 opt-in poller is skipped (optInSettled starts true) and the hook
// goes straight to phase-2 rebalancing. That isolates the new forward-swap
// gate: convertAlgoToUsdc must not fire until the prepaid ticket-MBR pool is
// funded (ensureMbrDeposit resolves), and the reverse refill must stay
// ungated.
const {
  mockEnsureSessionFunded,
  mockEnsureMbrDeposit,
  mockReadAccountBalances,
  mockConvertAlgoToUsdc,
  mockConvertUsdcToAlgo,
  mockQuoteUsdcForAlgoTarget,
  mockHasFunder,
  mockIsStaticBuild,
  mockSetAutoswapState,
  mockRequestBalanceRefresh,
  mockRecordJournalEvent,
} = vi.hoisted(() => ({
  mockEnsureSessionFunded: vi.fn(),
  mockEnsureMbrDeposit: vi.fn<(signer: unknown, address: string) => Promise<boolean>>(),
  mockReadAccountBalances: vi.fn<(address: string) => Promise<AccountBalances>>(),
  mockConvertAlgoToUsdc: vi.fn(async () => ({ algoMicroalgos: 0n, usdcBaseUnits: 0n })),
  mockConvertUsdcToAlgo: vi.fn(async () => ({ usdcBaseUnits: 0n, algoMicroalgos: 0n })),
  mockQuoteUsdcForAlgoTarget: vi.fn<(target: bigint) => Promise<bigint>>(),
  mockHasFunder: vi.fn(() => true),
  mockIsStaticBuild: vi.fn(() => false),
  mockSetAutoswapState: vi.fn(),
  mockRequestBalanceRefresh: vi.fn(),
  mockRecordJournalEvent: vi.fn(),
}))

vi.mock('../auth/sign-submit', () => ({
  ensureSessionFunded: mockEnsureSessionFunded,
  ensureMbrDeposit: mockEnsureMbrDeposit,
}))

vi.mock('../lib/build-target', () => ({
  hasFunder: () => mockHasFunder(),
  isStaticBuild: () => mockIsStaticBuild(),
}))

vi.mock('./balances', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./balances')>()
  return { ...actual, readAccountBalances: mockReadAccountBalances }
})

// Keep the real thresholds (AUTOSWAP_*) so the trigger comparisons are
// meaningful; only stub the network-calling conversions/quotes.
vi.mock('./convert', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./convert')>()
  return {
    ...actual,
    convertAlgoToUsdc: mockConvertAlgoToUsdc,
    convertUsdcToAlgo: mockConvertUsdcToAlgo,
    quoteUsdcForAlgoTarget: mockQuoteUsdcForAlgoTarget,
  }
})

// Keep the real kick channel (subscribeAutoswapKick/requestAutoswapTick — pure
// in-memory) so a kick actually reaches the mounted watcher; only stub the
// state broadcaster.
vi.mock('./autoswap-bus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./autoswap-bus')>()
  return { ...actual, setAutoswapState: mockSetAutoswapState }
})

vi.mock('../state/balance-refresh', () => ({
  requestBalanceRefresh: mockRequestBalanceRefresh,
}))

// The journal singleton writes through to encrypted IDB — stub it, and assert
// the breadcrumbs directly.
vi.mock('../diagnostics/journal', () => ({
  recordJournalEvent: (e: unknown) => mockRecordJournalEvent(e),
}))

import {
  getSwapAvailability,
  markSwapUnavailable,
  recordSwapFailure,
  requestAutoswapTick,
  resetSwapAvailabilityForTests,
  resumeAutoswap,
  STALL_MIN_ELAPSED_MS,
  suspendAutoswap,
} from './autoswap-bus'
import { AUTOSWAP_LOW_TRIGGER_MICROALGOS, AUTOSWAP_TARGET_MICROALGOS } from './convert'
import { TICK_DEADLINE_MS, useAutoswap } from './use-autoswap'

const ADDR = 'A'.repeat(58)
const POLL_INTERVAL_MS = 30_000

const signer = { sign: vi.fn(async () => new Uint8Array()) }

// Above AUTOSWAP_HIGH_TRIGGER (1.1 ALGO) → forward-sweep territory.
const SURPLUS_BALANCE: AccountBalances = {
  algoMicroalgos: 1_840_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 0n,
}
const EXPECTED_SURPLUS = SURPLUS_BALANCE.algoMicroalgos - AUTOSWAP_TARGET_MICROALGOS

// Below AUTOSWAP_LOW_TRIGGER (0.5 ALGO) with USDC on hand → reverse-refill.
const LOW_BALANCE: AccountBalances = {
  algoMicroalgos: AUTOSWAP_LOW_TRIGGER_MICROALGOS - 100_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 50_000_000n,
}

// Between the LOW and HIGH triggers with no USDC → neither branch fires. Models
// the post-deposit balance a self-heal re-tick reads once a pool refill has
// moved surplus ALGO out of the account.
const SETTLED_BALANCE: AccountBalances = {
  algoMicroalgos: AUTOSWAP_TARGET_MICROALGOS,
  usdcOptedIn: true,
  usdcBaseUnits: 0n,
}

function mount() {
  return renderHook(() => useAutoswap(ADDR, signer))
}

// advanceTimersByTimeAsync drains the microtask chain a tick fans out into
// (ensureMbrDeposit → readAccountBalances → convert…); ms=0 flushes the
// immediate mount tick, POLL_INTERVAL_MS fires the next interval tick.
async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  mockEnsureSessionFunded.mockReset()
  mockEnsureMbrDeposit.mockReset()
  mockReadAccountBalances.mockReset()
  // mockReset (not mockClear) so a persistent mockRejectedValue from one test
  // can't leak into the next — it restores the resolving default passed to
  // vi.fn(). The stall tests need persistent rejections, not one-shots.
  mockConvertAlgoToUsdc.mockReset()
  mockConvertUsdcToAlgo.mockReset()
  mockQuoteUsdcForAlgoTarget.mockReset()
  mockRequestBalanceRefresh.mockClear()
  mockRecordJournalEvent.mockClear()
  mockHasFunder.mockReturnValue(true)
  mockIsStaticBuild.mockReturnValue(false)
  // The availability latch is a module singleton — it outlives clearAllMocks
  // and would leak a rejection from one test into the next.
  resetSwapAvailabilityForTests()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('useAutoswap forward-sweep gate', () => {
  it('sweeps surplus once the pool is already funded (ensureMbrDeposit no-op)', async () => {
    mockEnsureMbrDeposit.mockResolvedValue(false) // pool already covers the working set
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    mount()
    await flush()

    // Funder build: the phase-1 opt-in poller is skipped entirely.
    expect(mockEnsureSessionFunded).not.toHaveBeenCalled()
    // The gate confirmed the pool, then swept the surplus in the same tick.
    expect(mockEnsureMbrDeposit).toHaveBeenCalledTimes(1)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledWith(
      expect.objectContaining({ algoMicroalgos: EXPECTED_SURPLUS, needsOptIn: false }),
    )
    // The confirmed sweep pushes a balance refresh so surfaces reading the
    // shared cache reflect the funded balance without waiting for their poll.
    expect(mockRequestBalanceRefresh).toHaveBeenCalledTimes(1)
  })

  it('funds the pool then self-heals: re-ticks immediately and sweeps the fresh balance', async () => {
    // First tick deposits; once covered the re-check no-ops. The deposit branch
    // defers the sweep, but instead of waiting the full 30s interval it schedules
    // an immediate follow-up tick that recomputes surplus against a fresh read.
    mockEnsureMbrDeposit.mockResolvedValueOnce(true).mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    mount()
    await flush()

    // Both the deposit tick and the self-heal re-tick ran inside one flush — no
    // 30s wait between funding the pool and sweeping.
    expect(mockEnsureMbrDeposit).toHaveBeenCalledTimes(2)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })

  it('re-checks the pool every surplus tick and never sweeps a pool refund back out', async () => {
    // Tick 1: pool covered → sweep. Tick 2: pool drained (e.g. a user
    // withdraw/close) → the gate re-funds it. The self-heal re-tick then reads
    // the reduced post-deposit balance (no longer in surplus) so the refund is
    // NOT swept straight back into USDC. Guards against a stale "already funded"
    // latch AND against the re-tick sweeping stale surplus.
    mockReadAccountBalances
      .mockResolvedValueOnce(SURPLUS_BALANCE) // tick 1 — sweep
      .mockResolvedValueOnce(SURPLUS_BALANCE) // tick 2 — sees surplus, re-funds pool
      .mockResolvedValue(SETTLED_BALANCE) // self-heal re-tick — reduced, no sweep
    mockEnsureMbrDeposit
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false)

    mount()
    await flush()

    expect(mockEnsureMbrDeposit).toHaveBeenCalledTimes(1)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)

    await flush(POLL_INTERVAL_MS)

    // It re-checked, found the pool drained, re-funded and re-ticked — but the
    // reduced balance meant no second sweep (still just the tick-1 sweep).
    expect(mockEnsureMbrDeposit).toHaveBeenCalledTimes(2)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })

  it('never sweeps when the pool deposit throws, and retries on the next tick', async () => {
    // The tick swallows + logs the failure; silence it and assert it surfaced.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockRejectedValueOnce(new Error('deposit failed')).mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    mount()
    await flush()

    // Deposit threw → gate stayed shut, surplus was NOT swept into USDC.
    expect(mockEnsureMbrDeposit).toHaveBeenCalledTimes(1)
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('[autoswap] tick failed', expect.any(Error))

    await flush(POLL_INTERVAL_MS)

    // Next tick retries the deposit (idempotent) and, once it lands, sweeps.
    expect(mockEnsureMbrDeposit).toHaveBeenCalledTimes(2)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('does not gate the reverse refill on the pool (ensureMbrDeposit untouched)', async () => {
    mockReadAccountBalances.mockResolvedValue(LOW_BALANCE)
    mockQuoteUsdcForAlgoTarget.mockResolvedValue(3_000_000n)

    mount()
    await flush()

    // The forward-only gate is bypassed; the USDC→ALGO refill runs regardless,
    // since adding ALGO can only help fund the pool.
    expect(mockEnsureMbrDeposit).not.toHaveBeenCalled()
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()
    expect(mockConvertUsdcToAlgo).toHaveBeenCalledTimes(1)
    // The reverse refill does not push an onboarding balance refresh — that
    // signal is only for the forward "funds landed" case.
    expect(mockRequestBalanceRefresh).not.toHaveBeenCalled()
  })
})

describe('useAutoswap on a static build', () => {
  // The static (IPFS) build used to force canSwap = false: the watcher ran the
  // opt-in poller once, cleared its own interval, and never swapped. That
  // stranded a tester's 21.8 ALGO while the UI promised auto-conversion. The
  // router turned out to
  // be browser-callable, so the gate is gone — these two tests are the
  // regression fence.
  beforeEach(() => {
    mockIsStaticBuild.mockReturnValue(true)
    mockHasFunder.mockReturnValue(false) // static builds bake no funder
  })

  it('sweeps surplus after the self-funded opt-in settles', async () => {
    mockEnsureSessionFunded.mockResolvedValue({ state: 'self-opted-in' })
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    mount()
    await flush()

    expect(mockEnsureSessionFunded).toHaveBeenCalledTimes(1)
    // Phase 1 settling falls straight through to phase 2 in the same tick.
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledWith(
      expect.objectContaining({ algoMicroalgos: EXPECTED_SURPLUS }),
    )
  })

  it('keeps polling after the opt-in settles instead of stopping the watcher', async () => {
    mockEnsureSessionFunded.mockResolvedValue({ state: 'self-opted-in' })
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    mount()
    await flush()
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)

    // The removed clearInterval latch would have made this a no-op forever.
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(2)
  })
})

describe('useAutoswap router-rejection latch', () => {
  // A published IPFS CID cannot be patched, so a router that refuses our key
  // fails permanently for that bundle. Latch the swap off and surface it,
  // rather than retrying invisibly — but keep retrying everything transient.
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
  })

  afterEach(() => {
    warn.mockRestore()
  })

  it('latches the swap off after the router rejects the API key', async () => {
    mockConvertAlgoToUsdc.mockRejectedValueOnce(new HTTPError(429, 'Too Many Requests', null))

    mount()
    await flush()

    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
    expect(getSwapAvailability()).toEqual({
      kind: 'unavailable',
      reason: 'router-rejected',
      status: 429,
    })

    await flush(POLL_INTERVAL_MS)

    // Phase 2 short-circuits before it even reads balances — no retry storm.
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
    expect(mockReadAccountBalances).toHaveBeenCalledTimes(1)
  })

  it('does not latch on a transient failure — the next tick still retries', async () => {
    mockConvertAlgoToUsdc.mockRejectedValueOnce(new Error('network hiccup'))

    mount()
    await flush()
    expect(getSwapAvailability()).toEqual({ kind: 'available' })

    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(2)
  })

  it('does not latch on a non-auth HTTP status', async () => {
    mockConvertAlgoToUsdc.mockRejectedValueOnce(new HTTPError(503, 'Service Unavailable', null))

    mount()
    await flush()

    // A 503 is the router being down, not the router refusing us.
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(2)
  })

  it('leaves the self-funding opt-in poller running while latched', async () => {
    // The latch gates the swap only. The opt-in is on-chain and has nothing to
    // do with the router — latching it too would strand an account short of
    // even being able to hold USDC.
    markSwapUnavailable(401)
    mockHasFunder.mockReturnValue(false)
    mockEnsureSessionFunded.mockResolvedValue({ state: 'needs-funding' })

    mount()
    await flush()
    expect(mockEnsureSessionFunded).toHaveBeenCalledTimes(1)

    await flush(POLL_INTERVAL_MS)
    expect(mockEnsureSessionFunded).toHaveBeenCalledTimes(2)
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()
  })
})

describe('useAutoswap stall threshold', () => {
  /** The journal payloads of one breadcrumb type, in emission order. */
  function breadcrumbs(type: string): Record<string, unknown>[] {
    return mockRecordJournalEvent.mock.calls
      .map(([e]) => e as { type: string; payload: Record<string, unknown> })
      .filter((e) => e.type === type)
      .map((e) => e.payload)
  }

  /** Mount and run `ticks` polls, i.e. `(ticks - 1) * 30s` of elapsed time. */
  async function runTicks(ticks: number) {
    mount()
    await flush()
    for (let i = 1; i < ticks; i++) await flush(POLL_INTERVAL_MS)
  }

  it('stalls on the second failing tick, once the 20s floor is cleared', async () => {
    // A bare Error, not an HTTPError: this is the Vercel shape, where the server
    // fn flattens the status crossing the RPC boundary. It is exactly why the
    // threshold is status-free — the rejection latch cannot fire there at all.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockRejectedValue(new Error('Failed to fetch'))

    // One failure is a blip, not a pattern — whatever the elapsed time.
    await runTicks(1)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })

    // The second tick lands 30s later, clearing both floors at once.
    await flush(POLL_INTERVAL_MS)
    expect(getSwapAvailability()).toMatchObject({
      kind: 'unavailable',
      reason: 'stalled',
      direction: 'algo-to-usdc',
      consecutiveFailures: 2,
    })

    // Every failure is journaled; the transition exactly once.
    expect(breadcrumbs('autoswap:failure')).toHaveLength(2)
    expect(breadcrumbs('autoswap:failure')[0]).toMatchObject({
      direction: 'algo-to-usdc',
      consecutiveFailures: 1,
      cause: 'Error: Failed to fetch',
    })
    expect(breadcrumbs('autoswap:stalled')).toHaveLength(1)
    warn.mockRestore()
  })

  it('stops journaling failures once stalled, so one stall cannot bury the ring', async () => {
    // At the 5s onboarding kick cadence an open stall produced 128 of 135 events
    // in a real export, evicting every other category from the 200-event ring.
    // The run up to the transition is the part with calibration value.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockRejectedValue(new Error('Failed to fetch'))

    await runTicks(2)
    expect(breadcrumbs('autoswap:failure')).toHaveLength(2)
    expect(breadcrumbs('autoswap:stalled')).toHaveLength(1)

    // Six more failing ticks add nothing.
    for (let i = 0; i < 6; i++) await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(8)
    expect(breadcrumbs('autoswap:failure')).toHaveLength(2)

    // ...and after a recovery the run resets, so failures are journaled again.
    mockConvertAlgoToUsdc.mockResolvedValueOnce({ algoMicroalgos: 0n, usdcBaseUnits: 0n })
    await flush(POLL_INTERVAL_MS)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    await flush(POLL_INTERVAL_MS)
    expect(breadcrumbs('autoswap:failure')).toHaveLength(3)
    warn.mockRestore()
  })

  it('does not stall on failures that arrive with no time between them', async () => {
    // Both floors are required. Two failures inside the same flush have elapsed
    // ~0ms — a burst, not a pattern of failing retries.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockRejectedValue(new Error('Failed to fetch'))

    mount()
    await flush()
    await act(async () => {
      requestAutoswapTick()
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(breadcrumbs('autoswap:failure')).toHaveLength(2)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    warn.mockRestore()
  })

  it('turns a hung request into a failure instead of wedging the watcher', async () => {
    // A request that never settles used to hold `inFlight` forever: every later
    // tick early-returned, no failure was ever recorded, and the stall could
    // never fire — the indefinite spinner, reached without a single error.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockImplementation(() => new Promise(() => {}))

    mount()
    await flush()
    // Still in flight, nothing recorded yet — correct, the deadline hasn't hit.
    expect(breadcrumbs('autoswap:failure')).toHaveLength(0)

    // The deadline fires and the tick reports a normal failure.
    await flush(TICK_DEADLINE_MS)
    expect(breadcrumbs('autoswap:failure')).toHaveLength(1)
    expect(breadcrumbs('autoswap:failure')[0].cause).toContain('exceeded')

    // ...and the watcher is unwedged: the next tick runs rather than being
    // blocked by a stuck `inFlight`.
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(2)

    // A hang costs a full deadline per failure, so the second one lands a
    // deadline later than an erroring path would — slower to stall, but finite,
    // which is the whole point.
    await flush(TICK_DEADLINE_MS)
    expect(breadcrumbs('autoswap:failure')).toHaveLength(2)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled' })
    warn.mockRestore()
  })

  it('keeps retrying while stalled — the state must be able to clear itself', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockRejectedValue(new Error('Failed to fetch'))

    await runTicks(2)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled' })
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(2)

    // The phase-2 availability gate must NOT short-circuit on a stall: gating
    // the loop on it would freeze the very state it describes.
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(3)

    // ...and a retry that lands clears it.
    mockConvertAlgoToUsdc.mockResolvedValue({ algoMicroalgos: 0n, usdcBaseUnits: 0n })
    await flush(POLL_INTERVAL_MS)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    expect(breadcrumbs('autoswap:recovered')).toEqual([
      { direction: 'algo-to-usdc', via: 'success' },
    ])
    warn.mockRestore()
  })

  it('counts a failing pool deposit — it is part of the forward attempt', async () => {
    // An MBR deposit that keeps throwing (algod trouble while the router is
    // fine) leaves the surplus sitting there with "Converting to dollars" on
    // screen — the same indefinite spinner, reached a different way. The
    // attempt therefore starts at the top of the surplus branch, not at the
    // conversion call below the gate.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockRejectedValue(new Error('algod unreachable'))
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    await runTicks(2)

    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled', direction: 'algo-to-usdc' })
    warn.mockRestore()
  })

  it('does not count ticks that never attempted a conversion', async () => {
    // Phase 1 hasn't settled: the account can't even receive USDC yet, so
    // nothing has been tried and nothing has failed.
    mockHasFunder.mockReturnValue(false)
    mockEnsureSessionFunded.mockResolvedValue({ state: 'needs-funding' })

    await runTicks(3)

    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    expect(breadcrumbs('autoswap:failure')).toHaveLength(0)
  })

  it('does not count a balance read that throws', async () => {
    // No conversion was attempted, so no direction is attributable — and an
    // offline client should not be alarmed into "send USDC instead" advice it
    // cannot act on anyway.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockReadAccountBalances.mockRejectedValue(new Error('algod unreachable'))

    await runTicks(3)

    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    expect(breadcrumbs('autoswap:failure')).toHaveLength(0)
    warn.mockRestore()
  })

  it('clears the stall when the surplus is gone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockRejectedValue(new Error('Failed to fetch'))

    await runTicks(2)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled' })

    // The user withdrew, or the balance otherwise moved on: neither branch
    // fires, so there is nothing left for the stall to be about.
    mockReadAccountBalances.mockResolvedValue(SETTLED_BALANCE)
    await flush(POLL_INTERVAL_MS)

    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    expect(breadcrumbs('autoswap:recovered')).toEqual([
      { direction: 'algo-to-usdc', via: 'no-surplus' },
    ])
    warn.mockRestore()
  })

  it('journals a no-surplus recovery against the direction that was stalled', async () => {
    // The reverse refill is the one that stalled here. Hardcoding the forward
    // direction would mislabel the breadcrumb the threshold is meant to be
    // retuned from.
    const t0 = Date.now()
    recordSwapFailure('usdc-to-algo', t0)
    recordSwapFailure('usdc-to-algo', t0 + STALL_MIN_ELAPSED_MS)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled', direction: 'usdc-to-algo' })

    // A balance in neither band — nothing to convert, so the stall is moot.
    mockReadAccountBalances.mockResolvedValue(SETTLED_BALANCE)
    mount()
    await flush()

    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    expect(breadcrumbs('autoswap:recovered')).toEqual([
      { direction: 'usdc-to-algo', via: 'no-surplus' },
    ])
  })

  it('latches a router rejection instead of counting it toward a stall', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    mockConvertAlgoToUsdc.mockRejectedValue(new HTTPError(429, 'Too Many Requests', null))

    await runTicks(2)

    expect(getSwapAvailability()).toEqual({
      kind: 'unavailable',
      reason: 'router-rejected',
      status: 429,
    })
    expect(breadcrumbs('autoswap:failure')).toHaveLength(0)
    warn.mockRestore()
  })
})

describe('useAutoswap kick coupling', () => {
  it('runs a tick immediately when kicked, off the 30s interval', async () => {
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    mount()
    await flush()
    // Mount tick swept once.
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)

    // Kick well before the 30s interval — a fresh tick runs now rather than
    // waiting for the next poll. This is how the onboarding poller collapses
    // the up-to-30s wait before the deposit sweep even starts.
    await act(async () => {
      requestAutoswapTick()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(2)
  })

  it('ignores a kick after the watcher unmounts', async () => {
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)

    const { unmount } = mount()
    await flush()
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)

    unmount()
    await act(async () => {
      requestAutoswapTick()
      await vi.advanceTimersByTimeAsync(0)
    })
    // Unsubscribed on cleanup — the stale kick is a no-op.
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })
})

describe('useAutoswap suspension', () => {
  it('makes a suspended tick a total no-op', async () => {
    // The local-dev close-out holds this latch across its escrow refund and its
    // closing sweep. An unsuspended tick would re-run ensureMbrDeposit and
    // re-strand the ALGO the refund just recovered.
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    suspendAutoswap()

    mount()
    await flush()
    await flush(POLL_INTERVAL_MS)

    expect(mockReadAccountBalances).not.toHaveBeenCalled()
    expect(mockEnsureMbrDeposit).not.toHaveBeenCalled()
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()
    // Gated above `inFlight = true`, so the tick's `finally` never runs and
    // cannot clobber a bus state another owner is holding.
    expect(mockSetAutoswapState).not.toHaveBeenCalled()

    resumeAutoswap()
  })

  it('also parks the self-funding opt-in phase, not just the swap', async () => {
    // MainNet local dev configures no funder, so this phase is live — and it
    // transacts on chain, which is exactly what must not happen mid-close-out.
    mockHasFunder.mockReturnValue(false)
    mockEnsureSessionFunded.mockResolvedValue({ state: 'noop' })
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    suspendAutoswap()

    mount()
    await flush()

    expect(mockEnsureSessionFunded).not.toHaveBeenCalled()

    resumeAutoswap()
  })

  it('accrues no stall evidence while suspended', async () => {
    mockEnsureMbrDeposit.mockRejectedValue(new Error('would have counted'))
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    suspendAutoswap()

    mount()
    await flush()
    await flush(POLL_INTERVAL_MS + STALL_MIN_ELAPSED_MS)

    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    expect(mockRecordJournalEvent).not.toHaveBeenCalled()

    resumeAutoswap()
  })

  it('resumes normal ticking once released', async () => {
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    suspendAutoswap()

    mount()
    await flush()
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()

    resumeAutoswap()
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })

  it('ignores a kick while suspended', async () => {
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
    suspendAutoswap()

    mount()
    await flush()
    // The onboarding poller's fast-deposit nudge routes through the same tick(),
    // so one gate covers the interval, the visibility handler and the kick.
    await act(async () => {
      requestAutoswapTick()
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(mockReadAccountBalances).not.toHaveBeenCalled()

    resumeAutoswap()
  })
})

// ZeroSignal Connect's approval popup is another tab. While it holds the
// account's lock (it may be buying ALGO for a card's setup, which lifts the
// balance into sweep territory) this tab's watcher must do nothing.
describe('useAutoswap and the ZeroSignal Connect lock', () => {
  const LOCK = `zs-connect:${ADDR}`
  let fake: ReturnType<typeof fakeLocks>

  function hold(): () => void {
    let release!: () => void
    void fake.locks.request(LOCK, { mode: 'exclusive' }, () => {
      return new Promise<void>((resolve) => {
        release = resolve
      })
    })
    return () => release()
  }

  beforeEach(() => {
    vi.stubEnv('VITE_ZS_CONNECT', '1')
    fake = fakeLocks()
    Object.defineProperty(navigator, 'locks', { value: fake.locks, configurable: true })
    mockEnsureMbrDeposit.mockResolvedValue(false)
    mockReadAccountBalances.mockResolvedValue(SURPLUS_BALANCE)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    Reflect.deleteProperty(navigator, 'locks')
  })

  it('does nothing at all while an approval holds the lock', async () => {
    mockHasFunder.mockReturnValue(false)
    mockEnsureSessionFunded.mockResolvedValue({ state: 'noop' })
    const release = hold()

    mount()
    await flush()
    await flush(POLL_INTERVAL_MS)

    expect(mockEnsureSessionFunded).not.toHaveBeenCalled()
    expect(mockReadAccountBalances).not.toHaveBeenCalled()
    expect(mockEnsureMbrDeposit).not.toHaveBeenCalled()
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()
    // The body never started, so the swap state is not this tick's to reset.
    expect(mockSetAutoswapState).not.toHaveBeenCalled()
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    release()
  })

  it('asks for the lock named for this account, without waiting for it', async () => {
    mount()
    await flush()

    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0].name).toBe(LOCK)
    expect(fake.requests[0].options.ifAvailable).toBe(true)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })

  it('ticks again once the approval lets go', async () => {
    const release = hold()
    mount()
    await flush()
    expect(mockConvertAlgoToUsdc).not.toHaveBeenCalled()

    release()
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })

  it('still re-ticks at once after a pool deposit', async () => {
    mockEnsureMbrDeposit.mockResolvedValueOnce(true).mockResolvedValue(false)
    mockReadAccountBalances
      .mockResolvedValueOnce(SURPLUS_BALANCE)
      .mockResolvedValue(SETTLED_BALANCE)

    mount()
    await flush()

    expect(mockReadAccountBalances).toHaveBeenCalledTimes(2)
  })

  // An approval that starts while a sweep is running must not read balances
  // the sweep is about to change.
  it('holds the lock for as long as its body runs', async () => {
    let finishSwap!: () => void
    mockConvertAlgoToUsdc.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSwap = () => resolve({ algoMicroalgos: 0n, usdcBaseUnits: 0n })
        }),
    )
    mount()
    await flush()
    expect(fake.held.has(LOCK)).toBe(true)

    let approving = false
    void fake.locks.request(LOCK, { mode: 'exclusive' }, async () => {
      approving = true
    })
    await flush()
    expect(approving).toBe(false)

    finishSwap()
    await flush()
    expect(approving).toBe(true)
  })

  // The deadline frees the watcher to tick again; it must not free the lock
  // while the request it gave up on could still land.
  it('keeps the lock past the tick deadline while a hung body is still running', async () => {
    mockConvertAlgoToUsdc.mockImplementation(() => new Promise(() => {}))
    mount()
    await flush()
    await flush(TICK_DEADLINE_MS)

    expect(fake.held.has(LOCK)).toBe(true)
    // And so the next tick, which finds the lock taken, starts nothing new.
    await flush(POLL_INTERVAL_MS)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
  })

  it('counts a failing sweep toward the stall as before', async () => {
    mockConvertAlgoToUsdc.mockRejectedValue(new Error('router down'))
    mount()
    await flush()
    await flush(POLL_INTERVAL_MS)

    expect(getSwapAvailability()).toMatchObject({ kind: 'unavailable', reason: 'stalled' })
    expect(fake.held.size).toBe(0)
  })

  it('takes no lock in a build without the flag, even while one is held', async () => {
    vi.stubEnv('VITE_ZS_CONNECT', '')
    const release = hold()
    const before = fake.requests.length

    mount()
    await flush()

    expect(fake.requests).toHaveLength(before)
    expect(mockConvertAlgoToUsdc).toHaveBeenCalledTimes(1)
    release()
  })
})
