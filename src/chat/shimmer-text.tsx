/* shimmer-text.tsx — in-flight / loading text indicator (pairs with shimmer.css)
 *
 * A single bright band sweeps across muted text to signal that a tool call (or
 * the model) is in flight. The geometry — gradient tile width + animation
 * duration — is computed per element in PIXELS so the band width and sweep
 * speed look identical on any label length. A naive %-based sweep makes a short
 * label ("Thinking") use a narrower band that travels a shorter distance in the
 * same time, so short labels look slower and thinner than long ones; sizing in
 * px avoids that. A ResizeObserver keeps it correct as text/layout changes.
 *
 * Constants below were locked in during design review:
 *   V     = 260  crest velocity, px/second  (lower = slower sweep)
 *   BAND  = 60   half the bright-band width, px  (full band ~120px)
 *   DELAY = 2.4  off-screen rest between passes, seconds — the default for the
 *                `delaySec` prop, which short-lived labels lower so the crest
 *                arrives before they unmount (see ShimmerLabelProps).
 *
 * Exports:
 *   ShimmerLabel — the measured shimmer span (the primitive). Forwards any
 *     span props (data-testid, className, …); the shimmering text must sit
 *     directly on this element — `background-clip: text` does not paint nested
 *     children — so pass plain text/inline content as children.
 *   ShimmerText  — a convenience row: optional leading Lucide icon + a
 *     ShimmerLabel, with role="status" / aria-live for announcements. Use
 *     `trailing` for a steady (non-shimmering) sibling such as an elapsed
 *     counter, and `rowProps` to set attributes on the row itself.
 */

import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import './shimmer.css'

const V = 260 // px/second the crest travels
const BAND = 60 // px — half the bright band width
const DELAY = 2.4 // s — off-screen rest between passes

interface ShimmerLabelProps extends ComponentPropsWithoutRef<'span'> {
  /** Tint the band cyan (--zs-accent) — reserve for crypto/encrypt states. */
  cyan?: boolean
  /** Faint cyan bloom under the text. */
  glow?: boolean
  /** Monospace — for addresses / paths / costs. */
  mono?: boolean
  /**
   * Off-screen rest between passes, in seconds. Defaults to DELAY (2.4), the
   * value locked in during design review for in-flight states that persist.
   *
   * Lower it when the label is only on screen briefly: at the default, ~2.4s of
   * each ~3.1s cycle carries no crest, so a label that unmounts inside a second
   * can come and go without ever shimmering. 0 sweeps continuously.
   */
  delaySec?: number
}

export function ShimmerLabel({
  cyan,
  glow,
  mono,
  delaySec = DELAY,
  className,
  children,
  ...rest
}: ShimmerLabelProps) {
  const ref = useRef<HTMLSpanElement>(null)

  // Size the gradient tile + animation duration in px so the crest moves at a
  // constant velocity V regardless of label length, with a constant rest.
  //   E    = element width (px)
  //   tile = 2*(E + BAND) + delaySec*V   → gradient always fully covers the text
  //   dur  = (E + 2*BAND + delaySec*V) / V
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => {
      const E = el.offsetWidth
      if (!E) return
      const R = delaySec * V
      el.style.backgroundSize = `${(2 * (E + BAND) + R).toFixed(1)}px 100%`
      el.style.setProperty('--sh-dur', `${((E + 2 * BAND + R) / V).toFixed(3)}s`)
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [children, delaySec])

  return (
    <span
      ref={ref}
      className={cn('shimmer', cyan && 'cyan', glow && 'glow', mono && 'mono', className)}
      {...rest}
    >
      {children}
    </span>
  )
}

interface ShimmerTextProps extends ShimmerLabelProps {
  /** Optional leading Lucide icon (Search, Sparkles, Lock, …). */
  Icon?: LucideIcon
  /** Breathe the icon brightness in sync with the sweep. Off by default. */
  iconPulse?: boolean
  /** Class for the row wrapper (the label keeps `className`). */
  rowClassName?: string
  /** Attributes for the row wrapper (data-testid, aria-label, …). */
  rowProps?: ComponentPropsWithoutRef<'span'> & { [key: `data-${string}`]: string }
  /** Steady (non-shimmering) sibling after the label, e.g. an elapsed counter. */
  trailing?: ReactNode
}

export function ShimmerText({
  Icon,
  iconPulse,
  rowClassName,
  rowProps,
  trailing,
  ...labelProps
}: ShimmerTextProps) {
  return (
    <span
      className={cn('shimmer-row', iconPulse && 'icon-pulse', rowClassName)}
      role="status"
      aria-live="polite"
      {...rowProps}
    >
      {Icon && <Icon className="size-[1.05em]" aria-hidden="true" />}
      <ShimmerLabel {...labelProps} />
      {trailing}
    </span>
  )
}
