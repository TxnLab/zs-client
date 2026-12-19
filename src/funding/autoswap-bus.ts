import type { ConvertStage } from './convert'

export type AutoswapDirection = 'algo-to-usdc' | 'usdc-to-algo'

export type AutoswapState =
  | { kind: 'idle' }
  | { kind: 'swapping'; direction: AutoswapDirection; stage: ConvertStage }

let current: AutoswapState = { kind: 'idle' }
const listeners = new Set<(s: AutoswapState) => void>()

export function getAutoswapState(): AutoswapState {
  return current
}

export function setAutoswapState(next: AutoswapState): void {
  current = next
  for (const l of listeners) l(next)
}

export function subscribeAutoswap(fn: (s: AutoswapState) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

// ── Swap availability ────────────────────────────────────────────────────────
//
// Whether ALGO↔USDC conversion works at all right now, as distinct from the
// transient state above. Two arms, deliberately different in finality:
//
//   - `router-rejected` — the router refused this bundle's API key. The static
//     IPFS build reaches the Haystack Router directly with a free shared key
//     (src/funding/router-client.ts); if that key is ever rate-limited or
//     revoked the swap stops working and — because a published CID is
//     immutable — cannot be patched. One-way and session-scoped: a reload
//     clears it, which is the only retry cadence an immutable bundle has, and
//     is the right one for a 429 that may have passed by the next visit.
//
//   - `stalled` — swap ATTEMPTS keep throwing, for any reason (router 5xx,
//     network failure, quote drift, slippage, key trouble). Not cause-specific
//     and not build-specific: a flattened server-fn error on Vercel counts like
//     any other, which is exactly why this arm covers the deployment the
//     rejection latch cannot reach. Recoverable — it clears itself on the next
//     successful swap, or when there is nothing left to sweep.
//
// Precedence: `router-rejected` is authoritative. A stall never overwrites it;
// a rejection may overwrite a stall.

export type SwapAvailability =
  | { kind: 'available' }
  | { kind: 'unavailable'; reason: 'router-rejected'; status: number }
  | {
      kind: 'unavailable'
      reason: 'stalled'
      direction: AutoswapDirection
      consecutiveFailures: number
      /** Epoch ms of the failure run's FIRST failure, not the latest one. */
      firstFailureAt: number
    }

/** The unavailable arm, for surfaces that only render once it's latched. The
 * `reason` discriminant is what the UI switches on — each variant is a copy
 * branch rather than a new component. */
export type SwapUnavailable = Extract<SwapAvailability, { kind: 'unavailable' }>

let availability: SwapAvailability = { kind: 'available' }
const availabilityListeners = new Set<(s: SwapAvailability) => void>()

function publishAvailability(next: SwapAvailability): void {
  availability = next
  for (const l of availabilityListeners) l(next)
}

export function getSwapAvailability(): SwapAvailability {
  return availability
}

/**
 * Latch the swap off after the router refused this bundle's API key
 * (401/403/429). Idempotent among rejections — the first one wins — but it DOES
 * overwrite a stall: a rejection is the authoritative, non-recoverable
 * diagnosis, and the stall is the fallback for everything we can't name.
 */
export function markSwapUnavailable(status: number): void {
  if (availability.kind === 'unavailable' && availability.reason === 'router-rejected') return
  publishAvailability({ kind: 'unavailable', reason: 'router-rejected', status })
}

export function subscribeSwapAvailability(fn: (s: SwapAvailability) => void): () => void {
  availabilityListeners.add(fn)
  return () => {
    availabilityListeners.delete(fn)
  }
}

// ── Stall tracking ───────────────────────────────────────────────────────────
//
// A hybrid threshold, both floors required.
//
// Calibrated against the measured happy path: quote → execute → on-chain
// confirmation is ~8s (two router round trips plus an atomic group). Both
// Algorand and the Haystack Router are fast, so evidence of trouble accrues
// fast too.
//
// What each floor is actually for:
//   - COUNT (2) — one failure is a blip; two separately-timed failures are a
//     pattern. That is the whole job, which is why it is 2 and not more.
//   - TIME (20s) — stops N failures arriving with no real time between them
//     from looking like a pattern. Given the real cadences (5s onboarding
//     kicks, 30s watcher interval) the fastest realistic accrual is ~5s apart,
//     so this floor does genuine work up to ~20s and is pure padding above it.
//
// Note what the time floor is NOT for: it never protects a slow-but-working
// swap, because an in-flight attempt accrues nothing. The run only advances
// when an attempt THROWS, and while one is in flight `inFlight` blocks every
// subsequent tick. So 20s here means "20s spanning at least two attempts that
// each already failed" — ~2.5× the happy path, and conclusive.
//
// False alarms stay cheap either way: the state is recoverable and the copy
// says "taking longer than expected", not "broken".

export const STALL_MIN_FAILURES = 2
export const STALL_MIN_ELAPSED_MS = 20_000

/** One failure run per direction, so a reverse-path (USDC→ALGO refill) failure
 * can never push the forward path over the threshold, or vice versa. */
const failureRuns = new Map<AutoswapDirection, { count: number; firstFailureAt: number }>()

export interface SwapFailureOutcome {
  consecutiveFailures: number
  /** ms between the run's first failure and this one. */
  elapsedMs: number
  /** Both floors met (whether or not the availability state reflects it — a
   * `router-rejected` latch outranks it). */
  stalled: boolean
  /** This call is what flipped availability to `stalled`, or moved an existing
   * stall to a different direction. Journal on this, not on `stalled`, or every
   * subsequent failure re-announces the transition. */
  transitioned: boolean
}

/**
 * Record one failed swap ATTEMPT. Ticks that early-returned without attempting
 * a conversion must not call this — the threshold counts attempts, not ticks.
 *
 * `now` is injectable so the threshold is unit-testable without touching the
 * caller's clock.
 */
export function recordSwapFailure(
  direction: AutoswapDirection,
  now: number = Date.now(),
): SwapFailureOutcome {
  const run = failureRuns.get(direction)
  const next = run
    ? { count: run.count + 1, firstFailureAt: run.firstFailureAt }
    : { count: 1, firstFailureAt: now }
  failureRuns.set(direction, next)

  const elapsedMs = now - next.firstFailureAt
  const stalled = next.count >= STALL_MIN_FAILURES && elapsedMs >= STALL_MIN_ELAPSED_MS

  // The authoritative arm wins: never downgrade a rejection to a stall.
  if (
    !stalled ||
    (availability.kind === 'unavailable' && availability.reason === 'router-rejected')
  ) {
    return { consecutiveFailures: next.count, elapsedMs, stalled, transitioned: false }
  }

  // Direction is part of the identity of the state being announced, not just
  // its reason: a stall that moves from one direction to the other is a new
  // transition and must journal one, or the breadcrumb trail silently loses it.
  const transitioned = !(
    availability.kind === 'unavailable' &&
    availability.reason === 'stalled' &&
    availability.direction === direction
  )
  publishAvailability({
    kind: 'unavailable',
    reason: 'stalled',
    direction,
    consecutiveFailures: next.count,
    firstFailureAt: next.firstFailureAt,
  })
  return { consecutiveFailures: next.count, elapsedMs, stalled, transitioned }
}

/**
 * A conversion resolved. Clears that direction's failure run and, if the stall
 * on display was this direction's, returns availability to `available`.
 * Returns true when it recovered a stall (the caller journals that).
 */
export function recordSwapSuccess(direction: AutoswapDirection): boolean {
  failureRuns.delete(direction)
  if (direction === 'algo-to-usdc') {
    forwardCompletions += 1
    for (const l of completionListeners) l()
  }
  if (
    availability.kind === 'unavailable' &&
    availability.reason === 'stalled' &&
    availability.direction === direction
  ) {
    publishAvailability({ kind: 'available' })
    return true
  }
  return false
}

/**
 * Nothing to swap this tick — the user withdrew, or state moved on. Any stall
 * is moot, so clear it (and every run). Never touches a `router-rejected`
 * latch.
 *
 * Returns the direction of the stall it cleared, or null if there was none, so
 * the caller can journal the recovery against the direction that was actually
 * stalled rather than assuming the forward path.
 */
export function clearSwapStall(): AutoswapDirection | null {
  failureRuns.clear()
  if (availability.kind === 'unavailable' && availability.reason === 'stalled') {
    const cleared = availability.direction
    publishAvailability({ kind: 'available' })
    return cleared
  }
  return null
}

// ── Forward-conversion completions ───────────────────────────────────────────
//
// A monotonic count of ALGO→USDC conversions that ACTUALLY resolved this page
// load. The success screens latch "we saw a conversion" off this rather than
// off the balance path or the transient bus state — both of those also read
// true during an attempt that then throws, which is how a user who rescued a
// stalled deposit with USDC came to be told "Your ALGO was swapped to USDC".
// A counter rather than a timestamp so a consumer can snapshot a baseline and
// detect a completion SINCE it started watching, without clock math.

let forwardCompletions = 0
const completionListeners = new Set<() => void>()

export function getForwardSwapCompletions(): number {
  return forwardCompletions
}

export function subscribeForwardSwapCompletions(fn: () => void): () => void {
  completionListeners.add(fn)
  return () => {
    completionListeners.delete(fn)
  }
}

/** Test-only: clear the latch, the failure runs and the completion count. The
 * module singletons outlive `vi.clearAllMocks`. */
export function resetSwapAvailabilityForTests(): void {
  availability = { kind: 'available' }
  failureRuns.clear()
  forwardCompletions = 0
  suspendDepth = 0
}

// ── Suspension ───────────────────────────────────────────────────────────────
//
// A hard, temporary "do nothing at all" gate on the watcher, distinct from the
// availability arms above: those describe whether CONVERSION works, this one
// parks the whole tick — including the self-funding opt-in phase, which is
// on-chain and otherwise runs regardless of availability.
//
// Motivating case: the local-dev account close-out (src/chat/dev/
// close-test-account-dialog.tsx) refunds the escrow deposit and then closes the
// account. `ensureMbrDeposit` runs on every surplus tick, so an unsuspended
// watcher would re-fund the pool seconds after the refund and re-strand the
// ALGO — and after the close it would be transacting against an account that no
// longer exists. A caller holds the suspension across the whole operation.
//
// A DEPTH COUNTER, not a boolean: the hold can outlive a single async call and
// overlapping holders must not release each other early. `resumeAutoswap`
// clamps at zero so an unbalanced release can't leave the depth negative and
// wedge the watcher off.

let suspendDepth = 0

/** Park the watcher. Every call must be paired with a `resumeAutoswap()`. */
export function suspendAutoswap(): void {
  suspendDepth += 1
}

/** Release one hold. Clamped at zero — a double-release is a no-op. */
export function resumeAutoswap(): void {
  if (suspendDepth > 0) suspendDepth -= 1
}

export function isAutoswapSuspended(): boolean {
  return suspendDepth > 0
}

// ── Kick channel ─────────────────────────────────────────────────────────────
//
// The autoswap watcher (useAutoswap) polls on a deliberately-slow 30s cadence.
// That's fine in the background, but during onboarding the "Converting to
// dollars…" screen is gated on the watcher actually running the swap — so a
// deposit that lands just after a tick can wait up to 30s before the swap even
// starts. `requestAutoswapTick()` lets a fast deposit detector (the onboarding
// poller) nudge the watcher to run immediately; the watcher's own `inFlight`
// guard makes a redundant kick a safe no-op.

const kickListeners = new Set<() => void>()

/** Ask the mounted autoswap watcher to run a tick now, off its 30s cadence. */
export function requestAutoswapTick(): void {
  for (const l of kickListeners) l()
}

export function subscribeAutoswapKick(fn: () => void): () => void {
  kickListeners.add(fn)
  return () => {
    kickListeners.delete(fn)
  }
}
