// How each curated connector tool reads in the thread: the request card's title
// and argument labels, the activity line's done phrase, and the items a result
// holds (for the review card's summary and the source chips). Ours, beside the
// curation in chat-allowlist.ts: nothing a vendor wrote is shown as a label.
// A tool without a presenter, or a result a presenter can't read, falls back to
// the generic card, which is plainer but just as complete.
//
// `items` reads the text actually sent to the model, after the output cap, not
// the vendor's whole result: the summary may only ever shorten what is sent,
// never describe more than it. A list the cap cut mid-JSON still lists the
// items it holds whole, and nothing past the cut.

import {
  CONNECTOR_LABELS,
  isChatVendorId,
  parseConnectorToolName,
  type ChatVendorId,
} from './chat-allowlist.ts'
import { humanizeToolId } from '../chat/tool-id.ts'
import type { StepPhrase } from '../chat/tool-vocabulary.ts'
import { pickedName } from './drive/names.ts'

export interface ResultItem {
  title: string
  meta?: string
  /** Short vendor id, e.g. a Linear identifier. Shown instead of the title in chips. */
  id?: string
  /** Opens the item at the vendor. Only ever an https link on the vendor's own host. */
  link?: string
}

export interface ArgRow {
  label: string
  value: string
  mono?: boolean
}

export interface ToolPresenter {
  /** Request card title, without the question mark: "Search your Linear issues". */
  action: string
  /** Activity line once it ran: "Searched your Linear issues". */
  done: string
  /**
   * A batched card's title when every lookup on it is this tool, without the
   * question mark: "Read 6 files". Only where the plural reads well; without
   * it the card asks "Allow N <Connector> lookups?".
   */
  actionMany?: (n: number) => string
  /** Count noun for the review header: [one, many]. */
  noun?: readonly [string, string]
  args?: (a: Record<string, unknown>) => ArgRow[]
  items?: (sent: string, now: number) => ResultItem[]
}

// ─── Display helpers ────────────────────────────────────────────────

/** Argument values are shortened for display; Details always has them whole. */
export const ARG_DISPLAY_CHARS = 80

export function shorten(value: string, max = ARG_DISPLAY_CHARS): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`
}

function str(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return null
}

function quoted(v: unknown): string | null {
  const s = str(v)
  return s === null ? null : `“${shorten(s)}”`
}

/** A raw parameter, shown as the fallback does: its name and value as they are. */
export function rawArgRows(a: Record<string, unknown>): ArgRow[] {
  return Object.entries(a).map(([k, v]) => ({
    label: k,
    value: shorten(typeof v === 'string' ? v : JSON.stringify(v)),
    mono: true,
  }))
}

// Known arguments get our labels, in this order; anything else still shows,
// under its raw name, so the card never hides part of what goes to the vendor.
function labelled(
  a: Record<string, unknown>,
  known: ReadonlyArray<[key: string, label: string, render: (v: unknown) => string | null]>,
): ArgRow[] {
  const rows: ArgRow[] = []
  const seen = new Set<string>()
  for (const [key, label, render] of known) {
    if (!(key in a)) continue
    seen.add(key)
    const value = render(a[key])
    rows.push(
      value === null
        ? { label, value: shorten(JSON.stringify(a[key])), mono: true }
        : { label, value },
    )
  }
  const rest = Object.fromEntries(Object.entries(a).filter(([k]) => !seen.has(k)))
  return [...rows, ...rawArgRows(rest)]
}

export function ago(iso: unknown, now: number): string | null {
  if (typeof iso !== 'string') return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const mins = Math.max(0, Math.round((now - t) / 60_000))
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days} days ago`
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// Vendor or injected text could put any URL in a result; a chip links out only
// to the vendor's own site, over https.
const LINK_HOSTS: Readonly<Record<ChatVendorId, readonly string[]>> = {
  linear: ['linear.app'],
  notion: ['notion.so', 'notion.site', 'notion.com'],
  drive: ['drive.google.com', 'docs.google.com'],
  folder: [],
}

export function vendorLink(vendor: ChatVendorId, url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined
  const host = parsed.hostname.toLowerCase()
  const ok = LINK_HOSTS[vendor].some((h) => host === h || host.endsWith(`.${h}`))
  return ok ? parsed.href : undefined
}

/**
 * Every JSON object in `text` that closes before the text ends, innermost
 * first, parsed. The outer document may be cut anywhere (the output cap cuts
 * mid-JSON); an object whose closing brace is missing never appears, which is
 * exactly "nothing past the cut".
 */
export function completeJsonObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const starts: number[] = []
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '{') starts.push(i)
    else if (c === '}') {
      const start = starts.pop()
      if (start === undefined) continue
      try {
        const v: unknown = JSON.parse(text.slice(start, i + 1))
        if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>)
      } catch {
        // Not JSON after all (prose with braces): skip it.
      }
    }
  }
  return out
}

/**
 * The first `"key": "…"` string in `text`, decoded: for single-item results
 * (one issue, one page), whose title and link lead the output even when the
 * cap has cut the object before its closing brace.
 */
export function leadingString(text: string, key: string): string | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(text)
  if (!m) return undefined
  try {
    const v: unknown = JSON.parse(m[1])
    return typeof v === 'string' && v.trim() !== '' ? v : undefined
  } catch {
    return undefined
  }
}

function firstString(o: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v.trim() !== '') return v
  }
  return undefined
}

// ─── Linear ─────────────────────────────────────────────────────────

const LINEAR_ID = /^[A-Z][A-Z0-9]{0,9}-\d+$/

// Linear's hosted server puts the issue key ("ENG-412") in `id` and the UUID in
// `uuid`; its GraphQL shape calls the key `identifier`. Either will do, as long
// as it looks like a key: the objects nested in an issue carry UUID ids.
function linearKey(o: Record<string, unknown>): string | undefined {
  const id = firstString(o, ['identifier', 'id'])
  return id && LINEAR_ID.test(id) ? id : undefined
}

function linearIssues(sent: string, now: number): ResultItem[] {
  const seen = new Set<string>()
  const items: ResultItem[] = []
  for (const o of completeJsonObjects(sent)) {
    const id = linearKey(o)
    const title = firstString(o, ['title', 'name'])
    if (!id || !title || seen.has(id)) continue
    seen.add(id)
    const updated = ago(o.updatedAt, now)
    const meta = [firstString(o, ['status']), updated ? `Updated ${updated}` : '']
      .filter(Boolean)
      .join(' · ')
    items.push({
      id,
      title,
      ...(meta ? { meta } : {}),
      ...(vendorLink('linear', o.url) ? { link: vendorLink('linear', o.url) } : {}),
    })
  }
  return items
}

// One issue: whole if it closed before the cap, else its leading fields.
function linearIssue(sent: string, now: number): ResultItem[] {
  const whole = linearIssues(sent, now).slice(0, 1)
  if (whole.length > 0) return whole
  const id = leadingString(sent, 'id')
  const title = leadingString(sent, 'title')
  if (!id || !LINEAR_ID.test(id) || !title) return []
  const link = vendorLink('linear', leadingString(sent, 'url'))
  return [{ id, title, ...(link ? { link } : {}) }]
}

const SORT_LABELS: Readonly<Record<string, string>> = {
  updatedAt: 'last updated',
  createdAt: 'created',
}

// ─── Notion ─────────────────────────────────────────────────────────

function notionPages(sent: string, now: number): ResultItem[] {
  const seen = new Set<string>()
  const items: ResultItem[] = []
  for (const o of completeJsonObjects(sent)) {
    const title = firstString(o, ['title'])
    const link = vendorLink('notion', o.url)
    // A result with neither a title nor a Notion link isn't a page entry.
    if (!title || !link || seen.has(link)) continue
    seen.add(link)
    const edited = ago(o.timestamp ?? o.last_edited_time, now)
    items.push({ title, link, ...(edited ? { meta: `Edited ${edited}` } : {}) })
  }
  return items
}

// One page: whole if it closed before the cap, else its leading fields (a
// fetch leads with the page's title and URL, before the page text).
function notionPage(sent: string, now: number): ResultItem[] {
  const whole = notionPages(sent, now).slice(0, 1)
  if (whole.length > 0) return whole
  const title = leadingString(sent, 'title')
  const link = vendorLink('notion', leadingString(sent, 'url'))
  return title && link ? [{ title, link }] : []
}

// ─── Local folder ───────────────────────────────────────────────────
// Our own format (folder/folder-index.ts formatSearch / formatNote).

// A note goes by its name alone, as Obsidian shows it; a document keeps its
// extension, which says what kind of file it is.
function splitPath(path: string): { title: string; dir: string } {
  const parts = path.split('/')
  const file = parts.pop() ?? path
  return { title: file.replace(/\.(md|markdown|txt)$/i, ''), dir: parts.join('/') }
}

function folderSearchItems(sent: string): ResultItem[] {
  const items: ResultItem[] = []
  const lines = sent.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^\d+\. path: (.+)$/.exec(lines[i])
    if (!m) continue
    const heading = /^ {3}heading: (.*)$/.exec(lines[i + 1] ?? '')?.[1]
    const { title, dir } = splitPath(m[1])
    const meta = [dir, heading ? `# ${heading}` : ''].filter(Boolean).join(' · ')
    items.push({ title, ...(meta ? { meta } : {}) })
  }
  return items
}

// A list's folders ("- Infra/ · 2 files") and files ("- path: …", then
// "  <title> · <type> · <size> · modified <date>").
function folderListItems(sent: string): ResultItem[] {
  const items: ResultItem[] = []
  const lines = sent.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const folder = /^- (.+)\/ · (\d[\d,]* files?)$/.exec(lines[i])
    if (folder) {
      const parts = folder[1].split('/')
      const name = parts.pop()!
      items.push({
        title: `${name}/`,
        meta: [parts.join('/'), folder[2]].filter(Boolean).join(' · '),
      })
      continue
    }
    const file = /^- path: (.+)$/.exec(lines[i])
    if (!file) continue
    const about = /^ {2}(.*) · ([^·]+) · [^·]+ · modified \S+$/.exec(lines[i + 1] ?? '')
    const { title, dir } = splitPath(file[1])
    const meta = [about?.[2], dir].filter(Boolean).join(' · ')
    items.push({ title: about?.[1] || title, ...(meta ? { meta } : {}) })
  }
  return items
}

function folderReadItems(sent: string): ResultItem[] {
  const m = /^Path: (.+)$/m.exec(sent)
  if (!m) return []
  const span = /^Lines: (\d+)–(\d+) of \d+$/m.exec(sent)
  const meta = span ? `${m[1]} · lines ${span[1]}–${span[2]}` : m[1]
  return [{ title: splitPath(m[1]).title, meta }]
}

function lineNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null
}

// A read's range as one row: "12–40", "from 12", "1–40". A value that isn't a
// line number falls back to its raw parameter, like any unknown one. `target`
// is the argument naming what is read (folder__read's path, drive__read's id).
function rangeArgs(
  a: Record<string, unknown>,
  target: [key: string, label: string, render: (v: unknown) => string | null, mono: boolean],
): ArgRow[] {
  const { startLine, endLine, ...rest } = a
  const [key, label, render, mono] = target
  const note = labelled(rest, [[key, label, render]]).map((r) =>
    r.label === label && mono ? { ...r, mono: true } : r,
  )
  if (startLine === undefined && endLine === undefined) return note
  const start = startLine === undefined ? 1 : lineNumber(startLine)
  const end = endLine === undefined ? undefined : lineNumber(endLine)
  if (start === null || end === null) {
    const raw = rawArgRows({
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    })
    return [...note, ...raw]
  }
  const known = key in rest ? 1 : 0
  const lines = end === undefined ? `from ${start}` : `${start}–${end}`
  return [...note.slice(0, known), { label: 'Lines', value: lines }, ...note.slice(known)]
}

const readArgs = (a: Record<string, unknown>) => rangeArgs(a, ['path', 'File', str, true])

// ─── Google Drive ───────────────────────────────────────────────────
// Our own format (drive/runtime.ts): a list is a JSON array of picked files, a
// read leads with File / Modified / Link / Lines rows.

function modified(iso: unknown, now: number): string | null {
  if (typeof iso !== 'string') return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const d = new Date(t)
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return `Modified ${d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  })}`
}

function driveListItems(sent: string, now: number): ResultItem[] {
  const seen = new Set<string>()
  const items: ResultItem[] = []
  for (const o of completeJsonObjects(sent)) {
    const id = firstString(o, ['id'])
    const name = firstString(o, ['name'])
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const meta = modified(o.modified, now)
    const link = vendorLink('drive', o.url)
    items.push({ title: name, ...(meta ? { meta } : {}), ...(link ? { link } : {}) })
  }
  return items
}

function driveReadItems(sent: string, now: number): ResultItem[] {
  const name = /^File: (.+)$/m.exec(sent)?.[1]
  if (!name) return []
  const meta = [
    modified(/^Modified: (.+)$/m.exec(sent)?.[1], now),
    (() => {
      const span = /^Lines: (\d+)–(\d+) of \d+$/m.exec(sent)
      return span ? `lines ${span[1]}–${span[2]}` : null
    })(),
  ]
    .filter(Boolean)
    .join(' · ')
  const link = vendorLink('drive', /^Link: (\S+)$/m.exec(sent)?.[1])
  return [{ title: name, ...(meta ? { meta } : {}), ...(link ? { link } : {}) }]
}

// The card names the file the user picked, not its opaque id; an id no longer
// in the picked set shows as itself.
const driveReadArgs = (a: Record<string, unknown>) =>
  rangeArgs(a, [
    'id',
    'File',
    (v) => (typeof v === 'string' ? (pickedName(v) ?? v) : null),
    typeof a.id !== 'string' || pickedName(a.id) === undefined,
  ])

// ─── The presenters ─────────────────────────────────────────────────

export const CHAT_PRESENTERS: Readonly<Record<string, ToolPresenter>> = {
  linear__list_issues: {
    action: 'Search your Linear issues',
    done: 'Searched your Linear issues',
    noun: ['issue', 'issues'],
    args: (a) =>
      labelled(a, [
        ['query', 'Matching', quoted],
        ['assignee', 'Assigned to', (v) => (v === 'me' ? 'you' : str(v))],
        ['state', 'Status', str],
        ['team', 'Team', str],
        ['project', 'Project', str],
        ['label', 'Label', str],
        ['orderBy', 'Sorted by', (v) => (typeof v === 'string' ? (SORT_LABELS[v] ?? v) : null)],
        ['limit', 'At most', (v) => (typeof v === 'number' ? `${v} issues` : null)],
      ]),
    items: linearIssues,
  },
  linear__get_issue: {
    action: 'Read a Linear issue',
    done: 'Read a Linear issue',
    actionMany: (n) => `Read ${n} Linear issues`,
    noun: ['issue', 'issues'],
    args: (a) =>
      labelled(a, [['id', 'Issue', str]]).map((r) =>
        r.label === 'Issue' ? { ...r, mono: true } : r,
      ),
    items: linearIssue,
  },
  linear__list_projects: {
    action: 'List your Linear projects',
    done: 'Listed your Linear projects',
    noun: ['project', 'projects'],
  },
  notion__search: {
    action: 'Search your Notion pages',
    done: 'Searched your Notion pages',
    noun: ['page', 'pages'],
    args: (a) =>
      labelled(a, [
        ['query', 'Matching', quoted],
        ['page_size', 'At most', (v) => (typeof v === 'number' ? `${v} pages` : null)],
      ]),
    items: notionPages,
  },
  notion__fetch: {
    action: 'Read a Notion page',
    done: 'Read a Notion page',
    actionMany: (n) => `Read ${n} Notion pages`,
    noun: ['page', 'pages'],
    args: (a) => labelled(a, [['id', 'Page', str]]),
    items: notionPage,
  },
  drive__list: {
    action: 'List your Google Drive files',
    done: 'Listed your Google Drive files',
    noun: ['file', 'files'],
    args: (a) => labelled(a, [['query', 'Matching', quoted]]),
    items: driveListItems,
  },
  drive__read: {
    action: 'Read a Google Drive file',
    done: 'Read a Google Drive file',
    actionMany: (n) => `Read ${n} Google Drive files`,
    noun: ['file', 'files'],
    args: driveReadArgs,
    items: driveReadItems,
  },
  folder__list: {
    action: 'List your folder',
    done: 'Listed your folder',
    noun: ['file', 'files'],
    args: (a) =>
      labelled(a, [
        ['path', 'Folder', str],
        ['limit', 'At most', (v) => (typeof v === 'number' ? `${v} entries` : null)],
      ]).map((r) => (r.label === 'Folder' ? { ...r, mono: true } : r)),
    items: folderListItems,
  },
  folder__search: {
    action: 'Search your folder',
    done: 'Searched your folder',
    noun: ['file', 'files'],
    args: (a) =>
      labelled(a, [
        ['query', 'Matching', quoted],
        ['limit', 'At most', (v) => (typeof v === 'number' ? `${v} results` : null)],
      ]),
    items: folderSearchItems,
  },
  folder__read: {
    action: 'Read a file',
    done: 'Read a file',
    actionMany: (n) => `Read ${n} files`,
    noun: ['file', 'files'],
    args: readArgs,
    items: folderReadItems,
  },
}

// ─── What a card shows, presenter or not ────────────────────────────

export interface ToolView {
  vendor: ChatVendorId | null
  /** Connector label, e.g. "Linear". */
  connector: string
  action: string
  done: string
  /** The plural title for a batch of this tool, when the presenter has one. */
  actionMany: ((n: number) => string) | null
  presenter: ToolPresenter | null
}

export function toolView(name: string): ToolView {
  const parsed = parseConnectorToolName(name)
  // An uncurated name still says whose it is, by its prefix.
  const prefix = name.split('__')[0]
  const vendor = parsed?.vendorId ?? (isChatVendorId(prefix) ? prefix : null)
  const connector = vendor ? CONNECTOR_LABELS[vendor] : 'a connector'
  const presenter = CHAT_PRESENTERS[name] ?? null
  if (presenter)
    return {
      vendor,
      connector,
      action: presenter.action,
      done: presenter.done,
      actionMany: presenter.actionMany ?? null,
      presenter,
    }
  // The fallback's title never shows the raw id (chat/tool-vocabulary.ts);
  // the card still names the tool as it is, in mono, beside its arguments.
  return {
    vendor,
    connector,
    action: `Run “${humanizeToolId(name)}” in ${connector}`,
    done: `Used ${connector}`,
    actionMany: null,
    presenter: null,
  }
}

/**
 * A folded run's words for `n` of this tool's lookups (chat-messages 2b-ii):
 * a read's plural ("Read 3 Linear issues") or the done phrase, whose count a
 * search drops ("Searched your Linear issues"), split at the verb so a second
 * kind with the same verb can leave it out.
 */
export function summaryPhrase(name: string, n: number): StepPhrase {
  const view = toolView(name)
  // A read's plural title already reads as done: "Read 3 files".
  const text =
    n > 1 && view.actionMany && view.action === view.done ? view.actionMany(n) : view.done
  const at = text.indexOf(' ')
  return at < 0
    ? { verb: text, object: '' }
    : { verb: text.slice(0, at), object: text.slice(at + 1) }
}

export function argRows(name: string, a: Record<string, unknown>): ArgRow[] {
  const p = CHAT_PRESENTERS[name]
  if (p?.args) {
    try {
      return p.args(a)
    } catch {
      // Fall through to the raw view: it shows everything the call sends.
    }
  }
  return rawArgRows(a)
}

export type Extraction =
  | { kind: 'items'; items: ResultItem[] }
  /** No presenter reads this tool's results. */
  | { kind: 'none' }
  /** A presenter exists but found nothing it could list. */
  | { kind: 'failed' }

export function extractItems(name: string, sent: string, now = Date.now()): Extraction {
  const p = CHAT_PRESENTERS[name]
  if (!p?.items) return { kind: 'none' }
  try {
    const items = p.items(sent, now)
    return items.length > 0 ? { kind: 'items', items } : { kind: 'failed' }
  } catch {
    return { kind: 'failed' }
  }
}

/** Chip text: the id when there is one, else the title cut to about 24 characters. */
export function chipText(item: ResultItem): string {
  return item.id ?? shorten(item.title, 24)
}

/** "3 issues · 1,840 characters": what is sent, counted. */
export function countLine(name: string, sent: string, extraction: Extraction): string {
  const chars = `${sent.length.toLocaleString('en-US')} characters`
  if (extraction.kind === 'none') {
    // The fallback counts a list when the whole result is one.
    try {
      const v: unknown = JSON.parse(sent)
      if (Array.isArray(v)) return `${v.length} ${v.length === 1 ? 'item' : 'items'} · ${chars}`
    } catch {
      // Not a JSON list: characters only.
    }
  }
  if (extraction.kind !== 'items') return chars
  const noun = CHAT_PRESENTERS[name]?.noun ?? ['item', 'items']
  const n = extraction.items.length
  return `${n} ${n === 1 ? noun[0] : noun[1]} · ${chars}`
}
