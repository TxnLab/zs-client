import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { Bell, CircleAlert, Info, Sparkles, TriangleAlert, X, type LucideIcon } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

/**
 * PeekingCard — a status/notice message that sits above the chat composer and
 * "peeks" up from behind the composer's top edge: it slides up to appear and
 * down (back behind the composer) to dismiss. Built for the ZeroSignal chat
 * surface; works in light and dark via theme tokens.
 *
 * Render it as a sibling INSIDE the composer's `position: relative` wrapper,
 * BEFORE the composer element, and give the composer a higher stacking context
 * (`relative z-…`) so the card tucks behind it.
 *
 * Variant color recipes follow the design spec exactly. The
 * per-variant child colors (icon, title, body, action, close-hover) are exposed
 * as `--peek-*` custom properties set on the container, so child elements read
 * them via `text-[var(--peek-…)]` and the recipes stay in one cva map.
 */

const peekingCardVariants = cva(
  // Geometry + slide state. The hidden transform is tied to the card's own
  // height minus the tuck already behind the composer, so it travels exactly
  // its visible band (no overshoot past the composer's lower edge).
  cn(
    'absolute inset-x-0 z-1 flex items-center gap-3 border px-4',
    'bottom-[calc(100%-var(--peek-tuck))]',
  ),
  {
    variants: {
      variant: {
        default:
          'bg-[color-mix(in_srgb,var(--card)_55%,var(--muted))] border-[var(--zs-line)] shadow-[0_4px_12px_rgba(0,0,0,0.08)] [--peek-icon:var(--muted-foreground)] [--peek-action:var(--zs-accent-soft)] [--peek-action-hover:oklch(from_var(--zs-accent-soft)_calc(l_+_0.08)_c_h)] [--peek-title:var(--foreground)] [--peek-body:var(--muted-foreground)]',
        accent:
          'bg-[color-mix(in_srgb,var(--card)_88%,var(--zs-accent)_12%)] border-[color-mix(in_srgb,var(--zs-accent)_40%,var(--zs-line))] shadow-[0_8px_26px_-12px_var(--zs-glow),0_4px_12px_rgba(0,0,0,0.08)] [--peek-icon:var(--zs-accent-soft)] [--peek-action:var(--zs-accent-soft)] [--peek-action-hover:oklch(from_var(--zs-accent-soft)_calc(l_+_0.08)_c_h)] [--peek-title:var(--foreground)] [--peek-body:var(--muted-foreground)]',
        warning:
          'bg-[color-mix(in_srgb,var(--card)_55%,var(--muted))] border-[var(--zs-line)] shadow-[0_4px_12px_rgba(0,0,0,0.08)] [--peek-icon:oklch(0.72_0.15_75)] [--peek-action:var(--muted-foreground)] [--peek-action-hover:var(--foreground)] [--peek-title:var(--foreground)] [--peek-body:var(--muted-foreground)]',
        caution:
          'bg-[color-mix(in_srgb,var(--card)_55%,var(--muted))] border-[var(--zs-line)] shadow-[0_4px_12px_rgba(0,0,0,0.08)] [--peek-icon:var(--destructive)] [--peek-action:var(--muted-foreground)] [--peek-action-hover:var(--foreground)] [--peek-title:var(--foreground)] [--peek-body:var(--muted-foreground)]',
        solid:
          'bg-foreground border-transparent shadow-2xl [--peek-icon:var(--background)] [--peek-action:color-mix(in_srgb,var(--background)_70%,transparent)] [--peek-action-hover:var(--background)] [--peek-title:var(--background)] [--peek-body:color-mix(in_srgb,var(--background)_65%,transparent)] [--peek-close-hover:color-mix(in_srgb,var(--background)_14%,transparent)]',
      },
      seam: {
        peek: '[--peek-tuck:38px] rounded-[16px]',
        joined: '[--peek-tuck:8px] rounded-[16px_16px_0_0]',
      },
    },
    defaultVariants: {
      variant: 'default',
      seam: 'peek',
    },
  },
)

const VARIANT_ICON: Record<
  NonNullable<VariantProps<typeof peekingCardVariants>['variant']>,
  LucideIcon
> = {
  default: Info,
  accent: Sparkles,
  warning: TriangleAlert,
  caution: CircleAlert,
  solid: Bell,
}

// Tuck depth (px the card hides behind the composer). Kept in JS to compute the
// card's *visible* band height; the same values are set as `--peek-tuck` on the
// element via the seam cva variant for the CSS transform/padding.
const TUCK: Record<NonNullable<VariantProps<typeof peekingCardVariants>['seam']>, number> = {
  peek: 38,
  joined: 8,
}

const PEEK_EASE = 'var(--zs-ease, cubic-bezier(0.22, 0.61, 0.36, 1))'

// How long past the slide's own duration to wait before force-completing an
// exit. The handoff to the next notice is normally driven by the transform
// `transitionend`, but that event is NOT guaranteed to arrive: the card may not
// have painted its entry yet (no style change ⇒ no transition), the tab may be
// backgrounded, the transition may be interrupted, or the environment may have
// no animation engine at all (jsdom). Waiting on it alone wedged the channel
// permanently — `displayed` frozen on the outgoing notice with `open` false, so
// no later notice could ever take the slot. That is how a minimized onboarding
// flow lost its "Finish setup" card and left the account with no way back;
const EXIT_FALLBACK_SLACK_MS = 60

interface PeekingCardAction {
  label: string
  onClick: () => void
}

interface PeekingCardProps
  extends Omit<React.ComponentProps<'div'>, 'title'>, VariantProps<typeof peekingCardVariants> {
  /** Drives the enter/exit slide. */
  open: boolean
  title: React.ReactNode
  description?: React.ReactNode
  /** Optional inline text action (e.g. "Switch model"). */
  action?: PeekingCardAction
  /** Optional second inline text action, rendered to the LEFT of `action` so the
   * primary CTA stays nearest the close button. For cards that offer two real
   * ways out of a blocked state (e.g. "Use a free model" beside "Deposit"). */
  secondaryAction?: PeekingCardAction
  /** Shows the close (X) button. */
  dismissible?: boolean
  /** Shows the leading status icon. */
  showIcon?: boolean
  /** Override the variant's default status icon. The variant still sets the
   * icon *color*; this only swaps the glyph (e.g. a Wallet on an accent card). */
  icon?: LucideIcon
  /** Fired by the close button (and by the resulting slide-down). */
  onDismiss?: () => void
  /** Fired once the exit slide completes and the card unmounts. Lets a parent
   * (e.g. {@link PeekingCardChannel}) sequence one notice out before the next in. */
  onExited?: () => void
  /** Slide (transform) duration in ms. Default 460. */
  transformMs?: number
  /** Fade (opacity) duration in ms. Default 300. */
  opacityMs?: number
  /**
   * Reports the card's *visible* height (rendered height minus the tuck) so a
   * consumer can reserve space above the composer for the card to grow into —
   * it's absolutely positioned and out of flow. Reports `0` while hidden. Pass
   * a stable callback (e.g. a `useState` setter).
   */
  onVisibleHeightChange?: (height: number) => void
}

/** The card's inline text action. Extracted so the primary and secondary
 *  actions are the same control by construction, not by copied classnames. */
function ActionButton({ action }: { action: PeekingCardAction }) {
  return (
    <button
      type="button"
      onClick={action.onClick}
      className="cursor-pointer rounded-sm px-1.5 py-1 text-[13px] leading-[1.2] font-medium text-(--peek-action) underline underline-offset-2 transition-colors outline-none hover:text-(--peek-action-hover) focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      {action.label}
    </button>
  )
}

function usePrefersReducedMotion() {
  const [reduced, setReduced] = React.useState(false)
  React.useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setReduced(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])
  return reduced
}

function PeekingCard({
  className,
  variant = 'default',
  seam = 'peek',
  open,
  title,
  description,
  action,
  secondaryAction,
  dismissible = true,
  showIcon = true,
  icon,
  onDismiss,
  onExited,
  transformMs = 460,
  opacityMs = 300,
  onVisibleHeightChange,
  role,
  style,
  ...props
}: PeekingCardProps) {
  const reduced = usePrefersReducedMotion()
  const cardRef = React.useRef<HTMLDivElement | null>(null)
  // `mounted` keeps the element in the DOM through the exit slide; `shown`
  // drives the visible/hidden end-state. `shown` starts false even when open so
  // a freshly-mounted card animates in from the hidden state (the effect flips
  // it true a frame later) — otherwise a first entrance would appear abruptly.
  const [mounted, setMounted] = React.useState(open)
  const [shown, setShown] = React.useState(false)
  // Mirrors `shown` for the exit branch, which needs to know whether the entry
  // ever painted without re-running the effect on every `shown` change.
  const shownRef = React.useRef(shown)
  shownRef.current = shown

  React.useEffect(() => {
    if (open) {
      setMounted(true)
      if (reduced) {
        setShown(true)
        return
      }
      // Double rAF: let the hidden end-state paint before flipping to shown.
      // BOTH handles are tracked — cancelling only the outer one let a
      // superseded entry still land `setShown(true)` after an exit had been
      // requested, stranding the card visible with stale content.
      let inner = 0
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setShown(true))
      })
      return () => {
        cancelAnimationFrame(outer)
        if (inner) cancelAnimationFrame(inner)
      }
    }
    setShown(false)
    // The entry never painted, so the transform is already at its hidden value:
    // there is nothing to animate and no `transitionend` to wait for. Leave now
    // rather than holding the slot.
    if (reduced || !shownRef.current) {
      setMounted(false)
      return
    }
    // Belt and braces for the animated exit: `onTransitionEnd` below is the
    // fast path, this guarantees the exit completes even when it never fires.
    const fallback = window.setTimeout(
      () => setMounted(false),
      transformMs + EXIT_FALLBACK_SLACK_MS,
    )
    return () => window.clearTimeout(fallback)
  }, [open, reduced, transformMs])

  // Report the visible band height (rendered height minus the tuck) so the
  // composer can reserve space for the card; report 0 whenever it's hidden.
  React.useEffect(() => {
    if (!onVisibleHeightChange) return
    const el = cardRef.current
    if (!el || !shown) {
      onVisibleHeightChange(0)
      return
    }
    const tuck = TUCK[seam ?? 'peek']
    const report = () => onVisibleHeightChange(Math.max(0, el.offsetHeight - tuck))
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [shown, seam, onVisibleHeightChange])

  // Release the reserved space if the card unmounts while still open.
  React.useEffect(() => () => onVisibleHeightChange?.(0), [onVisibleHeightChange])

  // Fire onExited exactly when the card leaves the DOM (mounted true→false),
  // covering both the animated path (onTransitionEnd) and the reduced-motion
  // path (immediate). The channel uses this to bring in the next notice.
  const wasMounted = React.useRef(mounted)
  React.useEffect(() => {
    if (wasMounted.current && !mounted) onExited?.()
    wasMounted.current = mounted
  }, [mounted, onExited])

  if (!mounted) return null

  const Icon = icon ?? VARIANT_ICON[variant ?? 'default']
  const resolvedRole = role ?? (variant === 'caution' ? 'alert' : 'status')
  const pad = description
    ? 'pt-2.5 pb-[calc(var(--peek-tuck)+8px)]'
    : 'pt-[9px] pb-[calc(var(--peek-tuck)+7px)]'

  return (
    <div
      ref={cardRef}
      data-slot="peeking-card"
      data-open={shown}
      role={resolvedRole}
      className={cn(peekingCardVariants({ variant, seam }), pad, className)}
      style={{
        // Slide via the `transform` property directly (as the prototype does)
        // rather than Tailwind translate utilities, so the transition reliably
        // animates the same property it targets. `100%` is the card's own
        // height; subtract the tuck so it travels exactly its visible band.
        transform: shown ? 'translateY(0)' : 'translateY(calc(100% - var(--peek-tuck)))',
        opacity: shown ? 1 : 0,
        pointerEvents: shown ? 'auto' : 'none',
        transition: reduced
          ? 'none'
          : `transform ${transformMs}ms ${PEEK_EASE}, opacity ${opacityMs}ms ${PEEK_EASE}`,
        ...style,
      }}
      onTransitionEnd={(e) => {
        // Descendant transitions bubble, and the ghost close Button carries
        // `transition-all` plus an active-press translate — so an unfiltered
        // `transform` match could unmount the card out from under a press.
        if (e.target !== cardRef.current) return
        if (e.propertyName === 'transform' && !open) setMounted(false)
      }}
      {...props}
    >
      {showIcon ? (
        <span aria-hidden className="grid size-5 shrink-0 place-items-center text-(--peek-icon)">
          <Icon strokeWidth={1.75} className="size-[19px]" />
        </span>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <div className="text-sm leading-[1.35] font-semibold tracking-[-0.005em] text-(--peek-title)">
          {title}
        </div>
        {description ? (
          <div className="text-[13px] leading-[1.45] text-(--peek-body)">{description}</div>
        ) : null}
      </div>

      <div className="flex min-h-6 shrink-0 items-center gap-1.5">
        {secondaryAction ? <ActionButton action={secondaryAction} /> : null}
        {action ? <ActionButton action={action} /> : null}
        {dismissible ? (
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label="Dismiss"
            onClick={onDismiss}
            className={cn(
              // Keep the modal-parity 32px button (hit target + hover circle)
              // but collapse its layout box to 24px (`-my-1`) so it bleeds into
              // the padding instead of dictating the strip height.
              '-my-1 text-(--peek-title)',
              // Resting icon color tracks the variant; non-solid variants keep
              // the ghost Button's native `hover:bg-muted` wash so the affordance
              // matches every dialog/sheet close. `solid` overrides it because
              // `muted` is illegible on its inverted surface.
              variant === 'solid' &&
                'hover:bg-(--peek-close-hover) hover:text-(--peek-title) dark:hover:bg-(--peek-close-hover)',
            )}
          >
            <X />
          </Button>
        ) : null}
      </div>
    </div>
  )
}

/**
 * A single resolved notice for the {@link PeekingCardChannel}. `id` must be
 * stable per logical notice so the channel can tell "same notice, refreshed
 * content" from "a different notice" (which triggers a slide handoff).
 */
interface PeekingCardNotice {
  id: string
  variant?: PeekingCardProps['variant']
  seam?: PeekingCardProps['seam']
  dismissible?: boolean
  showIcon?: boolean
  /** Override the variant's default glyph (variant still sets the color). */
  icon?: LucideIcon
  title: React.ReactNode
  description?: React.ReactNode
  action?: PeekingCardAction
  /** Second inline action, rendered left of `action`. See PeekingCardProps. */
  secondaryAction?: PeekingCardAction
  role?: React.AriaRole
  /** Forwarded to the rendered card as `data-testid`. */
  testId?: string
}

interface PeekingCardChannelProps {
  /** The single notice that should occupy the slot, or null for none. The
   * parent resolves this from all active notices (priority + dismissal). */
  notice: PeekingCardNotice | null
  /** Fired with the notice id when its close button is pressed. */
  onDismiss?: (id: string) => void
  onVisibleHeightChange?: (height: number) => void
  /** Slide duration for the first entrance / final exit (graceful). Default 460. */
  enterMs?: number
  /** Slide duration when handing off from one notice to another (snappier). Default 300. */
  swapMs?: number
}

/**
 * Single-slot notice channel. Renders at most one {@link PeekingCard} at a time
 * and animates the handoff when `notice` changes: the current card slides down,
 * and once it's gone the next slides up. Dismissing the top (or a higher-
 * priority notice arriving) is just a `notice` change — the parent decides which
 * notice wins; the channel only sequences the motion.
 */
function PeekingCardChannel({
  notice,
  onDismiss,
  onVisibleHeightChange,
  enterMs = 460,
  swapMs = 300,
}: PeekingCardChannelProps) {
  // `displayed` is the notice currently in the DOM; it lags `notice` during an
  // exit so the outgoing card keeps its own content while sliding down.
  const [displayed, setDisplayed] = React.useState<PeekingCardNotice | null>(notice)
  const [open, setOpen] = React.useState(Boolean(notice))
  // `fast` = the active transition is a notice-to-notice handoff (use swapMs);
  // first entrance and final exit stay graceful (enterMs).
  const [fast, setFast] = React.useState(false)
  const noticeRef = React.useRef(notice)
  noticeRef.current = notice

  React.useEffect(() => {
    if (!displayed) {
      if (notice) {
        setFast(false)
        setDisplayed(notice)
        setOpen(true)
      }
      return
    }
    if (!notice) {
      setFast(false)
      setOpen(false) // final exit → handleExited clears `displayed`
    } else if (notice.id !== displayed.id) {
      setFast(true)
      setOpen(false) // swap → handleExited brings in the latest noticeRef
    } else if (!open) {
      setOpen(true) // same notice id; ensure it's shown (no content churn)
    }
  }, [notice, displayed, open])

  const handleExited = () => {
    const next = noticeRef.current
    setDisplayed(next)
    setOpen(Boolean(next))
  }

  // Hold the reserved height across a swap: when the outgoing card reports 0 but
  // another notice is still queued, keep the last height so the composer doesn't
  // bob down-and-up mid-handoff. Only collapse to 0 when going truly empty.
  const lastHeightRef = React.useRef(0)
  const handleHeight = (h: number) => {
    if (h === 0 && noticeRef.current) {
      onVisibleHeightChange?.(lastHeightRef.current)
      return
    }
    lastHeightRef.current = h
    onVisibleHeightChange?.(h)
  }

  if (!displayed) return null

  const ms = fast ? swapMs : enterMs
  return (
    <PeekingCard
      variant={displayed.variant}
      seam={displayed.seam}
      dismissible={displayed.dismissible}
      showIcon={displayed.showIcon}
      icon={displayed.icon}
      title={displayed.title}
      description={displayed.description}
      action={displayed.action}
      secondaryAction={displayed.secondaryAction}
      role={displayed.role}
      open={open}
      onDismiss={() => onDismiss?.(displayed.id)}
      onExited={handleExited}
      onVisibleHeightChange={handleHeight}
      transformMs={ms}
      opacityMs={Math.round(ms * 0.65)}
      data-testid={displayed.testId}
    />
  )
}

export { PeekingCard, PeekingCardChannel, peekingCardVariants }
export type { PeekingCardProps, PeekingCardAction, PeekingCardNotice, PeekingCardChannelProps }
