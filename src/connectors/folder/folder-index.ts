// The local-folder connector's index: chunk and BM25-index the files the walk
// (walk.ts) keeps, notes as read and documents as extracted (extract.ts), and
// answer the chat tools. Pure over a structural,
// READ-ONLY handle type, so the worker, the in-process fallback and the tests
// all run this same code, and nothing here can write to the user's folder.

import { chunkText, CHUNKER_VERSION } from '../../rag/chunk.ts'
import { BM25, tokenize } from '../../rag/bm25.ts'
import { DEFAULT_CHUNK_PARAMS, type ChunkParams } from '../../rag/config.ts'
import { READ_WINDOW_CHARS, windowLines } from '../read-window.ts'
import { createFolderExtractor, type DocumentExtractor } from './extract.ts'
import { classifyFolder, type FolderProfile } from './profile.ts'
import { REDACTED, redactSecrets, SECRETS_VERSION } from './secrets.ts'
import {
  isDocumentKind,
  maxFileBytes,
  NOTE_EXTENSIONS,
  pathKey,
  walkFolder,
  type FileKind,
  type FolderDirectory,
  type SkipCounts,
  type WalkStop,
} from './walk.ts'

export const FOLDER_SEARCH_DEFAULT = 8
export const FOLDER_SEARCH_MAX = 12
/** So one long note can't fill every slot of a search. */
const PER_NOTE_MAX = 2
const SNIPPET_CHARS = 400
export const FOLDER_MAX_LINKS = 25
/**
 * A document's extracted text past this is not indexed; a read still reaches
 * all of it. Measured: the longest of 243 real PDFs extracted to 519k.
 */
export const FOLDER_MAX_DOCUMENT_CHARS = 1_000_000
/**
 * Extracted text across all documents (notes don't count, so a vault indexes
 * as it did before documents). About 3.5x a 1,000-PDF folder's text; it bounds
 * the worker's memory, the sealed index and the seal on the main thread.
 */
export const FOLDER_MAX_DOCUMENTS_CHARS = 50_000_000
/** A file's excerpt in folder__list. */
export const EXCERPT_CHARS = 100
/** folder__list entries (folders and files) shown by default, and at most. */
export const FOLDER_LIST_DEFAULT = 40
export const FOLDER_LIST_MAX = 60
/** A list's text, well under the façade's 12k cap whatever its paths and titles hold. */
export const FOLDER_LIST_CHARS = 10_000
const TITLE_CHARS = 120

function isNotFound(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError'
}

// ─── Index data (what is sealed at rest) ────────────────────────────

export interface IndexedChunk {
  heading: string
  text: string
}

/** An indexed file, a note or a document (the name is phase 1's). */
export interface IndexedNote {
  path: string
  kind: FileKind
  revision: string
  bytes: number
  /** The file's mtime, for folder__list. */
  modified: number
  /** Its first heading (an HTML page's <h1> or <title>), redacted; absent when none or the file name. */
  title?: string
  /** The start of its body, after frontmatter and leading headings, redacted; absent when there's none. */
  excerpt?: string
  /** A document's indexed characters, counted against FOLDER_MAX_DOCUMENTS_CHARS. */
  chars?: number
  /** Only the first FOLDER_MAX_DOCUMENT_CHARS of a document's text are indexed. */
  truncated?: true
  /** Chunked from the text with its secrets redacted (secrets.ts), never the raw text. */
  chunks: IndexedChunk[]
  /** Secrets redacted from it; absent when none. Kept so a reused note still counts. */
  redacted?: number
}

export type UnindexedReason = 'notext' | 'failed' | 'timeout'

/**
 * A document that passed every skip rule but gave no text to index, or whose
 * text didn't fit the documents' budget. Kept by revision so an unchanged one
 * isn't extracted again (and timed out again) on every check; a full re-index
 * tries it again. Never listed, never searched.
 */
export interface UnindexedFile {
  path: string
  revision: string
  reason: UnindexedReason | 'budget'
  /** `budget`: its text's length, to know without extracting it whether it fits yet. */
  chars?: number
}

export interface FolderIndexData {
  /**
   * 3: documents (PDF, DOCX, HTML), each file's kind, title, excerpt and mtime,
   * and the unindexed documents. A v2 index holds notes only, without those.
   */
  v: 3
  chunker: number
  params: ChunkParams
  /** The secret patterns the chunks were redacted with (SECRETS_VERSION). */
  secrets: number
  notes: IndexedNote[]
  unindexed: UnindexedFile[]
  skipped: SkipCounts
  stopped: WalkStop
  visited: number
  profile: FolderProfile
}

export function isCompatible(data: FolderIndexData | null): data is FolderIndexData {
  return (
    data !== null &&
    data.v === 3 &&
    data.secrets === SECRETS_VERSION &&
    data.chunker === CHUNKER_VERSION &&
    data.params.chunkTokens === DEFAULT_CHUNK_PARAMS.chunkTokens &&
    data.params.overlapTokens === DEFAULT_CHUNK_PARAMS.overlapTokens &&
    data.params.charsPerToken === DEFAULT_CHUNK_PARAMS.charsPerToken
  )
}

export function parseIndexData(json: string): FolderIndexData | null {
  try {
    const parsed = JSON.parse(json) as FolderIndexData
    return parsed &&
      Array.isArray(parsed.notes) &&
      Array.isArray(parsed.unindexed) &&
      isCompatible(parsed)
      ? parsed
      : null
  } catch {
    return null
  }
}

function basename(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? path : path.slice(slash + 1)
}

function stripExtension(name: string): string {
  const lower = name.toLowerCase()
  for (const ext of NOTE_EXTENSIONS) {
    if (lower.endsWith(ext)) return name.slice(0, name.length - ext.length)
  }
  return name
}

/** The name a file goes by when it has no title: its name without the extension. */
export function fileTitle(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

const UNTITLED = /^\(untitled chunk \d+\)$/

// YAML frontmatter, as Obsidian and static-site tools write it: `---` on the
// first line, closed by `---` (or YAML's `...`) on a line of its own.
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/
const HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/m

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Frontmatter only means something in Markdown. */
function body(kind: FileKind, text: string): string {
  return kind === 'markdown' ? text.replace(FRONTMATTER, '') : text
}

/**
 * The title folder__list shows, from already-redacted text: a note's or Word
 * document's first heading, an HTML page's own (`docTitle`, which is redacted
 * here, since a <title> is outside the body text), and none for a PDF, whose
 * metadata title is mostly the tool that made it. Absent when it would only
 * repeat the file name.
 */
export function titleOf(
  path: string,
  kind: FileKind,
  clean: string,
  docTitle?: string,
): string | undefined {
  let title = ''
  if (kind === 'html') title = docTitle ? redactSecrets(docTitle).text : ''
  else if (kind !== 'pdf') title = HEADING.exec(body(kind, clean))?.[1] ?? ''
  title = oneLine(title).slice(0, TITLE_CHARS)
  return title === '' || title === fileTitle(path) ? undefined : title
}

/**
 * The first EXCERPT_CHARS of a file's body, from already-redacted text: after
 * frontmatter, and after leading headings and blank lines (the title says
 * those). Absent when nothing is left, as for a note that is only frontmatter.
 */
export function excerptOf(kind: FileKind, clean: string): string | undefined {
  // Enough to fill an excerpt after any run of headings; not the whole file.
  const lines = body(kind, clean).slice(0, 20_000).split('\n')
  let i = 0
  while (i < lines.length && (lines[i].trim() === '' || HEADING_LINE.test(lines[i]))) i++
  const flat = oneLine(lines.slice(i).join(' '))
  if (flat === '') return undefined
  if (flat.length <= EXCERPT_CHARS) return flat
  const space = flat.lastIndexOf(' ', EXCERPT_CHARS)
  return `${flat.slice(0, space > EXCERPT_CHARS / 2 ? space : EXCERPT_CHARS)}…`
}

export function chunkNote(path: string, text: string): IndexedChunk[] {
  const title = stripExtension(basename(path))
  return chunkText(text, DEFAULT_CHUNK_PARAMS).map((c) => ({
    heading: UNTITLED.test(c.title) ? title : c.title,
    text: c.text,
  }))
}

export interface BuildReport {
  mode: 'full' | 'incremental'
  notes: number
  chunks: number
  added: number
  changed: number
  removed: number
  /** Files whose revision matched and whose chunks were reused unread. */
  reused: number
  /** Whether the unindexed documents differ from the ones built against. */
  unindexedChanged: boolean
  noteBytes: number
  /** Indexed files by kind. */
  byKind: Record<FileKind, number>
  skipped: SkipCounts
  stopped: WalkStop
  visited: number
  /** Secrets redacted across every indexed file. */
  redacted: number
  profile: FolderProfile
  ms: { walk: number; read: number; chunk: number }
}

export interface BuildOptions {
  now?: () => number
  /** Extracts documents. Absent: one is made for this build and disposed after it. */
  extractor?: DocumentExtractor
  /** After each file the walk kept: how many are done, of how many. */
  onProgress?: (done: number, total: number) => void
  /** The documents' text budgets; tests lower them, everything else takes the defaults. */
  limits?: DocumentLimits
}

export interface DocumentLimits {
  documentChars: number
  documentsChars: number
}

const DEFAULT_DOCUMENT_LIMITS: DocumentLimits = {
  documentChars: FOLDER_MAX_DOCUMENT_CHARS,
  documentsChars: FOLDER_MAX_DOCUMENTS_CHARS,
}

function emptyByKind(): Record<FileKind, number> {
  return { markdown: 0, text: 0, pdf: 0, docx: 0, html: 0 }
}

function unindexedKey(list: readonly UnindexedFile[]): string {
  return list.map((u) => `${u.path}\0${u.revision}\0${u.reason}`).join('\n')
}

/**
 * Re-index against `prev`: a file whose path and revision are unchanged keeps
 * its chunks without its bytes being read again, and a document that gave no
 * text keeps its reason without being extracted again. A `prev` built under
 * other chunking is ignored (full re-index), since its boundaries no longer match.
 */
export async function buildIndex(
  root: FolderDirectory,
  prev: FolderIndexData | null,
  opts: BuildOptions = {},
): Promise<{ data: FolderIndexData; report: BuildReport }> {
  const now = opts.now ?? (() => performance.now())
  const limits = opts.limits ?? DEFAULT_DOCUMENT_LIMITS
  const compatible = isCompatible(prev)
  const reusable = compatible ? new Map(prev.notes.map((n) => [n.path, n])) : null
  const unreadable = compatible ? new Map(prev.unindexed.map((u) => [u.path, u])) : null
  const own: { extractor: DocumentExtractor | null } = { extractor: null }
  const extractor = () => opts.extractor ?? (own.extractor ??= createFolderExtractor())
  const t0 = now()
  const walked = await walkFolder(root)
  const walkMs = now() - t0
  const skipped = walked.skipped
  let readMs = 0
  let chunkMs = 0
  let added = 0
  let changed = 0
  let reused = 0
  // Documents' text so far. Once one doesn't fit, no later document is
  // extracted, and the one that didn't is recorded with its length: a folder
  // over budget isn't re-extracted on every check.
  let docChars = 0
  let docsFull = false
  const notes: IndexedNote[] = []
  const unindexed: UnindexedFile[] = []
  const total = walked.notes.length
  try {
    for (let i = 0; i < total; i++) {
      opts.onProgress?.(i, total)
      const w = walked.notes[i]
      const doc = isDocumentKind(w.kind)
      const before = reusable?.get(w.path)
      if (before && before.revision === w.revision && before.kind === w.kind) {
        if (doc) {
          const chars = before.chars ?? 0
          if (docsFull || docChars + chars > limits.documentsChars) {
            docsFull = true
            skipped.budget++
            continue
          }
          docChars += chars
        }
        notes.push(before)
        reused++
        continue
      }
      const failed = unreadable?.get(w.path)
      if (doc && failed && failed.revision === w.revision) {
        const fits =
          failed.reason === 'budget' &&
          !docsFull &&
          docChars + (failed.chars ?? 0) <= limits.documentsChars
        // Room for it now (other documents went): extract it again below.
        if (!fits) {
          if (failed.reason === 'budget') docsFull = true
          unindexed.push(failed)
          skipped[failed.reason]++
          continue
        }
      }
      if (doc && docsFull) {
        skipped.budget++
        continue
      }
      const r0 = now()
      let raw: string
      let docTitle: string | undefined
      try {
        if (!doc) {
          raw = await w.text()
        } else {
          const out = await extractor().extract(w.kind as 'pdf' | 'docx' | 'html', await w.bytes())
          if (!out.ok) {
            unindexed.push({ path: w.path, revision: w.revision, reason: out.reason })
            skipped[out.reason]++
            readMs += now() - r0
            continue
          }
          raw = out.text
          docTitle = out.title
        }
      } catch (err) {
        if (isNotFound(err)) {
          skipped.gone++
          continue
        }
        throw err
      }
      const c0 = now()
      readMs += c0 - r0
      // Before chunking, and before a document's text is cut to its cap (a
      // cut could leave a secret's start too short to match): nothing
      // downstream (chunks, BM25, snippets, titles, excerpts, the sealed copy)
      // ever holds the raw secret.
      const clean = redactSecrets(raw)
      let text = clean.text
      let truncated = false
      if (doc) {
        if (text.length > limits.documentChars) {
          text = text.slice(0, limits.documentChars)
          truncated = true
        }
        if (docChars + text.length > limits.documentsChars) {
          docsFull = true
          unindexed.push({
            path: w.path,
            revision: w.revision,
            reason: 'budget',
            chars: text.length,
          })
          skipped.budget++
          continue
        }
        docChars += text.length
      }
      const title = titleOf(w.path, w.kind, text, docTitle)
      const excerpt = excerptOf(w.kind, text)
      notes.push({
        path: w.path,
        kind: w.kind,
        revision: w.revision,
        bytes: w.size,
        modified: w.lastModified,
        ...(title !== undefined ? { title } : {}),
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(doc ? { chars: text.length } : {}),
        ...(truncated ? { truncated: true as const } : {}),
        chunks: chunkNote(w.path, text),
        ...(clean.count > 0 ? { redacted: clean.count } : {}),
      })
      if (before) changed++
      else added++
      chunkMs += now() - c0
    }
  } finally {
    own.extractor?.dispose()
  }
  opts.onProgress?.(total, total)
  const kept = new Set(notes.map((n) => n.path))
  const removed = reusable ? [...reusable.keys()].filter((p) => !kept.has(p)).length : 0
  const byKind = emptyByKind()
  for (const n of notes) byKind[n.kind]++
  const profile = classifyFolder(walked.markers, {
    notes: notes.length,
    code: skipped.code,
  })
  const data: FolderIndexData = {
    v: 3,
    chunker: CHUNKER_VERSION,
    params: DEFAULT_CHUNK_PARAMS,
    secrets: SECRETS_VERSION,
    notes,
    unindexed,
    skipped,
    stopped: walked.stopped,
    visited: walked.visited,
    profile,
  }
  return {
    data,
    report: {
      mode: reusable ? 'incremental' : 'full',
      notes: notes.length,
      chunks: notes.reduce((n, note) => n + note.chunks.length, 0),
      added,
      changed,
      removed,
      reused,
      unindexedChanged: !compatible || unindexedKey(prev.unindexed) !== unindexedKey(unindexed),
      noteBytes: notes.reduce((n, note) => n + note.bytes, 0),
      byKind,
      skipped,
      stopped: walked.stopped,
      visited: walked.visited,
      redacted: notes.reduce((n, note) => n + (note.redacted ?? 0), 0),
      profile,
      ms: { walk: walkMs, read: readMs, chunk: chunkMs },
    },
  }
}

/** Whether a rebuilt index differs from the one it was built against. */
export function indexChanged(report: BuildReport): boolean {
  return (
    report.mode === 'full' ||
    report.added + report.changed + report.removed > 0 ||
    report.unindexedChanged
  )
}

// ─── Paths ──────────────────────────────────────────────────────────

/**
 * A second line behind the exact-match lookup: a segment that could step out
 * of the folder or name nothing is refused before any lookup. The walk skips
 * names carrying these, so this refuses nothing the index could hold.
 */
export function hasUnsafeSegment(path: string): boolean {
  if (path.includes('\\') || path.includes('\0')) return true
  return path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
}

// ─── Wikilinks ──────────────────────────────────────────────────────

// [[target]], [[target|alias]], [[target#heading]], ![[embed]]
const WIKILINK = /!?\[\[([^\]|#\n]*)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g

export function wikilinkTargets(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const m of text.matchAll(WIKILINK)) {
    const target = m[1].trim()
    if (target === '' || seen.has(target)) continue
    seen.add(target)
    out.push(target)
  }
  return out
}

// ─── Search + read ──────────────────────────────────────────────────

export interface SearchHit {
  path: string
  heading: string
  snippet: string
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * The SNIPPET_CHARS-wide window of `text` holding the most query-term hits,
 * so a snippet shows why the chunk matched rather than its first lines.
 */
export function snippetFor(text: string, terms: ReadonlySet<string>): string {
  const flat = collapse(text)
  if (flat.length <= SNIPPET_CHARS) return flat
  const hits: number[] = []
  for (const m of flat.matchAll(/[A-Za-z0-9]+/g)) {
    if (terms.has(m[0].toLowerCase())) hits.push(m.index)
  }
  let best = 0
  let bestCount = 0
  for (let i = 0, j = 0; i < hits.length; i++) {
    while (j < hits.length && hits[j] < hits[i] + SNIPPET_CHARS) j++
    if (j - i > bestCount) {
      bestCount = j - i
      best = hits[i]
    }
  }
  // Start a little before the first hit, on a word boundary.
  let start = Math.max(0, best - 40)
  if (start > 0) {
    const sp = flat.indexOf(' ', start)
    start = sp >= 0 && sp < best ? sp + 1 : best
  }
  start = Math.min(start, flat.length - SNIPPET_CHARS)
  const body = flat.slice(start, start + SNIPPET_CHARS)
  return `${start > 0 ? '…' : ''}${body}${start + SNIPPET_CHARS < flat.length ? '…' : ''}`
}

/** Lines to read: 1-based and inclusive, either end open. Validated integers. */
export interface LineRange {
  startLine?: number
  endLine?: number
}

export type ReadOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: 'not-indexed' | 'gone' }
  /** Over its kind's cap now (it was under when indexed). `limit`: that cap in bytes. */
  | { ok: false; reason: 'too-large'; limit: number }
  /** A document that gave no text when read now. */
  | { ok: false; reason: 'unreadable'; cause: UnindexedReason }
  /** The range starts past the end, or ends before it starts. `lines`: how many there are. */
  | { ok: false; reason: 'bad-range'; lines: number }

/** A file's lines as an editor numbers them: a final newline doesn't start another. */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** A loaded index: the BM25 ranking over every chunk, and the path allowlist. */
export class FolderSearchIndex {
  private readonly bm25: BM25
  private readonly chunkNote: number[] = []
  private readonly chunks: IndexedChunk[] = []
  private readonly byPath = new Map<string, IndexedNote>()
  /** Lower-cased basename without extension → paths, shortest first. */
  private readonly byName = new Map<string, string[]>()

  constructor(readonly data: FolderIndexData) {
    const corpus: string[] = []
    data.notes.forEach((note, n) => {
      this.byPath.set(pathKey(note.path), note)
      // Composed like every lookup key: macOS names arrive decomposed.
      const name = pathKey(stripExtension(basename(note.path))).toLowerCase()
      const list = this.byName.get(name) ?? []
      list.push(note.path)
      this.byName.set(name, list)
      for (const chunk of note.chunks) {
        this.chunkNote.push(n)
        this.chunks.push(chunk)
        // Path and heading ride in the scored text, so a note is found by its
        // title and folder as well as by its body.
        corpus.push(`${note.path}\n${chunk.heading}\n${chunk.text}`)
      }
    })
    for (const list of this.byName.values()) {
      list.sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
    }
    this.bm25 = new BM25(corpus)
  }

  get noteCount(): number {
    return this.data.notes.length
  }

  get chunkCount(): number {
    return this.chunks.length
  }

  search(query: string, limit = FOLDER_SEARCH_DEFAULT): SearchHit[] {
    const n = Number.isFinite(limit) ? Math.floor(limit) : FOLDER_SEARCH_DEFAULT
    const k = Math.min(FOLDER_SEARCH_MAX, Math.max(1, n))
    const terms = new Set(tokenize(query))
    if (terms.size === 0) return []
    const perNote = new Map<number, number>()
    const hits: SearchHit[] = []
    for (const { idx, score } of this.bm25.rank(query)) {
      if (score <= 0 || hits.length >= k) break
      const n = this.chunkNote[idx]
      const used = perNote.get(n) ?? 0
      if (used >= PER_NOTE_MAX) continue
      perNote.set(n, used + 1)
      const chunk = this.chunks[idx]
      hits.push({
        path: this.data.notes[n].path,
        heading: chunk.heading,
        snippet: snippetFor(chunk.text, terms),
      })
    }
    return hits
  }

  /** The indexed note `path` names exactly, or null. Never a fuzzy match. */
  lookup(path: string): IndexedNote | null {
    if (typeof path !== 'string' || hasUnsafeSegment(path)) return null
    return this.byPath.get(pathKey(path)) ?? null
  }

  /**
   * The folder at `path` (the whole folder when absent or empty): its
   * subfolders with how many files each holds, and its own files. Only
   * indexed files exist here, so nothing skipped, excluded or unreadable is
   * ever named. `rootName`: the picked folder's own name, for the overview.
   */
  list(rootName: string, path?: string, limit?: number): ListOutcome {
    const want = (path ?? '').replace(/^\/+|\/+$/g, '')
    if (want !== '' && hasUnsafeSegment(want)) return { ok: false, reason: 'not-found' }
    const key = pathKey(want)
    const prefix = key === '' ? '' : `${key}/`
    const n =
      typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : FOLDER_LIST_DEFAULT
    const max = Math.min(FOLDER_LIST_MAX, Math.max(1, n))
    const depth = want === '' ? 0 : want.split('/').length
    const files: IndexedNote[] = []
    /** Subfolder key → its spelling in the index, and the files anywhere under it. */
    const folders = new Map<string, { path: string; files: number }>()
    const byKind = emptyByKind()
    const all: IndexedNote[] = []
    // The index's own spelling of the folder asked for (macOS names are
    // decomposed; the model may have echoed them composed), so every path
    // the list gives reads back exactly as written.
    let spelled = want
    for (const note of this.data.notes) {
      const k = pathKey(note.path)
      if (!k.startsWith(prefix)) continue
      const segments = note.path.split('/')
      if (depth > 0) spelled = segments.slice(0, depth).join('/')
      byKind[note.kind]++
      all.push(note)
      const rest = k.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash < 0) {
        files.push(note)
        continue
      }
      const sub = rest.slice(0, slash)
      const entry = folders.get(sub)
      if (entry) entry.files++
      else folders.set(sub, { path: segments.slice(0, depth + 1).join('/'), files: 1 })
    }
    const total = files.length + [...folders.values()].reduce((t, f) => t + f.files, 0)
    if (total === 0) {
      if (key !== '' && this.lookup(want)) return { ok: false, reason: 'is-file' }
      if (key !== '') return { ok: false, reason: 'not-found' }
    }
    const subfolders = [...folders.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    )
    return {
      ok: true,
      text: formatList({
        name: want === '' ? rootName : `${spelled}/`,
        overview: want === '' ? { profile: this.data.profile, data: this.data } : null,
        total,
        byKind,
        folders: subfolders,
        files,
        all,
        max,
      }),
    }
  }

  /** Obsidian's rule: a bare name resolves to the shortest path with that basename. */
  resolveLink(target: string): string | null {
    const t = target.replace(/^\/+/, '')
    const direct = this.lookup(t) ?? this.lookup(`${t}.md`)
    if (direct) return direct.path
    if (t.includes('/')) {
      const suffix = `/${pathKey(t).toLowerCase()}`
      const matches = this.data.notes
        .map((n) => n.path)
        .filter((p) => {
          const key = `/${pathKey(stripExtension(p)).toLowerCase()}`
          return key.endsWith(suffix) || `/${pathKey(p).toLowerCase()}`.endsWith(suffix)
        })
        .sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
      return matches[0] ?? null
    }
    return this.byName.get(pathKey(stripExtension(t)).toLowerCase())?.[0] ?? null
  }

  /**
   * The file at an indexed path, re-read from the folder (a document is
   * extracted again): resolved one walked name at a time from the root, so
   * the only files reachable are ones the walk itself listed. At most
   * `window` characters of lines come back (the turn budget's share), cut at a
   * line, with a note naming the line to read on from.
   */
  async read(
    root: FolderDirectory,
    path: string,
    range: LineRange = {},
    extractor?: DocumentExtractor,
    window: number = READ_WINDOW_CHARS,
  ): Promise<ReadOutcome> {
    const note = this.lookup(path)
    if (!note) return { ok: false, reason: 'not-indexed' }
    const segments = note.path.split('/')
    const name = segments.pop()!
    let text: string
    try {
      let dir = root
      for (const seg of segments) dir = await dir.getDirectoryHandle(seg)
      const file = await (await dir.getFileHandle(name)).getFile()
      const limit = maxFileBytes(note.kind)
      if (file.size > limit) return { ok: false, reason: 'too-large', limit }
      if (isDocumentKind(note.kind)) {
        if (!extractor) throw new Error('reading a document needs an extractor')
        const out = await extractor.extract(note.kind, await file.arrayBuffer())
        if (!out.ok) return { ok: false, reason: 'unreadable', cause: out.reason }
        text = out.text
      } else {
        text = await file.text()
      }
    } catch (err) {
      if (isNotFound(err)) return { ok: false, reason: 'gone' }
      throw err
    }
    // The whole file, before any range: a key block that straddles the
    // range's first line is still recognised as one. Redaction keeps the
    // line count, so the range means the same lines as the file on disk (for
    // a document, as its extracted text).
    const { text: clean, count } = redactSecrets(text)
    const doc = isDocumentKind(note.kind)
    // A document's lines are its extractor's (a PDF page, a minified page's
    // one line), not a file's on disk: a very long one is split, so a read can
    // reach all of it. A note's lines stay as an editor numbers them.
    const lines = doc ? wrapLines(splitLines(clean), DOCUMENT_LINE_CHARS) : splitLines(clean)
    const ranged = range.startLine !== undefined || range.endLine !== undefined
    const start = range.startLine ?? 1
    const end = Math.min(range.endLine ?? lines.length, lines.length)
    if (ranged && (start > lines.length || end < start)) {
      return { ok: false, reason: 'bad-range', lines: lines.length }
    }
    const resolve = (t: string) => this.resolveLink(t)
    if (lines.length === 0) {
      return { ok: true, text: formatNote(note.path, note.kind, '', resolve, { redacted: count }) }
    }
    // Room for the rows above the text: the most they can be is with the
    // links of every requested line; the links shown are those of the lines
    // that fit, never more.
    const requested = lines.slice(start - 1, end).join('\n')
    const withRequested = formatNote(note.path, note.kind, requested, resolve, {
      span: { start, end, total: lines.length },
      redacted: count,
    })
    const head = withRequested.length - requested.length
    const room = Math.max(0, window - 160 - head)
    const w = windowLines(lines, start, end, room, 'folder__read')
    if (!ranged && w.note === null) {
      return {
        ok: true,
        text: formatNote(note.path, note.kind, clean, resolve, { redacted: count }),
      }
    }
    // Only the secrets in these lines: markers here that the file doesn't
    // itself spell out (line numbers match, since redaction keeps them). A
    // document's split lines don't line up with its raw text, so there the
    // file's own spellings are taken off the whole count.
    const inPart = doc
      ? Math.max(0, markers(w.text) - markers(text))
      : markers(w.text) -
        markers(
          splitLines(text)
            .slice(start - 1, w.last)
            .join('\n'),
        )
    const out = formatNote(note.path, note.kind, w.text, resolve, {
      span: { start, end: w.last, total: lines.length },
      redacted: inPart,
    })
    return { ok: true, text: w.note ? `${out}\n\n${w.note}` : out }
  }
}

/**
 * A document's longest line: well inside one read's room, so every line of a
 * document fits a read whole.
 */
export const DOCUMENT_LINE_CHARS = 8_000

/** Lines longer than `max` split at the last space before it (or at `max`, with none). */
export function wrapLines(lines: readonly string[], max: number): string[] {
  const out: string[] = []
  for (let line of lines) {
    while (line.length > max) {
      const space = line.lastIndexOf(' ', max)
      const cut = space > 0 ? space : max
      out.push(line.slice(0, cut))
      line = line.slice(space > 0 ? cut + 1 : cut)
    }
    out.push(line)
  }
  return out
}

function markers(text: string): number {
  return text.split(REDACTED).length - 1
}

/** How a read names each kind (the same labels as drive__read). */
export const KIND_LABELS: Readonly<Record<FileKind, string>> = {
  markdown: 'Markdown',
  text: 'Text',
  pdf: 'PDF',
  docx: 'Word document',
  html: 'HTML',
}

/**
 * Links first, so a note long enough to be cut still shows where it leads.
 * For part of a file, `text` is those lines and `span` says which, and the
 * links are the ones in those lines. Only notes have [[wikilinks]]. `redacted`:
 * secrets withheld from `text`, said up front so the model doesn't tell the
 * user the file has none.
 */
export function formatNote(
  path: string,
  kind: FileKind,
  text: string,
  resolve: (target: string) => string | null,
  opts: { span?: { start: number; end: number; total: number }; redacted?: number } = {},
): string {
  const { span, redacted = 0 } = opts
  const targets = isDocumentKind(kind) ? [] : wikilinkTargets(text)
  const lines = [`Path: ${path}`, `Type: ${KIND_LABELS[kind]}`]
  if (span) lines.push(`Lines: ${span.start}–${span.end} of ${span.total}`)
  if (redacted > 0) {
    lines.push(
      `Redacted: ${redacted} secret${redacted === 1 ? '' : 's'}, withheld from you; the file on ` +
        'disk has them.',
    )
  }
  if (targets.length > 0) {
    lines.push(`Links (${targets.length}):`)
    for (const target of targets.slice(0, FOLDER_MAX_LINKS)) {
      const to = resolve(target)
      lines.push(`- [[${target}]] → ${to ?? 'not in the folder'}`)
    }
    if (targets.length > FOLDER_MAX_LINKS) {
      lines.push(`- … ${targets.length - FOLDER_MAX_LINKS} more`)
    }
  }
  return `${lines.join('\n')}\n\n${text}`
}

export type ListOutcome =
  | { ok: true; text: string }
  /** `is-file`: the path names an indexed file, not a folder. */
  | { ok: false; reason: 'not-found' | 'is-file' }

const LIST_KIND_LABELS: Readonly<Record<FileKind, string>> = {
  markdown: 'Markdown',
  text: 'text',
  pdf: 'PDF',
  docx: 'Word',
  html: 'HTML',
}

function files(n: number): string {
  return `${n.toLocaleString('en-US')} file${n === 1 ? '' : 's'}`
}

function kindCounts(total: number, byKind: Record<FileKind, number>): string {
  const parts = (Object.keys(LIST_KIND_LABELS) as FileKind[])
    .filter((k) => byKind[k] > 0)
    .map((k) => `${byKind[k].toLocaleString('en-US')} ${LIST_KIND_LABELS[k]}`)
  // "in all": the count is the whole folder's, subfolders included, not its top level.
  return parts.length > 0 ? `${files(total)} in all: ${parts.join(', ')}` : files(total)
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function day(ms: number): string {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : 'unknown'
}

/**
 * What the folder holds that search can't reach, by reason, so the model can
 * tell the user what it couldn't read. Counts only, never a name. Left out on
 * purpose: files the user or the rules excluded (hidden, .gitignore'd,
 * dependency folders, key files), which were never meant to be read.
 */
export function notSearchable(data: FolderIndexData): string | null {
  const s = data.skipped
  const scans = data.unindexed.filter((u) => u.reason === 'notext')
  const allPdf = scans.length > 0 && scans.every((u) => fileKindOf(u.path) === 'pdf')
  const parts: string[] = []
  const add = (n: number | undefined, one: string, many: string = one) => {
    if (n) parts.push(`${n.toLocaleString('en-US')} ${n === 1 ? one : many}`)
  }
  if (allPdf) add(s.notext, 'scanned PDF (no text)', 'scanned PDFs (no text)')
  else add(s.notext, 'document with no text (a scan)', 'documents with no text (scans)')
  add(s.size, 'too large')
  add(s.failed, "couldn't be read")
  add(s.timeout, 'took too long to read')
  add(s.budget, 'over the index size limit')
  add(s.code, "code file (code isn't searched yet)", "code files (code isn't searched yet)")
  add(s.type, 'of an unsupported type', 'of unsupported types (images, spreadsheets and others)')
  add(s.name, "with a name that can't be read", "with names that can't be read")
  if (data.stopped === 'notes') parts.push('the rest past the 10,000-file limit')
  if (data.stopped === 'scan') parts.push('the rest of a folder too large to scan fully')
  return parts.length > 0 ? `Not searchable: ${parts.join(', ')}.` : null
}

function fileKindOf(path: string): FileKind | null {
  const dot = path.lastIndexOf('.')
  const ext = dot < 0 ? '' : path.slice(dot + 1).toLowerCase()
  return ext === 'pdf'
    ? 'pdf'
    : ext === 'docx'
      ? 'docx'
      : ext === 'html' || ext === 'htm'
        ? 'html'
        : null
}

interface ListView {
  name: string
  overview: { profile: FolderProfile; data: FolderIndexData } | null
  total: number
  byKind: Record<FileKind, number>
  folders: ReadonlyArray<{ path: string; files: number }>
  files: readonly IndexedNote[]
  /** Every file under the folder, for an overview that can show them all. */
  all?: readonly IndexedNote[]
  max: number
}

function fileEntry(note: IndexedNote): string {
  const title = oneLine(note.title ?? fileTitle(note.path))
  const lines = [
    `- path: ${note.path}`,
    `  ${title} · ${KIND_LABELS[note.kind]} · ${size(note.bytes)} · modified ${day(note.modified)}`,
  ]
  if (note.excerpt) lines.push(`  excerpt: ${note.excerpt}`)
  return lines.join('\n')
}

/**
 * Folders first, then files, until `max` entries or FOLDER_LIST_CHARS, then
 * how many more there are and how to see them.
 */
export function formatList(view: ListView): string {
  const head: string[] = []
  if (view.overview) {
    head.push(
      `Folder: ${view.name} (${view.overview.profile}) · ${kindCounts(view.total, view.byKind)}`,
    )
    const missing = notSearchable(view.overview.data)
    if (missing) head.push(missing)
  } else {
    head.push(`Folder: ${view.name} · ${kindCounts(view.total, view.byKind)}`)
  }
  const tail = 'Use folder__read with a path to read a file; read several at once.'
  // A folder small enough to show whole is shown whole: one call answers
  // "what's in here?", and the model goes straight to reading, instead of
  // spending its lookups listing subfolders one by one.
  if (view.overview && view.all && view.all.length > 0 && view.all.length <= view.max) {
    const all = [...view.all]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map(fileEntry)
    const whole = [...head, '', `All files (${all.length}):`, ...all, '', tail].join('\n')
    if (whole.length <= FOLDER_LIST_CHARS) return whole
  }
  const entries: Array<{ section: 'folders' | 'files'; text: string }> = [
    ...view.folders.map((f) => ({
      section: 'folders' as const,
      text: `- ${f.path}/ · ${files(f.files)}`,
    })),
    ...view.files.map((note) => ({ section: 'files' as const, text: fileEntry(note) })),
  ]
  const out: string[] = [...head]
  // Room for the section headings, the "more" line and the tail.
  let used = head.join('\n').length + tail.length + 200
  let shown = 0
  let section: 'folders' | 'files' | null = null
  for (const entry of entries) {
    if (shown >= view.max || used + entry.text.length + 1 > FOLDER_LIST_CHARS) break
    if (entry.section !== section) {
      section = entry.section
      const heading =
        section === 'folders'
          ? `Folders (${view.folders.length}):`
          : `Files ${view.overview ? 'at the top' : 'here'} (${view.files.length}):`
      out.push('', heading)
      used += heading.length + 2
    }
    out.push(entry.text)
    used += entry.text.length + 1
    shown++
  }
  if (entries.length === 0) out.push('', 'No files here.')
  const more = entries.length - shown
  if (more > 0) {
    out.push(
      '',
      `[${more.toLocaleString('en-US')} more not shown: list a subfolder to see them, or use folder__search.]`,
    )
  }
  out.push('', tail)
  return out.join('\n')
}

export function formatSearch(hits: readonly SearchHit[]): string {
  if (hits.length === 0) {
    return (
      'No files matched. Matching is by keyword, so try other distinctive words from the ' +
      "question, or tell the user the folder doesn't seem to cover it."
    )
  }
  const lines = [
    `${hits.length} matching passage${hits.length === 1 ? '' : 's'} from the local folder. ` +
      'Use folder__read with a path to read a file.',
  ]
  hits.forEach((h, i) => {
    lines.push(
      '',
      `${i + 1}. path: ${h.path}`,
      `   heading: ${h.heading}`,
      `   snippet: ${h.snippet}`,
    )
  })
  return lines.join('\n')
}
