// One table of names and icons for every step in a turn that isn't answer text:
// what a step is called while it runs, once it
// has, and when several of the same kind ran back to back. A raw tool id is
// never a label; an unmapped tool gets the Blocks icon and a humanised name,
// and its id shows only inside its expanded row.
//
// Connector tools are the other half of this table. Their entries live in
// connectors/chat-presenters.ts, beside the curation, because a build without
// connectors must not carry their names (scripts/check-connectors-dce.mjs);
// their fallback uses humanizeToolId (chat/tool-id.ts).

import {
  Blocks,
  BookOpen,
  Brain,
  Clock,
  FileText,
  Image as ImageIcon,
  ImagePlus,
  Search,
  Table2,
  Wand2,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { ZEROSIGNAL_DOCS_TOOL_NAME } from '../docs-corpus/docs-retrieval'
import { ZS_IMAGE_EDIT_TOOL, ZS_IMAGE_GENERATION_TOOL } from '../stream/image-tool-budget'
import {
  ZS_IMAGE_SEARCH_TOOL,
  ZS_WEB_READ_TOOL,
  ZS_WEB_SEARCH_TOOL,
} from '../stream/web-search-toggle'
import { QUERY_TABLE_TOOL_NAME } from '../tables/query'
import { humanizeToolId } from './tool-id'
import { formatDuration } from './turn-time'

export { humanizeToolId }

/** What a single call was about, when the app knows. */
export interface StepContext {
  /** A search's query, quoted in the label. */
  query?: string
  /** A page read's host, already through linkableSourceHost. */
  host?: string
  /** The table a query ran on. */
  table?: string
}

/**
 * A folded run's words for one kind: the verb apart from its object so
 * a second kind with the same verb can drop it ("Searched the web and the
 * ZeroSignal docs").
 */
export interface StepPhrase {
  verb: string
  object: string
}

export interface ToolEntry {
  /** Consecutive calls of one kind merge into one row. */
  kind: string
  Icon: LucideIcon
  /** While it runs, with the trailing ellipsis: "Searching for “q”…". */
  inFlight: (c: StepContext) => string
  /** Once it ran: "Searched for “q”". */
  done: (c: StepContext) => string
  /** n ≥ 2 calls merged into one row: "Read 3 pages". */
  doneMany: (n: number) => string
  /** n calls of this kind in a folded run's summary: "read 3 pages". */
  phrase: (n: number) => StepPhrase
  /** The tool isn't in the table: the row opens to its raw id. */
  unmapped?: true
}

function many(done: string, noun: string): (n: number) => string {
  return (n) => `${done} · ${n} ${noun}`
}

/** The same words however many ran: a count of searches says little. */
function fixed(verb: string, object: string): (n: number) => StepPhrase {
  return () => ({ verb, object })
}

function counted(verb: string, one: string, noun: string): (n: number) => StepPhrase {
  return (n) => ({ verb, object: n === 1 ? one : `${n} ${noun}` })
}

const TABLE: Readonly<Record<string, ToolEntry>> = {
  [ZS_WEB_SEARCH_TOOL]: {
    kind: ZS_WEB_SEARCH_TOOL,
    Icon: Search,
    inFlight: (c) => (c.query ? `Searching for “${c.query}”…` : 'Searching the web…'),
    done: (c) => (c.query ? `Searched for “${c.query}”` : 'Searched the web'),
    doneMany: many('Searched the web', 'searches'),
    phrase: fixed('Searched', 'the web'),
  },
  [ZS_WEB_READ_TOOL]: {
    kind: ZS_WEB_READ_TOOL,
    Icon: FileText,
    inFlight: (c) => (c.host ? `Reading ${c.host}…` : 'Reading a page…'),
    done: (c) => (c.host ? `Read ${c.host}` : 'Read a page'),
    doneMany: (n) => `Read ${n} pages`,
    phrase: counted('Read', 'a page', 'pages'),
  },
  [ZS_IMAGE_SEARCH_TOOL]: {
    kind: ZS_IMAGE_SEARCH_TOOL,
    Icon: ImageIcon,
    inFlight: (c) => (c.query ? `Searching for images of “${c.query}”…` : 'Searching for images…'),
    done: (c) => (c.query ? `Found images of “${c.query}”` : 'Found images'),
    doneMany: many('Searched for images', 'searches'),
    // Not "Searched for images": after a web search it would read "Searched
    // the web and for images".
    phrase: fixed('Found', 'images'),
  },
  [ZS_IMAGE_GENERATION_TOOL]: {
    kind: ZS_IMAGE_GENERATION_TOOL,
    Icon: ImagePlus,
    inFlight: () => 'Generating an image…',
    done: () => 'Generated an image',
    doneMany: (n) => `Generated ${n} images`,
    phrase: counted('Generated', 'an image', 'images'),
  },
  [ZS_IMAGE_EDIT_TOOL]: {
    kind: ZS_IMAGE_EDIT_TOOL,
    Icon: Wand2,
    inFlight: () => 'Editing the image…',
    done: () => 'Edited the image',
    doneMany: many('Edited the image', 'edits'),
    phrase: fixed('Edited', 'the image'),
  },
  zs_get_time: {
    kind: 'zs_get_time',
    Icon: Clock,
    inFlight: () => 'Checking the time…',
    done: () => 'Checked the time',
    doneMany: many('Checked the time', 'times'),
    phrase: fixed('Checked', 'the time'),
  },
  [QUERY_TABLE_TOOL_NAME]: {
    kind: QUERY_TABLE_TOOL_NAME,
    Icon: Table2,
    inFlight: (c) => `Querying ${c.table ?? 'the table'}…`,
    done: (c) => `Queried ${c.table ?? 'the table'}`,
    doneMany: many('Queried the table', 'queries'),
    phrase: fixed('Queried', 'the table'),
  },
  [ZEROSIGNAL_DOCS_TOOL_NAME]: {
    kind: ZEROSIGNAL_DOCS_TOOL_NAME,
    Icon: BookOpen,
    inFlight: () => 'Searching the ZeroSignal docs…',
    done: () => 'Searched the ZeroSignal docs',
    doneMany: many('Searched the ZeroSignal docs', 'searches'),
    phrase: fixed('Searched', 'the ZeroSignal docs'),
  },
}

/**
 * Ids saved chats still carry from before the hayai → zs rename (proto 7.0). Persistence migrates the item's `type` but never the tool name,
 * so these are read here rather than rewritten on disk.
 */
export const LEGACY_TOOL_ALIASES: Readonly<Record<string, string>> = {
  hayai_web_search: ZS_WEB_SEARCH_TOOL,
  hayai_web_read: ZS_WEB_READ_TOOL,
  hayai_image_search: ZS_IMAGE_SEARCH_TOOL,
  hayai_image_generation: ZS_IMAGE_GENERATION_TOOL,
  hayai_image_edit: ZS_IMAGE_EDIT_TOOL,
  hayai_get_time: 'zs_get_time',
}

/** Every id the table names, aliases excluded. */
export const KNOWN_TOOL_IDS: readonly string[] = Object.keys(TABLE)

export function canonicalToolId(id: string): string {
  return LEGACY_TOOL_ALIASES[id] ?? id
}

export function resolveTool(id: string): ToolEntry {
  const canonical = canonicalToolId(id)
  const known = TABLE[canonical]
  if (known) return known
  const name = humanizeToolId(canonical)
  return {
    kind: canonical,
    Icon: Blocks,
    inFlight: () => 'Using a tool…',
    done: () => `Used ${name}`,
    doneMany: many(`Used ${name}`, 'times'),
    phrase: fixed('Used', name),
    unmapped: true,
  }
}

/** A call its turn ended mid-flight: what it was doing, without the "…". */
export function unfinishedLabel(entry: ToolEntry, c: StepContext): string {
  return entry.inFlight(c).replace(/…$/, '')
}

// ─── Reasoning ──────────────────────────────────────────────────────

export const REASONING_ICON: LucideIcon = Brain
export const THINKING_LABEL = 'Thinking…'

/**
 * "Thought for 3s", or "Thought" for a thought with no stamps (saved before
 * they existed, or inline `<think>` text with no item to stamp). Never "<1s":
 * a fast thought still took a moment.
 */
export function thoughtLabel(durationMs: number | null): string {
  if (durationMs === null) return 'Thought'
  return `Thought for ${formatDuration(Math.max(durationMs, 1000))}`
}

/**
 * The time a set of steps took: the union of their spans, so steps that
 * overlapped (a round's parallel calls, or thoughts an upstream that skips
 * close events ends all at once) count once, and the gaps between them not at
 * all. Null when any of them lacks a stamp, rather than a total that leaves
 * part out.
 */
export function spansUnionMs(
  items: ReadonlyArray<{ startedAt?: string; endedAt?: string }>,
): number | null {
  const spans: Array<[number, number]> = []
  for (const it of items) {
    if (!it.startedAt || !it.endedAt) return null
    const start = Date.parse(it.startedAt)
    const end = Date.parse(it.endedAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
    spans.push([start, end])
  }
  if (spans.length === 0) return null
  spans.sort((a, b) => a[0] - b[0])
  let total = 0
  let [curStart, curEnd] = spans[0]
  for (const [start, end] of spans.slice(1)) {
    if (start > curEnd) {
      total += curEnd - curStart
      ;[curStart, curEnd] = [start, end]
    } else curEnd = Math.max(curEnd, end)
  }
  return total + (curEnd - curStart)
}

/** The time a group of thoughts took (see spansUnionMs). */
export const thoughtDurationMs = spansUnionMs

// ─── Merging and chips ──────────────────────────────────────────────

/**
 * Consecutive items of one kind, grouped, in order. An item of kind null shows
 * nothing but still parts the items either side of it, and joins no group.
 */
export function mergeSteps<T>(items: readonly T[], kindOf: (item: T) => string | null): T[][] {
  const groups: T[][] = []
  let last: string | null = null
  for (const item of items) {
    const kind = kindOf(item)
    if (kind === null) {
      last = null
      continue
    }
    if (groups.length > 0 && kind === last) groups[groups.length - 1].push(item)
    else groups.push([item])
    last = kind
  }
  return groups
}

/** Chips under a row show at most this many, then "+N". */
export const MAX_ROW_CHIPS = 5

export function capChips<T>(
  chips: readonly T[],
  max = MAX_ROW_CHIPS,
): { shown: readonly T[]; more: number } {
  if (chips.length <= max) return { shown: chips, more: 0 }
  return { shown: chips.slice(0, max), more: chips.length - max }
}
