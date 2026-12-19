import { Fragment, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import type { ToolCallItem } from '../state/conversation/response-item'
import { ShimmerLabel } from './shimmer-text'
import { StepDisclosure, StepRow, StepTail } from './step-row'
import {
  runDurationMs,
  runFolds,
  summaryIconSteps,
  summaryLabel,
  type RunStepModel,
} from './step-runs'
import { thoughtLabel } from './tool-vocabulary'
import { formatDuration } from './turn-time'

// One run of steps. While the turn works on
// it, the run is a single line in a fixed place: the current step's icon, its
// in-flight label and how long it has taken. It settles once, when answer text
// begins or the turn ends: a short run becomes the open stack, growing down
// from the line; a long one stays one line, now a summary row whose chevron
// opens the timeline. Outcome rows never fold: after a summary row they follow
// it. A card waiting on the user always shows, below the line.

export interface RunStepView {
  model: RunStepModel
  /** Its 16px icon, for the summary row. */
  icon: ReactNode
  /** The row as an open stack shows it. */
  row: ReactNode
  /** The row inside an opened timeline, when it differs (a thought's two-line preview). */
  timelineRow?: ReactNode
}

/**
 * A run in order: rows built on the chat side, and back-to-back lookups whose
 * rows the connectors chunk builds from its live state.
 */
export type RunSegment =
  | { type: 'steps'; steps: RunStepView[] }
  | { type: 'connector'; items: ToolCallItem[] }

export interface LiveStep {
  /** Which step the line is on: a new one restarts the counter. */
  key: string
  /** Null leaves the slot empty: a lookup's mark is filled in by the connectors chunk. */
  icon: ReactNode
  /** In flight, with its ellipsis: "Reading apnews.com…". */
  label: string
  /** When this step (or the pause after the last one) began; null counts from now. */
  since: string | null
}

export type RunPhase =
  | { kind: 'settled' }
  | { kind: 'live'; step: LiveStep }
  /** A card has the turn waiting on the user: nothing is in flight. */
  | { kind: 'waiting' }

/** The live counter shows once a step has run this long (as reasoning-display-ux). */
const LIVE_COUNTER_AFTER_S = 5

// The line's key in every phase, so the line and the summary row it settles
// into are one element.
const LINE_KEY = 'run-line'

export function StepRun({
  steps,
  phase,
  open,
  onOpenChange,
}: {
  steps: readonly RunStepView[]
  phase: RunPhase
  /**
   * Whether the line's timeline is open, held by the message: a run remounts
   * when its first lookup arrives or the connectors chunk lands, and an open
   * timeline must stay open through that, and through settling.
   */
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const shown = steps.filter((s) => !s.model.decision && !s.model.outcome)
  const cards = steps.filter((s) => s.model.decision)

  if (phase.kind === 'waiting') {
    // Still: the last step that settled stands where the line was, and the
    // card below it is the last thing in the run.
    const last = shown.at(-1)
    if (!last && cards.length === 0) return null
    return (
      <div data-testid="step-stack" data-run="waiting" className="flex flex-col gap-0.5">
        {last ? <Fragment key={last.model.key}>{last.row}</Fragment> : null}
        {cards.map((s) => (
          <Fragment key={s.model.key}>{s.row}</Fragment>
        ))}
      </div>
    )
  }

  if (phase.kind === 'live') {
    const { step } = phase
    const label = (
      <ShimmerLabel data-testid="step-run-live-label" className="truncate">
        {step.label}
      </ShimmerLabel>
    )
    const tail = <LiveCounter key={step.key} since={step.since} />
    return (
      <div data-testid="step-stack" data-run="live" className="flex flex-col gap-0.5">
        {shown.length > 0 ? (
          <StepDisclosure
            key={LINE_KEY}
            data-testid="step-run-line"
            open={open}
            onOpenChange={onOpenChange}
            icon={step.icon}
            label={label}
            tail={tail}
            triggerProps={{ 'data-testid': 'step-run-line-trigger' }}
            bodyClassName={TIMELINE_BODY}
          >
            <Timeline steps={shown} />
          </StepDisclosure>
        ) : (
          // Nothing has settled yet, so there's nothing to open: no chevron.
          <StepRow data-testid="step-run-line" icon={step.icon} tail={tail}>
            {label}
          </StepRow>
        )}
        {/* The live region sits outside the line: a button's contents aren't
            reliably announced, and the counter, kept out of it, would be read
            out every second. */}
        <span
          data-testid="step-run-live-region"
          role="status"
          aria-live="polite"
          className="sr-only"
        >
          {step.label}
        </span>
        {cards.map((s) => (
          <Fragment key={s.model.key}>{s.row}</Fragment>
        ))}
      </div>
    )
  }

  const models = steps.map((s) => s.model)
  if (!runFolds(models)) {
    if (steps.length === 0) return null
    return (
      <div data-testid="step-stack" data-run="open" className="flex flex-col gap-0.5">
        {steps.map((s) => (
          <Fragment key={s.model.key}>{s.row}</Fragment>
        ))}
      </div>
    )
  }

  const iconOf = new Map(steps.map((s) => [s.model.key, s.icon]))
  const durationMs = runDurationMs(models)
  const label = summaryLabel(models)
  const icons = summaryIconSteps(models).map((m) => iconOf.get(m.key))
  return (
    <div data-testid="step-stack" data-run="folded" className="flex flex-col gap-0.5">
      <StepDisclosure
        key={LINE_KEY}
        data-testid="step-run-summary"
        open={open}
        onOpenChange={onOpenChange}
        // Nothing but thoughts ran: the row reads as one, with its icon.
        icons={icons.length > 0 ? icons : [shown[0]?.icon]}
        label={
          <span data-testid="step-run-summary-label" className="truncate">
            {label ?? thoughtLabel(durationMs)}
          </span>
        }
        tail={
          label !== null && durationMs !== null ? (
            <StepTail>
              <span data-testid="step-run-duration">
                {formatDuration(Math.max(durationMs, 1000))}
              </span>
            </StepTail>
          ) : null
        }
        triggerProps={{ 'data-testid': 'step-run-summary-trigger' }}
        bodyClassName={TIMELINE_BODY}
      >
        <Timeline steps={shown} />
      </StepDisclosure>
      {steps
        .filter((s) => s.model.outcome || s.model.decision)
        .map((s) => (
          <Fragment key={s.model.key}>{s.row}</Fragment>
        ))}
    </div>
  )
}

// The timeline carries its own line, so the disclosure body's hairline and
// indent step aside.
const TIMELINE_BODY = 'mt-1.5 ml-0 border-l-0 pl-0'

/**
 * The opened run, step by step, 6px apart. A 1px line runs from the first
 * icon's centre to the last's; each icon sits on a background square so the
 * line breaks behind it. Each step draws the segment down to the next.
 */
function Timeline({ steps }: { steps: readonly RunStepView[] }) {
  return (
    <div
      data-testid="step-timeline"
      className="flex flex-col gap-1.5 [&_[data-slot=step-icon]]:bg-background"
    >
      {steps.map((s, i) => (
        <div key={s.model.key} data-testid="step-timeline-step" className="relative">
          {i < steps.length - 1 ? (
            // From this icon's centre (12px down a 24px row) to the next
            // icon's: past this step and the 6px gap, 12px into the next.
            <span
              aria-hidden="true"
              className="absolute top-3 -bottom-4.5 left-[7.5px] w-px bg-border"
            />
          ) : null}
          {s.timelineRow ?? s.row}
        </div>
      ))}
    </div>
  )
}

/** Seconds on the current step, once it has taken a while. Never announced. */
function LiveCounter({ since }: { since: string | null }) {
  const mountedAtRef = useRef(Date.now())
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const stamped = since === null ? Number.NaN : Date.parse(since)
    const origin = Number.isFinite(stamped) ? stamped : mountedAtRef.current
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - origin) / 1000)))
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [since])
  if (elapsed < LIVE_COUNTER_AFTER_S) return null
  return (
    <StepTail>
      <span aria-hidden="true" data-testid="step-run-live-elapsed">
        {formatDuration(elapsed * 1000)}
      </span>
    </StepTail>
  )
}
