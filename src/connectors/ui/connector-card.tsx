// One card per round for every connector, driven by each tool's presenter (or
// the fallback when it has none): the request card before the round's lookups
// run and the review card before their results are sent. A
// round of one lookup keeps the single-lookup card; several get a line each,
// decided one by one (v3).
//
// The request card is the checkpoint for what goes TO the vendor, including
// anything a model copied from one connector into another's query: values may
// be shortened in the grid and on a line, but Details always has every argument
// whole. The review card's Full result is exactly the text the next round
// carries; the summary above it may only shorten it.

import { ChevronDown, Info } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '@/components/ui/drawer'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

import type {
  PromptAnswer,
  Prompt,
  RequestAnswer,
  RequestPrompt,
  ReviewPrompt,
} from '../approvals/turn-store.ts'
import { CONNECTOR_LABELS, type ChatVendorId } from '../chat-allowlist.ts'
import {
  argRows,
  countLine,
  extractItems,
  toolView,
  type ArgRow,
  type Extraction,
} from '../chat-presenters.ts'
import { passthroughBasis } from '../../operators/tee-attestation.ts'
import { ConnectorMark } from './connector-mark.tsx'
import { ATTESTED_MODE_COPY } from './copy.ts'

/** A card's answers, one per prompt key. */
export type RoundAnswers = ReadonlyMap<string, PromptAnswer>

/** Above this many lines, the card shows the first few and "Show N more". */
const MAX_LINES = 8
const SHOWN_WHEN_FOLDED = 6

export function ConnectorPromptCard({
  prompts,
  onAnswer,
  allowAlways = true,
}: {
  /** One round's open prompts, all of one stage. */
  prompts: readonly Prompt[]
  onAnswer: (answers: RoundAnswers) => void
  /** Writes will reuse this card with no "always". */
  allowAlways?: boolean
}) {
  if (prompts.length === 0) return null
  if (prompts[0].stage === 'request') {
    const requests = prompts.filter((p): p is RequestPrompt => p.stage === 'request')
    return requests.length === 1 ? (
      <RequestCard prompt={requests[0]} onAnswer={onAnswer} allowAlways={allowAlways} />
    ) : (
      <BatchRequestCard prompts={requests} onAnswer={onAnswer} allowAlways={allowAlways} />
    )
  }
  const reviews = prompts.filter((p): p is ReviewPrompt => p.stage === 'review')
  return reviews.length === 1 ? (
    <ReviewCard prompt={reviews[0]} onAnswer={onAnswer} />
  ) : (
    <BatchReviewCard prompts={reviews} onAnswer={onAnswer} />
  )
}

/** Every prompt gets `answer`, except the unchecked ones, which get `other`. */
function answersFor(
  prompts: readonly Prompt[],
  checked: ReadonlySet<string>,
  answer: PromptAnswer,
  other: PromptAnswer,
): RoundAnswers {
  return new Map(prompts.map((p) => [p.key, checked.has(p.key) ? answer : other]))
}

/** "Linear", "Linear and Notion", "Linear, Notion and Google Drive". */
function joinNames(vendors: readonly ChatVendorId[]): string {
  const names = vendors.map((v) => CONNECTOR_LABELS[v])
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

function uniqueVendors(prompts: readonly Prompt[]): ChatVendorId[] {
  return [...new Set(prompts.map((p) => p.vendor))]
}

function CardShell({
  testId,
  tool,
  children,
}: {
  testId: string
  tool?: string
  children: React.ReactNode
}) {
  return (
    <div
      role="group"
      data-testid={testId}
      data-tool={tool}
      className="my-2 flex w-full max-w-xl flex-col gap-3 rounded-2xl border border-border bg-card px-4 py-3"
    >
      {children}
    </div>
  )
}

function Title({ vendor, children }: { vendor: ChatVendorId | null; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      {vendor ? <ConnectorMark vendorId={vendor} size="sm" /> : null}
      <span className="min-w-0 text-[15px] font-medium text-foreground">{children}</span>
    </div>
  )
}

function ArgsGrid({ rows }: { rows: ArgRow[] }) {
  if (rows.length === 0) return null
  return (
    <dl
      data-testid="connector-card-args"
      className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1 pl-7 text-sm"
    >
      {rows.map((r, i) => (
        <div key={`${r.label}-${i}`} className="contents">
          <dt className={cn('text-muted-foreground', r.mono && 'font-mono text-xs leading-5')}>
            {r.label}
          </dt>
          <dd
            className={cn(
              'min-w-0 break-words text-foreground',
              r.mono && 'font-mono text-xs leading-5',
            )}
          >
            {r.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function Details({ prompt }: { prompt: Prompt }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="pl-7">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="connector-card-details-toggle"
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
      >
        Details
        <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} />
        <span className="font-mono">{prompt.tool}</span>
      </button>
      {open ? (
        // Every argument, whole: what the vendor will receive.
        <pre
          data-testid="connector-card-details"
          className="mt-1.5 max-h-60 overflow-auto rounded-lg bg-muted/60 p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-foreground"
        >
          {JSON.stringify(prompt.args, null, 2)}
        </pre>
      ) : null}
    </div>
  )
}

// ─── Always allow ───────────────────────────────────────────────────

const SCOPES: ReadonlyArray<{
  answer: RequestAnswer
  /** After "<Connectors>, " in the menu. */
  label: string
  /** The sheet's row, under "Always allow <Connectors>". */
  short: string
  hint: string
}> = [
  {
    answer: 'always-reply',
    label: 'for this reply',
    short: 'For this reply',
    hint: 'Until this reply is done',
  },
  {
    answer: 'always-chat',
    label: 'in this chat',
    short: 'In this chat',
    hint: 'Until this chat ends',
  },
  {
    answer: 'always-all',
    label: 'in every chat',
    short: 'In every chat',
    hint: 'Change in Settings → Connectors',
  },
]

/** Desktop: the three scopes as a menu under "Always allow ▾". */
function AlwaysMenu({
  names,
  disabled,
  onScope,
}: {
  names: string
  disabled: boolean
  onScope: (answer: RequestAnswer) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button size="sm" variant="outline" data-testid="connector-always" disabled={disabled}>
          Always allow
          <ChevronDown data-icon="inline-end" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {SCOPES.map((s) => (
          <DropdownMenuItem
            key={s.answer}
            onSelect={() => onScope(s.answer)}
            data-testid={`connector-${s.answer}`}
            className="flex-col items-start gap-0"
          >
            <span>
              {names}, {s.label}
            </span>
            <span className="text-xs text-muted-foreground">{s.hint}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Mobile (3e-always): "Always allow…" opens a sheet with all three scopes. */
function AlwaysSheet({
  names,
  disabled,
  onScope,
}: {
  names: string
  disabled: boolean
  onScope: (answer: RequestAnswer) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        className="h-11"
        variant="outline"
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid="connector-always-mobile"
      >
        Always allow…
      </Button>
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent data-testid="connector-always-sheet">
          <div className="flex flex-col gap-2 px-2 pt-3 pb-2">
            <DrawerTitle className="px-1 text-left">Always allow {names}</DrawerTitle>
            <DrawerDescription className="sr-only">
              Choose how long these connectors run without asking.
            </DrawerDescription>
            {SCOPES.map((s) => (
              <button
                key={s.answer}
                type="button"
                onClick={() => {
                  setOpen(false)
                  onScope(s.answer)
                }}
                data-testid={`connector-${s.answer}-mobile`}
                className="flex min-h-12 flex-col items-start justify-center rounded-xl border border-border px-3.5 py-2 text-left hover:bg-muted/60"
              >
                <span className="text-sm text-foreground">{s.short}</span>
                <span className="text-xs text-muted-foreground">{s.hint}</span>
              </button>
            ))}
            <DrawerClose asChild>
              <Button variant="ghost" className="h-11">
                Cancel
              </Button>
            </DrawerClose>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  )
}

// ─── Request ────────────────────────────────────────────────────────

function RequestCard({
  prompt,
  onAnswer,
  allowAlways,
}: {
  prompt: RequestPrompt
  onAnswer: (answers: RoundAnswers) => void
  allowAlways: boolean
}) {
  const view = toolView(prompt.tool)
  const names = CONNECTOR_LABELS[prompt.vendor]
  const answer = (a: PromptAnswer) => onAnswer(new Map([[prompt.key, a]]))
  return (
    <CardShell testId="connector-request-card" tool={prompt.tool}>
      <Title vendor={prompt.vendor}>
        {view.presenter ? (
          `${view.action}?`
        ) : (
          <>
            Run <span className="font-mono text-sm">{prompt.tool}</span> in {view.connector}?
          </>
        )}
      </Title>
      <ArgsGrid rows={argRows(prompt.tool, prompt.args)} />
      {/* Desktop: Deny left; Always allow ▾ and Allow once right. */}
      <div className="hidden items-center gap-2 pl-5 sm:flex">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => answer('deny')}
          data-testid="connector-deny"
        >
          Deny
        </Button>
        <span className="flex-1" />
        {allowAlways ? <AlwaysMenu names={names} disabled={false} onScope={answer} /> : null}
        <Button size="sm" onClick={() => answer('allow')} data-testid="connector-allow">
          Allow once
        </Button>
      </div>
      {/* Mobile: stacked 44px targets. */}
      <div className="flex flex-col gap-2 sm:hidden">
        <Button
          className="h-11"
          onClick={() => answer('allow')}
          data-testid="connector-allow-mobile"
        >
          Allow once
        </Button>
        {allowAlways ? <AlwaysSheet names={names} disabled={false} onScope={answer} /> : null}
        <Button
          className="h-11"
          variant="ghost"
          onClick={() => answer('deny')}
          data-testid="connector-deny-mobile"
        >
          Deny
        </Button>
      </div>
      <Details prompt={prompt} />
    </CardShell>
  )
}

/**
 * What a line says. On a card of one tool the title already names the
 * action, so the line is just its key argument; otherwise "action · argument".
 * A fallback line names the raw tool, in mono.
 */
function lineText(prompt: Prompt, oneTool: boolean): { text: string; mono: boolean } {
  const view = toolView(prompt.tool)
  const first = argRows(prompt.tool, prompt.args)[0]
  if (!view.presenter) {
    return {
      text: `Run ${prompt.tool} in ${view.connector}${first ? ` · ${first.label}: ${first.value}` : ''}`,
      mono: true,
    }
  }
  if (oneTool && first) return { text: first.value, mono: Boolean(first.mono) }
  return { text: first ? `${view.action} · ${first.value}` : view.action, mono: false }
}

/** "Read 6 files?", "Allow 3 Linear lookups?", or "Allow 3 lookups?". */
export function batchRequestTitle(prompts: readonly Prompt[]): string {
  const n = prompts.length
  const tools = new Set(prompts.map((p) => p.tool))
  const many = tools.size === 1 ? toolView(prompts[0].tool).actionMany : null
  if (many) return `${many(n)}?`
  const vendors = uniqueVendors(prompts)
  return vendors.length === 1
    ? `Allow ${n} ${CONNECTOR_LABELS[vendors[0]]} lookups?`
    : `Allow ${n} lookups?`
}

// The checkbox is a decision, not a primary action: neutral, never cyan.
const NEUTRAL_CHECK =
  'data-[state=checked]:border-foreground data-[state=checked]:bg-foreground data-[state=checked]:text-background dark:data-[state=checked]:bg-foreground'

function Line({
  prompt,
  mixed,
  oneTool,
  checked,
  onChecked,
  uncheckedLabel,
  aside,
  defaultOpen = false,
  children,
}: {
  prompt: Prompt
  mixed: boolean
  oneTool: boolean
  checked: boolean
  onChecked: (on: boolean) => void
  uncheckedLabel: string
  /** Right of the text, before the chevron (the review card's size). */
  aside?: React.ReactNode
  defaultOpen?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const { text, mono } = lineText(prompt, oneTool)
  return (
    <li data-testid="connector-card-line" data-key={prompt.key} data-checked={checked}>
      <div className="flex min-h-12 items-center gap-3 sm:min-h-10">
        <Checkbox
          checked={checked}
          onCheckedChange={(v) => onChecked(v === true)}
          aria-label={text}
          data-testid="connector-card-line-check"
          className={NEUTRAL_CHECK}
        />
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-testid="connector-card-line-toggle"
          className="flex min-h-12 min-w-0 flex-1 items-center gap-2 text-left sm:min-h-10"
        >
          {mixed ? <ConnectorMark vendorId={prompt.vendor} size="sm" /> : null}
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-sm',
              checked ? 'text-foreground' : 'text-muted-foreground',
              mono && 'font-mono text-[13px]',
            )}
          >
            {text}
          </span>
          {!checked ? (
            <span
              data-testid="connector-card-line-off"
              className="shrink-0 text-xs text-muted-foreground"
            >
              {uncheckedLabel}
            </span>
          ) : (
            aside
          )}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform',
              open && 'rotate-180',
            )}
          />
        </button>
      </div>
      {open ? <div className="flex flex-col gap-2 pb-3">{children}</div> : null}
    </li>
  )
}

function Lines<P extends Prompt>({
  prompts,
  shown,
  onShowAll,
  render,
}: {
  prompts: readonly P[]
  shown: readonly P[]
  onShowAll: () => void
  render: (p: P) => React.ReactNode
}) {
  const all = shown.length === prompts.length
  return (
    <div className="pl-7">
      <ul className="divide-y divide-border border-y border-border">{shown.map(render)}</ul>
      {all ? null : (
        <button
          type="button"
          onClick={onShowAll}
          data-testid="connector-card-show-more"
          className="mt-2 text-[13px] text-muted-foreground hover:text-foreground"
        >
          Show {prompts.length - shown.length} more
        </button>
      )}
    </div>
  )
}

// Kept as the lines the user unchecked, so a shown line is checked unless
// they said otherwise. A line folded under "Show N more" is never checked:
// the card is the checkpoint, and a lookup nobody was shown mustn't run (or a
// result nobody was shown be sent). Showing them checks them.
function useChecked<P extends Prompt>(prompts: readonly P[]) {
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(() => new Set())
  const [all, setAll] = useState(prompts.length <= MAX_LINES)
  const shown = all ? prompts : prompts.slice(0, SHOWN_WHEN_FOLDED)
  const checked: ReadonlySet<string> = new Set(
    shown.filter((p) => !unchecked.has(p.key)).map((p) => p.key),
  )
  const set = (key: string, on: boolean) =>
    setUnchecked((cur) => {
      const next = new Set(cur)
      if (on) next.delete(key)
      else next.add(key)
      return next
    })
  return { checked, set, shown, showAll: () => setAll(true) }
}

function BatchRequestCard({
  prompts,
  onAnswer,
  allowAlways,
}: {
  prompts: readonly RequestPrompt[]
  onAnswer: (answers: RoundAnswers) => void
  allowAlways: boolean
}) {
  const { checked, set: setChecked, shown, showAll } = useChecked(prompts)
  const vendors = uniqueVendors(prompts)
  const mixed = vendors.length > 1
  const oneTool = new Set(prompts.map((p) => p.tool)).size === 1
  const n = prompts.filter((p) => checked.has(p.key)).length
  // A scope covers only the connectors with a checked line.
  const names = joinNames(uniqueVendors(prompts.filter((p) => checked.has(p.key))))
  const allow = () => onAnswer(answersFor(prompts, checked, 'allow', 'deny'))
  const scope = (a: RequestAnswer) => onAnswer(answersFor(prompts, checked, a, 'deny'))
  const denyAll = () => onAnswer(answersFor(prompts, new Set(), 'deny', 'deny'))
  return (
    <CardShell testId="connector-request-card">
      <Title vendor={mixed ? null : vendors[0]}>{batchRequestTitle(prompts)}</Title>
      <Lines
        prompts={prompts}
        shown={shown}
        onShowAll={showAll}
        render={(p) => (
          <Line
            key={p.key}
            prompt={p}
            mixed={mixed}
            oneTool={oneTool}
            checked={checked.has(p.key)}
            onChecked={(on) => setChecked(p.key, on)}
            uncheckedLabel="Won't run"
          >
            <ArgsGrid rows={argRows(p.tool, p.args)} />
            <Details prompt={p} />
          </Line>
        )}
      />
      <div className="hidden items-center gap-2 pl-5 sm:flex">
        <Button size="sm" variant="ghost" onClick={denyAll} data-testid="connector-deny">
          Deny all
        </Button>
        <span className="flex-1" />
        {allowAlways ? <AlwaysMenu names={names} disabled={n === 0} onScope={scope} /> : null}
        <Button size="sm" onClick={allow} disabled={n === 0} data-testid="connector-allow">
          Allow {n}
        </Button>
      </div>
      <div className="flex flex-col gap-2 sm:hidden">
        <Button
          className="h-11"
          onClick={allow}
          disabled={n === 0}
          data-testid="connector-allow-mobile"
        >
          Allow {n}
        </Button>
        {allowAlways ? <AlwaysSheet names={names} disabled={n === 0} onScope={scope} /> : null}
        <Button
          className="h-11"
          variant="ghost"
          onClick={denyAll}
          data-testid="connector-deny-mobile"
        >
          Deny all
        </Button>
      </div>
    </CardShell>
  )
}

// ─── Review ─────────────────────────────────────────────────────────

/** "Search your folder · “cafe plans”": the action and its first argument. */
function reviewedCall(prompt: ReviewPrompt): string {
  const view = toolView(prompt.tool)
  const first = argRows(prompt.tool, prompt.args)[0]
  const action = view.presenter ? view.action : prompt.tool
  return first ? `${action} · ${first.value}` : action
}

const EXTRACTION_FAILED =
  "Couldn't list the items in this result. Check the full text below; it is exactly what will be sent."
const NO_SUMMARY = 'No summary for this tool. Open the full result to see what will be sent.'

function Destination({ attested }: { attested: ReviewPrompt['attested'] }) {
  if (attested === null) {
    return (
      <p className="pl-7 text-[13px] text-muted-foreground">
        The operator you route to will see this.
      </p>
    )
  }
  if (attested.kind === 'passthrough') {
    return (
      <p className="pl-7 text-[13px] text-muted-foreground" data-testid="connector-review-attested">
        {ATTESTED_MODE_COPY.reviewPassthrough(
          attested.upstreamHost,
          passthroughBasis(attested.upstreamHost),
        )}
      </p>
    )
  }
  return null
}

/** What a result holds, and its exact text behind "Full result". */
function ResultBody({
  prompt,
  extraction,
  inset,
}: {
  prompt: ReviewPrompt
  extraction: Extraction
  /** The single card's indent; a batched line sits inside the lines' own. */
  inset: boolean
}) {
  // Extraction failure opens the full text: the decision must never rest on a
  // summary that isn't there.
  const [open, setOpen] = useState(extraction.kind === 'failed')
  const items = extraction.kind === 'items' ? extraction.items : []
  const withIds = items.some((it) => it.id)
  const pad = inset ? 'pl-7' : ''
  return (
    <>
      {extraction.kind === 'failed' ? (
        <p
          data-testid="connector-review-extraction-failed"
          className={cn('flex items-start gap-1.5 text-[13px] text-muted-foreground', pad)}
        >
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {EXTRACTION_FAILED}
        </p>
      ) : null}
      {extraction.kind === 'none' ? (
        <p className={cn('text-[13px] text-muted-foreground', pad)}>{NO_SUMMARY}</p>
      ) : null}
      {items.length > 0 ? (
        <ul
          data-testid="connector-review-items"
          className={cn(
            'divide-y divide-border overflow-hidden rounded-lg border border-border',
            inset && 'ml-7',
          )}
        >
          {items.map((it, i) => (
            <li
              key={`${it.id ?? it.title}-${i}`}
              className="flex items-baseline gap-3 px-3 py-2 text-sm"
            >
              {withIds ? (
                <span className="w-16 shrink-0 font-mono text-xs text-muted-foreground">
                  {it.id ?? ''}
                </span>
              ) : null}
              <span className="min-w-0 flex-1 break-words text-foreground">{it.title}</span>
              {it.meta ? (
                <span className="shrink-0 text-xs text-muted-foreground">{it.meta}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className={pad}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-testid="connector-review-full-toggle"
          className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <span className="text-foreground">Full result</span>
          <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} />
          exactly what will be sent
        </button>
        {open ? (
          <pre
            data-testid="connector-review-full"
            className="mt-1.5 max-h-72 overflow-auto rounded-lg bg-muted/60 p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-foreground"
          >
            {prompt.sent}
          </pre>
        ) : null}
      </div>
    </>
  )
}

function ReviewCard({
  prompt,
  onAnswer,
}: {
  prompt: ReviewPrompt
  onAnswer: (answers: RoundAnswers) => void
}) {
  const extraction = extractItems(prompt.tool, prompt.sent)
  const answer = (a: PromptAnswer) => onAnswer(new Map([[prompt.key, a]]))
  return (
    <CardShell testId="connector-review-card" tool={prompt.tool}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Title vendor={prompt.vendor}>Send this to the model?</Title>
        <span data-testid="connector-review-count" className="text-xs text-muted-foreground">
          {countLine(prompt.tool, prompt.sent, extraction)}
        </span>
      </div>
      {/* Which lookup this is: parallel calls can return the same items, and
          their cards must still be told apart. */}
      <p
        data-testid="connector-review-call"
        className="-mt-2 truncate pl-7 text-[13px] text-muted-foreground"
      >
        {reviewedCall(prompt)}
      </p>
      <ResultBody prompt={prompt} extraction={extraction} inset />
      <Details prompt={prompt} />
      <Destination attested={prompt.attested} />
      <div className="flex items-center gap-2 pl-5">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => answer('dont-send')}
          data-testid="connector-dont-send"
        >
          Don&apos;t send
        </Button>
        <span className="flex-1" />
        {DevCaptureButton ? <DevCaptureButton prompt={prompt} /> : null}
        <Button size="sm" onClick={() => answer('send')} data-testid="connector-send">
          Send
        </Button>
      </div>
    </CardShell>
  )
}

/** A line's size: its items when it lists several, else its characters. */
function lineSize(prompt: ReviewPrompt, extraction: Extraction): string {
  if (extraction.kind === 'items' && extraction.items.length > 1) {
    const noun = toolView(prompt.tool).presenter?.noun ?? ['item', 'items']
    return `${extraction.items.length} ${noun[1]}`
  }
  return `${prompt.sent.length.toLocaleString('en-US')} ch`
}

/**
 * "5 files · 6,270 characters" when every checked line is one tool whose
 * items were listed; "3 results · 4,120 characters" otherwise.
 */
export function batchReviewCount(
  checked: readonly ReviewPrompt[],
  extractions: ReadonlyMap<string, Extraction>,
): string {
  const chars = checked.reduce((n, p) => n + p.sent.length, 0)
  const tail = `${chars.toLocaleString('en-US')} characters`
  const oneTool = new Set(checked.map((p) => p.tool)).size === 1
  const listed = checked.map((p) => extractions.get(p.key))
  if (oneTool && listed.every((e) => e?.kind === 'items')) {
    const n = listed.reduce((s, e) => s + (e?.kind === 'items' ? e.items.length : 0), 0)
    const noun = toolView(checked[0].tool).presenter?.noun ?? ['item', 'items']
    return `${n} ${n === 1 ? noun[0] : noun[1]} · ${tail}`
  }
  return `${checked.length} ${checked.length === 1 ? 'result' : 'results'} · ${tail}`
}

function BatchReviewCard({
  prompts,
  onAnswer,
}: {
  prompts: readonly ReviewPrompt[]
  onAnswer: (answers: RoundAnswers) => void
}) {
  const { checked, set: setChecked, shown, showAll } = useChecked(prompts)
  const [extractions] = useState(
    () => new Map(prompts.map((p) => [p.key, extractItems(p.tool, p.sent)])),
  )
  const vendors = uniqueVendors(prompts)
  const mixed = vendors.length > 1
  const oneTool = new Set(prompts.map((p) => p.tool)).size === 1
  const on = prompts.filter((p) => checked.has(p.key))
  const n = on.length
  const send = () => onAnswer(answersFor(prompts, checked, 'send', 'dont-send'))
  const dontSend = () => onAnswer(answersFor(prompts, new Set(), 'send', 'dont-send'))
  return (
    <CardShell testId="connector-review-card">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Title vendor={mixed ? null : vendors[0]}>Send these to the model?</Title>
        <span data-testid="connector-review-count" className="text-xs text-muted-foreground">
          {batchReviewCount(on, extractions)}
        </span>
      </div>
      <Lines
        prompts={prompts}
        shown={shown}
        onShowAll={showAll}
        render={(p) => {
          const extraction = extractions.get(p.key) ?? { kind: 'none' as const }
          return (
            <Line
              key={p.key}
              prompt={p}
              mixed={mixed}
              oneTool={oneTool}
              checked={checked.has(p.key)}
              onChecked={(v) => setChecked(p.key, v)}
              uncheckedLabel="Not sent"
              aside={
                <span className="shrink-0 text-xs text-muted-foreground">
                  {lineSize(p, extraction)}
                </span>
              }
              defaultOpen={extraction.kind === 'failed'}
            >
              <ResultBody prompt={p} extraction={extraction} inset={false} />
              {DevCaptureButton ? (
                <div>
                  <DevCaptureButton prompt={p} />
                </div>
              ) : null}
            </Line>
          )
        }}
      />
      {/* One round, one attempt: every line goes to the same place. */}
      <Destination attested={prompts[0].attested} />
      <div className="hidden items-center gap-2 pl-5 sm:flex">
        <Button size="sm" variant="ghost" onClick={dontSend} data-testid="connector-dont-send">
          Don&apos;t send
        </Button>
        <span className="flex-1" />
        <Button size="sm" onClick={send} disabled={n === 0} data-testid="connector-send">
          Send {n}
        </Button>
      </div>
      <div className="flex flex-col gap-2 sm:hidden">
        <Button
          className="h-11"
          onClick={send}
          disabled={n === 0}
          data-testid="connector-send-mobile"
        >
          Send {n}
        </Button>
        <Button
          className="h-11"
          variant="ghost"
          onClick={dontSend}
          data-testid="connector-dont-send-mobile"
        >
          Don&apos;t send
        </Button>
      </div>
    </CardShell>
  )
}

// Dev server only (`import.meta.env.DEV` is false in every production bundle,
// previews included, and the bundler drops this whole branch): copies the raw
// vendor result and the sent text, for recording presenter fixtures. Its
// absence from a flag-on production build is what `pnpm run verify:connectors-dce`
// checks after that build (scripts/check-connectors-dce.mjs).
const DevCaptureButton = import.meta.env.DEV
  ? function DevCaptureButton({ prompt }: { prompt: ReviewPrompt }) {
      const [copied, setCopied] = useState(false)
      return (
        <Button
          size="sm"
          variant="outline"
          data-testid="connector-dev-capture"
          onClick={() => {
            const capture = JSON.stringify(
              { tool: prompt.tool, args: prompt.args, raw: prompt.devRawResult, sent: prompt.sent },
              null,
              2,
            )
            void navigator.clipboard.writeText(capture).then(() => setCopied(true))
          }}
        >
          {copied ? 'Copied' : 'Copy raw + sent (dev)'}
        </Button>
      )
    }
  : null
