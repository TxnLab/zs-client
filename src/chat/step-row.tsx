import { ArrowUpRight, ChevronDown } from 'lucide-react'
import { useState } from 'react'
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react'

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'

import { capChips, MAX_ROW_CHIPS } from './tool-vocabulary'

// The row grammar for everything in a turn that isn't answer text: a 16px icon slot, the label, an optional muted tail.
// The slot is kept even when empty so every label in a stack starts at the
// same 24px edge. It is positioned so an opened timeline's line, drawn earlier
// in the tree, passes behind it (step-run.tsx).
const ROW = 'flex min-h-6 max-w-full items-center gap-2 text-sm text-muted-foreground'

function IconSlot({ icon, className }: { icon?: ReactNode; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-slot="step-icon"
      className={cn('relative flex size-4 shrink-0 items-center justify-center', className)}
    >
      {icon}
    </span>
  )
}

/** The muted tail after a label: a duration, or " · failed". */
export function StepTail({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('shrink-0 tabular-nums opacity-70', className)}>{children}</span>
}

export function StepRow({
  icon,
  iconClassName,
  children,
  tail,
  className,
  ...rest
}: ComponentPropsWithoutRef<'div'> & {
  /** A 14px Lucide icon or a 16px mark; null leaves the slot as a spacer. */
  icon?: ReactNode
  /** Outcome rows dim the mark (opacity 0.6) without greying it out. */
  iconClassName?: string
  children: ReactNode
  tail?: ReactNode
}) {
  return (
    <div className={cn(ROW, 'w-fit', className)} {...rest}>
      <IconSlot icon={icon} className={iconClassName} />
      {children}
      {tail}
    </div>
  )
}

/**
 * A row with something to open. Only rows with a body get a chevron, so the
 * chevron alone says whether there is more; the body's hairline hangs from the
 * icon's centre so it reads as belonging to this row.
 */
export function StepDisclosure({
  icon,
  icons,
  label,
  tail,
  chips,
  children,
  bodyClassName,
  triggerProps,
  bodyProps,
  open: openProp,
  onOpenChange,
  ...rest
}: Omit<ComponentPropsWithoutRef<'div'>, 'children'> & {
  icon?: ReactNode
  /** Several icons in place of one, 2px apart: a folded run's summary row. */
  icons?: readonly ReactNode[]
  label: ReactNode
  tail?: ReactNode
  /** Below the row while it's closed; opening shows the body's own detail instead. */
  chips?: ReactNode
  children: ReactNode
  bodyClassName?: string
  triggerProps?: ComponentPropsWithoutRef<'button'> & Record<`data-${string}`, string>
  bodyProps?: ComponentPropsWithoutRef<'div'> & Record<`data-${string}`, string>
  /** Held by the caller when the row can remount under it (a run's line). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [ownOpen, setOwnOpen] = useState(false)
  const open = openProp ?? ownOpen
  const setOpen = onOpenChange ?? setOwnOpen
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-state={open ? 'open' : 'closed'} {...rest}>
      <CollapsibleTrigger
        {...triggerProps}
        className={cn(
          ROW,
          // `flex w-fit`, not `inline-flex`: an inline trigger sits on the body
          // column's 26px line box and its label drops ~4px against the rows
          // around it.
          'group/step w-fit cursor-pointer select-none text-left hover:text-foreground data-[state=open]:text-foreground',
          triggerProps?.className,
        )}
      >
        {icons ? (
          <span className="flex shrink-0 items-center gap-0.5">
            {icons.map((ic, i) => (
              <IconSlot key={i} icon={ic} />
            ))}
          </span>
        ) : (
          <IconSlot icon={icon} />
        )}
        {label}
        {tail}
        <ChevronDown
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-150 group-data-[state=open]/step:rotate-180"
        />
      </CollapsibleTrigger>
      {chips && !open ? chips : null}
      <CollapsibleContent
        forceMount
        {...bodyProps}
        className={cn(
          'mt-0.5 ml-1.75 border-l border-border pl-4 data-[state=closed]:hidden',
          bodyClassName,
          bodyProps?.className,
        )}
      >
        {children}
      </CollapsibleContent>
    </Collapsible>
  )
}

export interface StepChip {
  key: string
  text: string
  /** Opens in a new tab. Callers pass only links they have already vetted. */
  href?: string
  title?: string
  /** Ids (a Linear key) read in mono. */
  mono?: boolean
  /** Before the text: a domain's favicon or Link glyph. */
  leading?: ReactNode
  /** A vendor link gets the external arrow after the text. */
  external?: boolean
  attrs?: Record<`data-${string}`, string>
}

const CHIP =
  'zs-tool-chip-in inline-flex h-5.5 max-w-[16rem] items-center gap-1 rounded-full border border-border px-2 text-xs text-muted-foreground no-underline'

/**
 * Chips below a row: at most five, then "+N", which shows the rest. Every chip
 * stays one click away: a source the row can't show is a link the user loses.
 */
export function StepChips({
  chips,
  max = MAX_ROW_CHIPS,
  className,
  ...rest
}: ComponentPropsWithoutRef<'div'> & { chips: readonly StepChip[]; max?: number }) {
  const [all, setAll] = useState(false)
  if (chips.length === 0) return null
  const { shown, more } = all ? { shown: chips, more: 0 } : capChips(chips, max)
  return (
    <div className={cn('flex flex-wrap items-center gap-1 py-0.5 pl-6', className)} {...rest}>
      {shown.map((c, i) => {
        // Chips rise in on a short per-index stagger; the index rides a custom
        // property so the delay stays a CSS concern (inert under reduced motion).
        const style = { '--zs-chip-i': i } as CSSProperties
        const body = (
          <>
            {c.leading}
            <span className={cn('truncate', c.mono && 'font-mono')}>{c.text}</span>
            {c.external ? (
              <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            ) : null}
          </>
        )
        return c.href ? (
          <a
            key={c.key}
            href={c.href}
            title={c.title ?? c.href}
            target="_blank"
            rel="noopener noreferrer"
            style={style}
            className={cn(CHIP, 'hover:text-foreground')}
            {...c.attrs}
          >
            {body}
          </a>
        ) : (
          <span key={c.key} title={c.title} style={style} className={CHIP} {...c.attrs}>
            {body}
          </span>
        )
      })}
      {more > 0 ? (
        <button
          type="button"
          data-testid="step-chip-more"
          aria-label={`Show ${more} more`}
          onClick={() => setAll(true)}
          className={cn(CHIP, 'cursor-pointer hover:text-foreground')}
        >
          +{more}
        </button>
      ) : null}
    </div>
  )
}
