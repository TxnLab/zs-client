import { afterEach, describe, expect, it } from 'vitest'

import {
  clearSwapStall,
  getForwardSwapCompletions,
  getSwapAvailability,
  isAutoswapSuspended,
  markSwapUnavailable,
  recordSwapFailure,
  recordSwapSuccess,
  resetSwapAvailabilityForTests,
  resumeAutoswap,
  STALL_MIN_ELAPSED_MS,
  STALL_MIN_FAILURES,
  suspendAutoswap,
} from './autoswap-bus'

/**
 * The stall threshold, in isolation from the watcher that feeds it.
 *
 * `now` is injected rather than faked at the timer level: the tracker is a pure
 * function of (failure count, elapsed), so passing timestamps directly says what
 * each case is actually testing.
 */

const T0 = 1_700_000_000_000
const LATER = T0 + STALL_MIN_ELAPSED_MS

afterEach(() => {
  resetSwapAvailabilityForTests()
})

describe('autoswap stall threshold', () => {
  it('stays available below the failure floor, however long it has been failing', () => {
    // One failure, however old, is a blip and not a pattern. Two separately
    // timed failures is the bar.
    const outcome = recordSwapFailure('algo-to-usdc', T0)

    expect(outcome.consecutiveFailures).toBe(1)
    expect(outcome.stalled).toBe(false)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
  })

  it('stays available below the time floor, however many failures', () => {
    // Failures arriving with no real time between them are a burst, not a
    // stall — nothing has actually been retried across meaningful time.
    recordSwapFailure('algo-to-usdc', T0)
    recordSwapFailure('algo-to-usdc', T0 + 10)
    const outcome = recordSwapFailure('algo-to-usdc', T0 + 25)

    expect(outcome.consecutiveFailures).toBe(3)
    expect(outcome.stalled).toBe(false)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
  })

  it('stalls once both floors are met, carrying the run for diagnostics', () => {
    recordSwapFailure('algo-to-usdc', T0)
    const outcome = recordSwapFailure('algo-to-usdc', LATER)

    expect(outcome).toEqual({
      consecutiveFailures: STALL_MIN_FAILURES,
      elapsedMs: STALL_MIN_ELAPSED_MS,
      stalled: true,
      transitioned: true,
    })
    expect(getSwapAvailability()).toEqual({
      kind: 'unavailable',
      reason: 'stalled',
      direction: 'algo-to-usdc',
      consecutiveFailures: STALL_MIN_FAILURES,
      // The run's FIRST failure, not the one that crossed the threshold.
      firstFailureAt: T0,
    })
  })

  it('reports the transition only once, but keeps the count current', () => {
    recordSwapFailure('algo-to-usdc', T0)
    recordSwapFailure('algo-to-usdc', LATER)

    const outcome = recordSwapFailure('algo-to-usdc', LATER + 30_000)
    expect(outcome.transitioned).toBe(false)
    expect(outcome.consecutiveFailures).toBe(3)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled', consecutiveFailures: 3 })
  })

  it('reports a transition when an existing stall changes direction', () => {
    // Direction is part of the identity of the announced state, not just the
    // reason. Comparing reason alone would publish the new direction while
    // silently dropping its `autoswap:stalled` breadcrumb.
    recordSwapFailure('algo-to-usdc', T0)
    recordSwapFailure('algo-to-usdc', LATER)
    expect(getSwapAvailability()).toMatchObject({ direction: 'algo-to-usdc' })

    recordSwapFailure('usdc-to-algo', LATER)
    const outcome = recordSwapFailure('usdc-to-algo', LATER + STALL_MIN_ELAPSED_MS)

    expect(outcome.transitioned).toBe(true)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled', direction: 'usdc-to-algo' })
  })

  it('tracks the two directions as separate runs', () => {
    // A failing reverse refill must not push the forward path over the line —
    // they are different operations against different balances. A forward
    // failure interleaves here and contributes nothing to the reverse run: the
    // reverse crosses on its own second failure, timed from its own first.
    const reverseStart = T0 + 10_000
    recordSwapFailure('algo-to-usdc', T0)
    recordSwapFailure('usdc-to-algo', reverseStart)
    recordSwapFailure('algo-to-usdc', T0 + 15_000)
    const outcome = recordSwapFailure('usdc-to-algo', reverseStart + STALL_MIN_ELAPSED_MS)

    expect(outcome.consecutiveFailures).toBe(STALL_MIN_FAILURES)
    expect(getSwapAvailability()).toMatchObject({
      reason: 'stalled',
      direction: 'usdc-to-algo',
      firstFailureAt: reverseStart,
    })
  })
})

describe('autoswap stall recovery', () => {
  function stall(direction: 'algo-to-usdc' | 'usdc-to-algo' = 'algo-to-usdc') {
    recordSwapFailure(direction, T0)
    recordSwapFailure(direction, LATER)
  }

  it('clears the stall and the run on a successful swap', () => {
    stall()
    expect(recordSwapSuccess('algo-to-usdc')).toBe(true)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })

    // The run reset too: the next failure starts counting from one, so a single
    // post-recovery blip can't instantly re-stall.
    const outcome = recordSwapFailure('algo-to-usdc', LATER + 1_000)
    expect(outcome.consecutiveFailures).toBe(1)
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
  })

  it('does not let a reverse success clear a forward stall', () => {
    stall('algo-to-usdc')
    expect(recordSwapSuccess('usdc-to-algo')).toBe(false)
    expect(getSwapAvailability()).toMatchObject({ reason: 'stalled', direction: 'algo-to-usdc' })
  })

  it('clears the stall when there is nothing left to sweep', () => {
    stall()
    expect(clearSwapStall()).toBe('algo-to-usdc')
    expect(getSwapAvailability()).toEqual({ kind: 'available' })
    // Idempotent — a quiet tick after recovery reports nothing to journal.
    expect(clearSwapStall()).toBeNull()
  })

  it('reports which direction it cleared, not just that it cleared one', () => {
    // The caller journals the recovery against this. Assuming the forward path
    // would mislabel every reverse-path recovery in the breadcrumb trail.
    stall('usdc-to-algo')
    expect(clearSwapStall()).toBe('usdc-to-algo')
  })

  it('leaves a router rejection alone when a tick finds nothing to sweep', () => {
    markSwapUnavailable(429)
    expect(clearSwapStall()).toBeNull()
    expect(getSwapAvailability()).toEqual({
      kind: 'unavailable',
      reason: 'router-rejected',
      status: 429,
    })
  })
})

describe('autoswap availability precedence', () => {
  it('never lets a stall overwrite a router rejection', () => {
    markSwapUnavailable(403)
    const outcome = recordSwapFailure('algo-to-usdc', T0)
    recordSwapFailure('algo-to-usdc', LATER)

    expect(outcome.transitioned).toBe(false)
    expect(getSwapAvailability()).toEqual({
      kind: 'unavailable',
      reason: 'router-rejected',
      status: 403,
    })
  })

  it('lets a rejection overwrite a stall', () => {
    // The rejection is the authoritative, non-recoverable diagnosis; the stall
    // is the fallback for everything we can't name.
    recordSwapFailure('algo-to-usdc', T0)
    recordSwapFailure('algo-to-usdc', LATER)
    markSwapUnavailable(401)

    expect(getSwapAvailability()).toEqual({
      kind: 'unavailable',
      reason: 'router-rejected',
      status: 401,
    })
  })

  it('keeps the first rejection when a second one arrives', () => {
    markSwapUnavailable(401)
    markSwapUnavailable(429)
    expect(getSwapAvailability()).toMatchObject({ status: 401 })
  })
})

describe('forward swap completions', () => {
  it('counts only conversions that actually resolved, forward only', () => {
    expect(getForwardSwapCompletions()).toBe(0)

    // A failed attempt is not a completion — this is the whole point: the
    // success screens latch off this counter, and a failing swap used to make
    // them claim the ALGO had been converted.
    recordSwapFailure('algo-to-usdc', T0)
    expect(getForwardSwapCompletions()).toBe(0)

    recordSwapSuccess('usdc-to-algo')
    expect(getForwardSwapCompletions()).toBe(0)

    recordSwapSuccess('algo-to-usdc')
    recordSwapSuccess('algo-to-usdc')
    expect(getForwardSwapCompletions()).toBe(2)
  })
})

describe('autoswap suspension', () => {
  it('is not suspended by default', () => {
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('suspends and resumes', () => {
    suspendAutoswap()
    expect(isAutoswapSuspended()).toBe(true)
    resumeAutoswap()
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('needs one resume per suspend — a nested hold cannot be released early', () => {
    // Why a depth counter rather than a boolean: the close-out holds the
    // suspension across phase A, phase B and the result screen, so an
    // overlapping holder must not un-park the watcher underneath it.
    suspendAutoswap()
    suspendAutoswap()
    resumeAutoswap()
    expect(isAutoswapSuspended()).toBe(true)
    resumeAutoswap()
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('clamps at zero, so an unbalanced resume cannot wedge the watcher off', () => {
    resumeAutoswap()
    resumeAutoswap()
    expect(isAutoswapSuspended()).toBe(false)
    // Had the depth gone negative, this single suspend would not take effect.
    suspendAutoswap()
    expect(isAutoswapSuspended()).toBe(true)
  })

  it('is cleared by the test reset — the module singleton outlives clearAllMocks', () => {
    suspendAutoswap()
    resetSwapAvailabilityForTests()
    expect(isAutoswapSuspended()).toBe(false)
  })
})
