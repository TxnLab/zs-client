'use client'

import * as React from 'react'

import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { isCoarsePointer } from '@/lib/is-coarse-pointer'
import { cn } from '@/lib/utils'

/**
 * A badge-detail popup that opens on HOVER where there is a hover, and on TAP
 * where there is not.
 *
 * Why it exists: Radix's HoverCard responds to pointer enter/leave only — by
 * design, it never binds a tap — so every evidence panel hung off one (the
 * model picker's attestation and retention badges) was simply unreachable on a
 * phone or tablet. The badge still rendered its one word, and the sentence that
 * says what that word actually commits to could not be read at all. A `title`
 * has the same hole and is worse on top of it (see OperatorWeightsSummary).
 *
 * The primitive is chosen per device rather than per interaction, because the
 * two cannot be layered: Popover focuses its content on open, which on a
 * hover-driven surface would steal focus from whatever the user was typing, and
 * a hover that opens a focus-trapping layer is a different widget. So a fine
 * pointer gets exactly today's HoverCard, and a coarse one gets a Popover —
 * tap to open, tap outside or Escape to dismiss.
 *
 * `message-view.tsx`'s model-info ⓘ made the same move wholesale (HoverCard →
 * Popover) for the same reason. It could afford to: its trigger is an icon
 * button that exists only to open the panel. These badges carry meaning at rest
 * and sit on a dense identity line where a stray click must not open a card, so
 * they keep hover where hover exists.
 *
 * The hover branch is unchanged in both directions: the badge takes no tab stop
 * and answers no click there. That keeps a resting label from reading as a
 * control, and it is why the model-picker suites can keep driving these panels
 * with `pointerEnter`. The cost, now deliberate rather than incidental: a
 * keyboard-only desktop user cannot open them either — Radix's HoverCard does
 * open on focus, so one `tabIndex={0}` would change that, at the price of a tab
 * stop on every badge in a dense line.
 *
 * The gate is the PRIMARY pointer, so a touchscreen laptop (primary pointer: a
 * trackpad) keeps the hover branch and a finger on its screen opens nothing —
 * Radix's HoverCard trigger discards touch-originated `pointerenter`. Accepted:
 * that machine has a hovering pointer, so the evidence is reachable, and
 * `(any-pointer: coarse)` — the query that would catch it — would take hover
 * away from every mouse user on a touch-capable screen to buy it.
 *
 * The pointer is a plain render-time read with no MQL subscription, per the note
 * on the render-time consumer in is-coarse-pointer.ts: an iPad docked to a
 * keyboard mid-session keeps tap-to-open until something re-renders the card.
 * Accepted — tap keeps working on a fine pointer, so the stale branch is a
 * missing convenience, never a dead affordance.
 *
 * NOT for a trigger that already does something when activated. The weights
 * digest badge (model-detail.tsx) is a link when the node named the matched
 * artifact, and a tap there has to mean one thing — so it stays a HoverCard, and
 * its evidence stays hover-only. Converting it means deciding what a tap on a
 * link-badge does first.
 */
const CoarsePointerContext = React.createContext(false)

export function DetailPopup({
  openDelay = 120,
  closeDelay = 80,
  children,
}: {
  /** Hover branch only — a tap has no dwell to measure. */
  openDelay?: number
  closeDelay?: number
  children?: React.ReactNode
}) {
  const coarse = isCoarsePointer()
  return (
    <CoarsePointerContext.Provider value={coarse}>
      {coarse ? (
        <Popover>{children}</Popover>
      ) : (
        <HoverCard openDelay={openDelay} closeDelay={closeDelay}>
          {children}
        </HoverCard>
      )}
    </CoarsePointerContext.Provider>
  )
}

export function DetailPopupTrigger({ children }: { children: React.ReactNode }) {
  const coarse = React.useContext(CoarsePointerContext)
  if (!coarse) return <HoverCardTrigger asChild>{children}</HoverCardTrigger>
  return (
    <PopoverTrigger
      asChild
      // The triggers are `<span>`s, so Radix's Slot merges these onto the span
      // rather than rendering its own button. Radix supplies `aria-expanded` /
      // `aria-haspopup` and the click that toggles; a span brings none of the
      // rest of being a control, and `aria-expanded` on a role-less element is
      // invalid ARIA (axe `aria-allowed-attr`) as well as unannounced.
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        // Space alone: it would scroll the panel out from under the card that is
        // about to open, while Enter's default on a span is nothing at all.
        if (e.key === ' ') e.preventDefault()
        e.currentTarget.click()
      }}
      // The badges sit inside surfaces that commit a selection on click (the
      // drawer's row body, the detail pane). It has to be `stopPropagation` and
      // never `preventDefault`: Radix composes its toggle with
      // `checkForDefaultPrevented` on, so a prevented click reaches the ancestor
      // no more but opens nothing either.
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </PopoverTrigger>
  )
}

export function DetailPopupContent({
  className,
  children,
  ...props
}: {
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  className?: string
  children?: React.ReactNode
  'data-testid'?: string
}) {
  const coarse = React.useContext(CoarsePointerContext)
  if (!coarse) {
    return (
      <HoverCardContent className={className} {...props}>
        {children}
      </HoverCardContent>
    )
  }
  return (
    // `block gap-0` so the two surfaces lay their children out identically:
    // PopoverContent is a `flex flex-col gap-4` column, and every caller here
    // spaces its own paragraphs with `space-y-*`, which would then stack on top
    // of a 1rem gap. twMerge drops the conflicting utilities rather than
    // letting both ship.
    <PopoverContent className={cn('block gap-0', className)} {...props}>
      {children}
    </PopoverContent>
  )
}
