/**
 * The shared parts of a guided-flow left rail: the vertical timeline, and the
 * segmented meter that stands in for it on a narrow screen.
 *
 * Extracted from `RecoveryRail` / `OnboardingRail` rather than generalising
 * either of them, because the one axis on which those two differ cannot be
 * parameterised. `RecoveryRail` collapses on a container query
 * (`@max-[1023px]`, which needs an `@container` ancestor) and `OnboardingRail`
 * on the viewport (`max-md`); Tailwind v4 resolves variant prefixes at build
 * time, so a prop carrying `'@max-[1023px]'` or `'md'` produces no CSS at all.
 * A single component would have to write both literal class sets out anyway.
 *
 * So: every visibility and collapse class arrives from the caller as a literal
 * string, and what lives here is the geometry and the state→appearance mapping
 * — the part that was genuinely duplicated and the part a redesign would want
 * to change in one place.
 */
import { Check, type LucideIcon } from 'lucide-react'

import { cn } from '@/lib/utils'

export interface RailStep {
  icon: LucideIcon
  title: string
  /** Shown only while this step is the active one. */
  description: string
}

/** How far along the timeline the flow currently sits. */
export interface RailState {
  /** Index of the step being worked. */
  active: number
  /** Number of leading steps fully completed. */
  done: number
}

/** `Step 3 of 6 · Console` — the orientation line above the collapsed meter. */
export function railMeterLabel(steps: readonly RailStep[], state: RailState): string {
  if (state.done >= steps.length) return 'All steps complete'
  const index = Math.min(Math.max(state.active, 0), steps.length - 1)
  return `Step ${index + 1} of ${steps.length} · ${steps[index].title}`
}

export function RailTimeline({
  steps,
  state,
  className,
  descriptionClassName,
  /**
   * Drop the active node's pulse when the active step is the last one.
   *
   * The pulse means "this is in progress". On a terminal step — a Done screen
   * the user has arrived at, with nothing left running — it reads as the flow
   * still working, which is the one thing that screen exists to say is over.
   */
  suppressLastPulse = false,
}: {
  steps: readonly RailStep[]
  state: RailState
  className?: string
  descriptionClassName?: string
  suppressLastPulse?: boolean
}) {
  return (
    <ol className={cn('flex flex-col', className)}>
      {steps.map((step, i) => {
        const railState = i < state.done ? 'done' : i === state.active ? 'active' : 'upcoming'
        const Icon = railState === 'done' ? Check : step.icon
        const isLast = i === steps.length - 1
        return (
          <li
            key={step.title}
            data-rail-step={step.title}
            data-state={railState}
            className="relative grid grid-cols-[38px_1fr] gap-4 pb-[22px] last:pb-0"
          >
            {!isLast && (
              <span
                aria-hidden
                className={cn(
                  'absolute top-10 bottom-1 left-[18px] w-0.5 transition-colors duration-300',
                  railState === 'done' ? 'bg-primary' : 'bg-(--zs-line)',
                )}
              />
            )}
            <span
              className={cn(
                'z-10 grid size-[38px] place-items-center rounded-[11px] border-[1.5px] bg-background transition-all duration-300 [&_svg]:size-[19px]',
                railState === 'upcoming' && 'border-(--zs-line) text-muted-foreground',
                // The active node uses the brighter --zs-accent for both icon
                // and border: in dark mode plain --primary cyan is dimmer than
                // the NEXT step's muted icon, so the current step reads as the
                // least important thing on the rail. In light mode the two
                // resolve to the same value.
                railState === 'active' &&
                  'border-(--zs-accent) text-(--zs-accent) shadow-[0_0_0_4px_var(--zs-glow-faint)]',
                railState === 'active' && !(isLast && suppressLastPulse) && 'zs-rail-node-pulse',
                railState === 'done' && 'border-primary bg-primary text-primary-foreground',
              )}
            >
              <Icon />
            </span>
            <div className="min-w-0">
              <div
                className={cn(
                  'pt-2 text-[15px] font-semibold transition-colors duration-300',
                  railState === 'upcoming' ? 'text-muted-foreground' : 'text-foreground',
                )}
              >
                {step.title}
              </div>
              {railState === 'active' && (
                <p
                  className={cn(
                    'mt-1.5 text-[13px] leading-[1.45] text-muted-foreground',
                    descriptionClassName,
                  )}
                >
                  {step.description}
                </p>
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/**
 * The timeline's stand-in below the collapse breakpoint: one orientation line
 * and one segment per step. Carries the same `RailState`, so the two can never
 * disagree about where the flow is.
 */
export function RailMeter({
  steps,
  state,
  className,
}: {
  steps: readonly RailStep[]
  state: RailState
  className?: string
}) {
  return (
    <div className={className} data-testid="step-rail-meter">
      <div className="font-mono text-[11px] tracking-[0.04em] text-muted-foreground">
        {railMeterLabel(steps, state)}
      </div>
      <div className="mt-3 flex gap-1.5">
        {steps.map((step, i) => (
          <span
            key={step.title}
            data-state={i < state.done ? 'done' : i === state.active ? 'active' : 'upcoming'}
            className={cn(
              'h-1 flex-1 rounded-full',
              i < state.done
                ? 'bg-primary opacity-50'
                : i === state.active
                  ? 'bg-primary'
                  : 'bg-(--zs-line)',
            )}
          />
        ))}
      </div>
    </div>
  )
}
