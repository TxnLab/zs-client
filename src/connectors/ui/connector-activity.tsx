// Connector lookups in the thread, in the step-row grammar
// (chat/step-row.tsx): a row per lookup where its item sits (consecutive
// ones of one kind sharing a row, their chips combined), a round's open card in
// its first call's place while it waits on the user, and a lookup that didn't
// run as an outcome row in the same place. The rows join the rest of
// their run, which folds when it's long (chat/step-run.tsx): outcome rows and
// cards never fold and don't count toward that.
//
// Live detail (the chips, the "allowed in this chat" tag, the prompts) comes
// from the in-memory turn store and is gone after a reload. The saved call
// keeps only its name and, when it never reached the model, one word of how it
// ended: enough for the row to stay true.

import { Ban, Blocks, CircleMinus, Clock, EyeOff, TriangleAlert } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'

import { StepChips, StepDisclosure, StepRow, StepTail, type StepChip } from '@/chat/step-row'
import { StepRun, type RunPhase, type RunSegment, type RunStepView } from '@/chat/step-run'
import type { ToolCallItem } from '@/state/conversation/response-item'

import {
  roundOf,
  turnStore,
  type Activity,
  type Prompt,
  type TurnStoreSnapshot,
} from '../approvals/turn-store.ts'
import { CONNECTOR_LABELS, isChatVendorId, type ChatVendorId } from '../chat-allowlist.ts'
import { chipText, summaryPhrase, toolView, type ResultItem } from '../chat-presenters.ts'
import { ConnectorPromptCard } from './connector-card.tsx'
import { ConnectorMark } from './connector-mark.tsx'

function useTurnStore() {
  return useSyncExternalStore(turnStore.subscribe, turnStore.getSnapshot, turnStore.getSnapshot)
}

function vendorOf(name: string): ChatVendorId | null {
  const v = name.split('__')[0]
  return isChatVendorId(v) ? v : null
}

type LineState =
  | { kind: 'prompt'; prompt: Prompt }
  | { kind: 'running' }
  | { kind: 'done'; items: readonly ResultItem[]; trusted?: Activity['trusted'] }
  /** The key argument is live only: a saved call keeps its arguments blanked. */
  | { kind: 'denied'; arg?: string }
  | {
      kind: 'not-sent' | 'expired' | 'not-run' | 'limit' | 'budget' | 'failed' | 'interrupted'
    }

type Decided = Exclude<LineState, { kind: 'prompt' }>
type OutcomeKind = Exclude<Decided['kind'], 'running' | 'done'>

function lineState(
  item: ToolCallItem,
  activity: Activity | undefined,
  prompt: Prompt | undefined,
  streaming: boolean,
  finished: boolean,
): LineState {
  if (prompt) return { kind: 'prompt', prompt }
  // A saved decision outlives the session; live state fills in the rest.
  if (item.connectorDecision === 'denied') return { kind: 'denied', arg: activity?.arg }
  if (item.connectorDecision) return { kind: item.connectorDecision }
  // Not started yet (the model is still writing the call, or the loop hasn't
  // reached it): nothing to say until it has. After the turn, a call with no
  // live state is one from an earlier session: its done phrase, no chips —
  // unless that turn never recorded an end (a lock or logout wiped it
  // mid-turn), when whether it ran is unknown and the row says only that.
  if (!activity) {
    if (streaming) return { kind: 'running' }
    return finished ? { kind: 'done', items: [] } : { kind: 'interrupted' }
  }
  switch (activity.status) {
    case 'waiting':
    case 'running':
      // Still waiting once the turn is over: it ended before this ran.
      return streaming ? { kind: 'running' } : { kind: 'not-run' }
    case 'done':
      return { kind: 'done', items: activity.items ?? [], trusted: activity.trusted }
    case 'denied':
      return { kind: 'denied', arg: activity.arg }
    default:
      return { kind: activity.status }
  }
}

function resultChips(vendor: ChatVendorId, items: readonly ResultItem[]): StepChip[] {
  return items.map((it, i): StepChip => {
    const text = chipText(it)
    const base = { key: `${text}-${i}`, text, title: it.title, mono: Boolean(it.id) }
    return it.link
      ? // The marketing site's external-link arrow, not the ↗ glyph.
        { ...base, href: it.link, external: true, attrs: { 'data-testid': 'connector-chip-link' } }
      : { ...base, attrs: { 'data-testid': 'connector-chip-plain', 'data-vendor': vendor } }
  })
}

/** A lookup's result items as chips below its row (at most five, then "+N"). */
export function SourceChips({
  vendor,
  items,
}: {
  vendor: ChatVendorId
  items: readonly ResultItem[]
}) {
  return <StepChips data-testid="connector-chips" chips={resultChips(vendor, items)} />
}

/** A round's open card: every prompt of the round, answered as one. */
function RoundCard({ prompts }: { prompts: readonly Prompt[] }) {
  return (
    <ConnectorPromptCard
      // A new set of prompts is a new card: nothing checked or opened carries over.
      key={`${prompts[0]?.stage}:${prompts.map((p) => p.key).join()}`}
      prompts={prompts}
      onAnswer={(answers) => turnStore.answerRound(answers)}
    />
  )
}

/** The open prompts of `prompt`'s round, in the order they were asked. */
function roundPrompts(all: readonly Prompt[], prompt: Prompt): Prompt[] {
  const round = roundOf(prompt)
  return all.filter((p) => roundOf(p) === round)
}

// The row's mark: the connector's own, at the icon slot's 16px.
function rowMark(name: string): ReactNode {
  const vendor = vendorOf(name)
  return vendor ? (
    <ConnectorMark vendorId={vendor} size="sm" className="size-4" />
  ) : (
    <Blocks className="size-3.5" />
  )
}

const OUTCOMES: Record<OutcomeKind, { Icon: typeof Ban; text: string }> = {
  denied: { Icon: Ban, text: 'You denied it' },
  'not-sent': { Icon: EyeOff, text: 'Not sent' },
  expired: { Icon: Clock, text: 'Not answered in time' },
  'not-run': { Icon: CircleMinus, text: 'Not run' },
  limit: { Icon: CircleMinus, text: 'Lookup limit reached' },
  budget: { Icon: CircleMinus, text: 'Reading budget used up' },
  failed: { Icon: TriangleAlert, text: 'Failed' },
  interrupted: { Icon: CircleMinus, text: 'Interrupted' },
}

function trustTag(trusted: Activity['trusted'] | undefined): string {
  if (trusted === 'reply') return ' · allowed for this reply'
  if (trusted === 'chat') return ' · allowed in this chat'
  if (trusted === 'all') return ' · allowed in every chat'
  return ''
}

/** "Read 3 Linear issues", or the done phrase and a count for a search. */
function doneMany(name: string, n: number): string {
  const view = toolView(name)
  // A read's plural title already reads as done: "Read 3 files".
  if (view.actionMany && view.action === view.done) return view.actionMany(n)
  return `${view.done} · ${n} lookups`
}

/** Lookups that ran and were sent, one row (several of one tool share it). */
function DoneRow({
  items,
  states,
  nested = false,
}: {
  items: readonly ToolCallItem[]
  states: ReadonlyArray<Extract<Decided, { kind: 'done' }>>
  /** One call inside a merged row's body. */
  nested?: boolean
}) {
  const name = items[0].name
  const vendor = vendorOf(name)
  const view = toolView(name)
  // A merged row speaks for all its lookups: a tag only when they share it.
  const tag = states.every((st) => st.trusted === states[0].trusted)
    ? trustTag(states[0].trusted)
    : ''
  const tail = tag ? <StepTail>{tag}</StepTail> : null
  if (items.length === 1) {
    const results = states[0].items
    return (
      <div
        className="flex max-w-full flex-col"
        data-testid={nested ? 'connector-line-call' : 'connector-line'}
        data-state="done"
      >
        <StepRow icon={rowMark(name)} tail={tail}>
          <span className="truncate">
            {view.done}
            {!view.presenter && results.length > 0 ? ` · ${results.length} items` : ''}
          </span>
        </StepRow>
        {vendor ? <SourceChips vendor={vendor} items={results} /> : null}
      </div>
    )
  }
  // Two searches can return the same item: one chip for it.
  const seen = new Set<string>()
  const all = states
    .flatMap((st) => st.items)
    .filter((it) => {
      const key = it.link ?? it.id ?? it.title
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  return (
    <StepDisclosure
      data-testid="connector-line"
      data-state="done"
      data-count={String(items.length)}
      icon={rowMark(name)}
      label={<span className="truncate">{doneMany(name, items.length)}</span>}
      tail={tail}
      triggerProps={{ 'data-testid': 'connector-group-summary' }}
      chips={vendor ? <SourceChips vendor={vendor} items={all} /> : null}
      bodyClassName="flex flex-col gap-0.5"
    >
      {items.map((item, i) => (
        <DoneRow key={item.id} items={[item]} states={[states[i]]} nested />
      ))}
    </StepDisclosure>
  )
}

/**
 * Lookups that didn't run or weren't sent, in the row's own place: the
 * mark at 0.6, the action that was asked for, then " · " and how it ended.
 * A denied argument (live only) is a chip below. Ask again regenerates the
 * reply: an expired round can't be replayed without the paid round that
 * produced it.
 */
function OutcomeRow({
  kind,
  items,
  args = [],
  onAskAgain,
}: {
  kind: OutcomeKind
  items: readonly ToolCallItem[]
  args?: readonly string[]
  onAskAgain: (() => void) | null
}) {
  const { Icon, text } = OUTCOMES[kind]
  const vendor = vendorOf(items[0].name)
  const askAgain = (kind === 'expired' || kind === 'interrupted') && onAskAgain
  return (
    <div className="flex max-w-full flex-col" data-testid="connector-line" data-state={kind}>
      <StepRow icon={rowMark(items[0].name)} iconClassName="opacity-60">
        <span data-testid="connector-line-label" className="truncate">
          {roundPhrase(items)}
        </span>
        <span
          data-testid="connector-outcome"
          className="inline-flex shrink-0 items-center gap-1 opacity-80"
        >
          <span aria-hidden="true">·</span>
          <Icon className="size-3 shrink-0" aria-hidden="true" />
          <span data-testid="connector-outcome-text">{text}</span>
        </span>
        {askAgain ? (
          <button
            type="button"
            onClick={onAskAgain}
            data-testid="connector-ask-again"
            className="inline-flex h-5.5 shrink-0 items-center rounded-full border border-border px-2.25 text-xs font-medium text-foreground hover:bg-muted/60"
          >
            Ask again
          </button>
        ) : null}
      </StepRow>
      {vendor && args.length > 0 ? (
        <StepChips
          data-testid="connector-denied-args"
          chips={args.map((a, i) => ({ key: `${a}-${i}`, text: a, title: a }))}
        />
      ) : null}
    </div>
  )
}

/** "3 lookups · Linear, Notion": generic, so it needs no count nouns per tool. */
export function summarizeConnectorRun(items: readonly ToolCallItem[]): string {
  const vendors = [...new Set(items.map((it) => vendorOf(it.name)).filter((v) => v !== null))]
  const names = vendors.map((v) => CONNECTOR_LABELS[v]).join(', ')
  const n = items.length
  return `${n} ${n === 1 ? 'lookup' : 'lookups'}${names ? ` · ${names}` : ''}`
}

/**
 * What a set of lookups asked for, imperative: the action for one lookup,
 * "Read 6 files" for one tool with a plural, else "3 lookups · Linear, Notion".
 */
export function roundPhrase(items: readonly ToolCallItem[]): string {
  if (items.length === 1) return toolView(items[0].name).action
  const many =
    new Set(items.map((it) => it.name)).size === 1 ? toolView(items[0].name).actionMany : null
  return many ? many(items.length) : summarizeConnectorRun(items)
}

// Which row a lookup joins. A round's unsent or expired lookups share one row
// whatever their tools (it was one decision); everything else shares a row only
// with consecutive lookups of the same tool that ended the same way.
function rowKey(item: ToolCallItem, state: Decided): string {
  if (state.kind === 'not-sent' || state.kind === 'expired') return state.kind
  return `${state.kind}:${item.name}`
}

interface ConnectorSegmentArgs {
  messageId: string
  items: readonly ToolCallItem[]
  /**
   * Every connector call in the message, in order. Other items can split one
   * round's calls into several runs; its card and its expired row still
   * show once, in the first run that holds one of its calls.
   */
  messageItems?: readonly ToolCallItem[]
  /** The message is still streaming. */
  streaming: boolean
  /** The turn recorded an end (any terminal reason, clean or not). */
  finished?: boolean
  onAskAgain: (() => void) | null
}

/** A call's stamps, for its run's total (only a call that ran has them). */
function timing(item: ToolCallItem) {
  return { startedAt: item.startedAt, endedAt: item.endedAt }
}

/**
 * A contiguous run of connector calls in a message, as rows in arrival order.
 * While a card waits on the user, a round's open card sits in its first
 * call's place. A lookup still running has no row: the run's live line says
 * "Checking Linear…" meanwhile.
 */
export function connectorSteps(
  snap: TurnStoreSnapshot,
  {
    messageId,
    items,
    streaming,
    finished = true,
    onAskAgain,
    messageItems = items,
  }: ConnectorSegmentArgs,
): RunStepView[] {
  const stateOf = (item: ToolCallItem) =>
    lineState(
      item,
      snap.activity.find((a) => a.messageId === messageId && a.itemId === item.id),
      snap.prompts.find((p) => p.messageId === messageId && p.itemId === item.id),
      streaming,
      finished,
    )
  const states = items.map(stateOf)
  const seated = new Set(messageItems.map((it) => it.id))
  // The turn ends at an expired round, so the message's expired calls are
  // that one round: one row, in the run holding its first call.
  const expiredInMessage = messageItems.filter((it) => stateOf(it).kind === 'expired')

  const steps: RunStepView[] = []
  // Outcome rows and cards never fold, so they carry no words for the summary.
  const aside = (key: string, name: string, row: ReactNode, decision = false): RunStepView => ({
    model: { key, kind: name, outcome: !decision, decision, count: 0, spans: [] },
    icon: rowMark(name),
    row,
  })
  let group: Array<{ item: ToolCallItem; state: Decided }> = []
  const flush = () => {
    if (group.length === 0) return
    const first = group[0]
    const groupItems = group.map((g) => g.item)
    const kind = first.state.kind
    const name = first.item.name
    if (kind === 'done') {
      steps.push({
        model: {
          key: first.item.id,
          kind: name,
          // A connector's tools share its mark: the summary shows it once.
          iconKey: vendorOf(name) ?? name,
          phrase: (n) => summaryPhrase(name, n),
          count: groupItems.length,
          spans: groupItems.map(timing),
        },
        icon: rowMark(name),
        row: (
          <DoneRow
            items={groupItems}
            states={group.map((g) => g.state as Extract<Decided, { kind: 'done' }>)}
          />
        ),
      })
    } else if (kind === 'expired') {
      if (expiredInMessage[0] === first.item) {
        steps.push(
          aside(
            first.item.id,
            name,
            <OutcomeRow kind="expired" items={expiredInMessage} onAskAgain={onAskAgain} />,
          ),
        )
      }
    } else if (kind !== 'running') {
      const args = group.flatMap((g) =>
        g.state.kind === 'denied' && g.state.arg ? [g.state.arg] : [],
      )
      steps.push(
        aside(
          first.item.id,
          name,
          <OutcomeRow kind={kind} items={groupItems} args={args} onAskAgain={onAskAgain} />,
        ),
      )
    }
    group = []
  }
  items.forEach((item, i) => {
    const state = states[i]
    if (state.kind === 'prompt') {
      flush()
      // One card per round per message: at the round's first seated call.
      const round = roundPrompts(snap.prompts, state.prompt)
      if (round.find((p) => seated.has(p.itemId))?.itemId === item.id) {
        steps.push(aside(item.id, item.name, <RoundCard prompts={round} />, true))
      }
      return
    }
    // A prompt waiting elsewhere keeps every row its own: the card is
    // deciding them one by one.
    const open = states.some((st) => st.kind === 'prompt')
    const last = group[group.length - 1]
    if (last && !open && rowKey(last.item, last.state) === rowKey(item, state)) {
      group.push({ item, state })
      return
    }
    flush()
    group = [{ item, state }]
  })
  flush()
  return steps
}

/**
 * A run of steps that holds connector lookups: the chat side's rows for the
 * rest of it, and this side's for the lookups, as one run (chat/step-run.tsx).
 * While the run is live and its current step is a lookup, the line gets that
 * connector's mark.
 */
export function ConnectorStepRun({
  segments,
  phase,
  liveToolName,
  open,
  onOpenChange,
  ...args
}: Omit<ConnectorSegmentArgs, 'items'> & {
  segments: readonly RunSegment[]
  phase: RunPhase
  liveToolName: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const snap = useTurnStore()
  const steps = segments.flatMap((seg) =>
    seg.type === 'steps' ? seg.steps : connectorSteps(snap, { ...args, items: seg.items }),
  )
  const shown: RunPhase =
    phase.kind === 'live' && liveToolName
      ? { kind: 'live', step: { ...phase.step, icon: rowMark(liveToolName) } }
      : phase
  return <StepRun steps={steps} phase={shown} open={open} onOpenChange={onOpenChange} />
}

/**
 * Cards for rounds with no call seated in the message yet: a later call whose
 * item id an earlier one took is only seated once it runs or is decided. A
 * round with any call seated shows its card there instead. Rendered at the
 * end of the message.
 */
export function ConnectorPromptTail({
  messageId,
  seatedIds,
}: {
  messageId: string
  seatedIds: readonly string[]
}) {
  const snap = useTurnStore()
  const mine = snap.prompts.filter((p) => p.messageId === messageId)
  const seatedRounds = new Set(mine.filter((p) => seatedIds.includes(p.itemId)).map(roundOf))
  const rounds = new Map<string, Prompt[]>()
  for (const p of mine) {
    const round = roundOf(p)
    if (seatedRounds.has(round)) continue
    rounds.set(round, [...(rounds.get(round) ?? []), p])
  }
  if (rounds.size === 0) return null
  return (
    <div className="flex flex-col gap-1" data-testid="connector-prompt-tail">
      {[...rounds].map(([round, prompts]) => (
        <RoundCard key={round} prompts={prompts} />
      ))}
    </div>
  )
}
