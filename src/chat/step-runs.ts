// Adaptive grouping: the steps between two
// pieces of answer text form a run. A run that renders few rows stays an open
// stack; a longer one folds into one summary row that names what ran.
// Pure: which items form a run, whether it folds, what its summary says, and
// how long it took. The rendering is step-run.tsx.

import { spansUnionMs, type StepPhrase } from './tool-vocabulary'

/**
 * A run folds when it would render more rows than this. Thoughts count as rows;
 * outcome rows and cards waiting on the user don't, since they never fold.
 * One constant, to tune against real chats.
 */
export const FOLD_ROW_THRESHOLD = 3

/** At most this many icons lead a summary row. */
export const SUMMARY_ICON_CAP = 3

// ─── Runs ───────────────────────────────────────────────────────────

/**
 * Where an item goes in the body:
 * - `step`: a row in a run
 * - `block`: answer text, an image or anything else that never folds; it ends
 *   the run before it
 * - `skip`: shows nothing (whitespace-only text, a call with no row yet) but
 *   still parts the steps either side of it
 */
export type Placement = 'step' | 'block' | 'skip'

export type BodyPart<T> = { type: 'run'; items: T[] } | { type: 'block'; item: T }

/**
 * The body in arrival order: runs of steps, and the blocks between them. A run
 * keeps its skipped items, so it can still part rows and so the live line can
 * say what an unseated call is doing; a run of nothing but skips is kept too,
 * for that reason, and renders only while live.
 */
export function splitRuns<T>(
  items: readonly T[],
  place: (item: T, index: number) => Placement,
): BodyPart<T>[] {
  const parts: BodyPart<T>[] = []
  let run: T[] = []
  items.forEach((item, i) => {
    if (place(item, i) === 'block') {
      if (run.length > 0) parts.push({ type: 'run', items: run })
      run = []
      parts.push({ type: 'block', item })
    } else run.push(item)
  })
  if (run.length > 0) parts.push({ type: 'run', items: run })
  return parts
}

// ─── Rows ───────────────────────────────────────────────────────────

/** What one rendered row (after merging) adds to its run. */
export interface RunStepModel {
  key: string
  /** What it is, for the summary's words; null for a thought, which adds none. */
  kind: string | null
  /** Rows whose icons look alike share this, so the summary shows the icon once. */
  iconKey?: string
  /** Its kind's words for `n` calls. */
  phrase?: (n: number) => StepPhrase
  /** The calls this row stands for. */
  count: number
  /** An outcome row: never folds, sits after the summary row. */
  outcome?: boolean
  /** A card waiting on the user: never folds. */
  decision?: boolean
  /**
   * One entry per call that ran, stamped or not; empty when nothing ran (an
   * outcome row's lookups never did).
   */
  spans: ReadonlyArray<{ startedAt?: string; endedAt?: string }>
}

function counts(step: RunStepModel): boolean {
  return !step.outcome && !step.decision
}

/** The rows a run renders, outcome rows and cards aside. */
export function countedRows(steps: readonly RunStepModel[]): number {
  return steps.filter(counts).length
}

export function runFolds(steps: readonly RunStepModel[]): boolean {
  return countedRows(steps) > FOLD_ROW_THRESHOLD
}

// ─── Summary row ────────────────────────────────────────────

/** The rows whose icons lead the summary: one per look, first seen first, at most 3. */
export function summaryIconSteps(steps: readonly RunStepModel[]): RunStepModel[] {
  const seen = new Set<string>()
  const out: RunStepModel[] = []
  for (const step of steps) {
    if (!counts(step) || step.kind === null) continue
    const key = step.iconKey ?? step.kind
    if (seen.has(key)) continue
    seen.add(key)
    out.push(step)
    if (out.length === SUMMARY_ICON_CAP) break
  }
  return out
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1)
}

function spoken({ verb, object }: StepPhrase): string {
  return object ? `${verb} ${object}` : verb
}

/**
 * What ran, as a sentence: each kind's calls counted across the whole run, in
 * order of first appearance. "Read 3 pages"; "Searched the web and read 3
 * pages"; "Searched the web and the ZeroSignal docs" (a repeated verb is said
 * once); "Searched the web, read 2 pages and 1 more" (more kinds). Kinds that
 * read the same (two unnamed tools of one source) are said once. Null when
 * nothing but thoughts ran.
 */
export function summaryLabel(steps: readonly RunStepModel[]): string | null {
  const kinds = new Map<string, { phrase: (n: number) => StepPhrase; n: number }>()
  for (const step of steps) {
    if (!counts(step) || step.kind === null || !step.phrase) continue
    const seen = kinds.get(step.kind)
    if (seen) seen.n += step.count
    else kinds.set(step.kind, { phrase: step.phrase, n: step.count })
  }
  const phrases: StepPhrase[] = []
  for (const k of kinds.values()) {
    const p = k.phrase(k.n)
    if (!phrases.some((q) => q.verb === p.verb && q.object === p.object)) phrases.push(p)
  }
  if (phrases.length === 0) return null
  const [first, second] = phrases
  const lead = spoken(first)
  if (!second) return lead
  // The verb goes only when an object is left to say.
  const next =
    second.verb === first.verb && second.object ? second.object : lowerFirst(spoken(second))
  if (phrases.length === 2) return `${lead} and ${next}`
  return `${lead}, ${next} and ${phrases.length - 2} more`
}

/**
 * How long a run's steps took: the union of the spans of the calls that ran
 * (spansUnionMs), so a round's parallel calls count once and time spent on a
 * card waiting for the user counts not at all (a call's stamps start when it
 * runs). Null when any call that ran lacks a stamp, as every call saved before
 * stamps existed does, or when nothing in the run ran.
 */
export function runDurationMs(steps: readonly RunStepModel[]): number | null {
  return spansUnionMs(steps.filter(counts).flatMap((step) => step.spans))
}
