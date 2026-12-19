/**
 * Animate a number from `from` (default 0) → target with a rAF loop, writing the
 * formatted value straight to a DOM node's textContent (so React doesn't
 * re-render every frame). Returns a ref to attach to a stable element.
 *
 * - Respects `prefers-reduced-motion: reduce` (lands on the final value).
 * - A `setTimeout` completion fallback guarantees the final value lands even
 *   if rAF is throttled (background tab).
 * - `from` lets a top-up count up from the prior balance (e.g. $17.72 → $42.72)
 *   rather than from $0; onboarding's first-fund omits it (0 → target).
 * - Plays exactly once, latched on COMPLETION (not on start): dev double-invokes
 *   effects (mount→cleanup→mount), and a start-latch would let the torn-down
 *   first run trip the guard so the real run jumps straight to the final value.
 *   Latching on completion lets the cancelled first run be a no-op and the
 *   second run actually animate, while still ignoring later incidental target
 *   changes (e.g. a balance refetch on the funded screen) once settled.
 */
import { useEffect, useRef } from 'react'

export function useCountUp(
  target: number,
  {
    from = 0,
    durationMs = 900,
    format = (n: number) => n.toFixed(2),
    enabled = true,
  }: {
    from?: number
    durationMs?: number
    format?: (n: number) => string
    enabled?: boolean
  } = {},
) {
  const ref = useRef<HTMLSpanElement | null>(null)
  // Keep the formatter in a ref so passing it inline (a fresh function each
  // render) doesn't re-trigger the effect and restart the animation.
  const formatRef = useRef(format)
  formatRef.current = format
  // Latched true once an animation FINISHES (or lands instantly). A later effect
  // run then just writes the final value instead of replaying — this ignores
  // incidental target changes (a balance refetch) after settling, and is
  // resilient to the dev mount→cleanup→mount double-invoke (the cancelled first
  // run never sets it, so the second run animates for real).
  const completedRef = useRef(false)

  useEffect(() => {
    const node = ref.current
    if (!node) return
    const fmt = formatRef.current

    const reduce =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    // Already settled, or nothing to animate (disabled, reduced motion, no rAF,
    // or target not above the start) — land the final value. Only latch as
    // "completed" when we actually finish here (enabled), so a disabled render
    // doesn't permanently suppress a later real play.
    if (
      completedRef.current ||
      !enabled ||
      reduce ||
      durationMs <= 0 ||
      target <= from ||
      typeof requestAnimationFrame !== 'function'
    ) {
      node.textContent = fmt(target)
      if (enabled) completedRef.current = true
      return
    }

    // Don't pre-write fmt(from) here: the JSX already renders the target, and
    // the first rAF frame writes ≈from. Overwriting synchronously would strand
    // the value at `from` if rAF never advances (e.g. fake timers in tests,
    // throttled background tab) — the setTimeout fallback lands the target.
    let raf = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs)
      const eased = 1 - Math.pow(1 - t, 3) // easeOutCubic
      node.textContent = fmt(from + (target - from) * eased)
      if (t < 1) {
        raf = requestAnimationFrame(tick)
      } else {
        completedRef.current = true
        node.textContent = fmt(target)
      }
    }
    raf = requestAnimationFrame(tick)
    const fallback = window.setTimeout(() => {
      if (!completedRef.current) {
        completedRef.current = true
        node.textContent = fmt(target)
      }
    }, durationMs + 400)

    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(fallback)
    }
  }, [target, from, durationMs, enabled])

  return ref
}
