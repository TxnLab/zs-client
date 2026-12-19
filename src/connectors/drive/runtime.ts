// Google Drive behind the chat façade's runtime contract, like the local
// folder: `listTools` returns our own two definitions, and `callTool` runs
// against the sealed picked set and Drive's REST API. So curation, the
// executor allowlist, budgets, the output cap, approvals, review, taint and
// the attested gate apply to `drive__*` with no Drive-specific path.
//
// The picked set is the whole readable set (design 1d). `read` refuses any id
// that isn't in it before anything is sent to Google, even though Drive would
// serve a file the app was granted some other way. It never throws: every
// failure is one of the runtime's failure kinds or our own wording.

import type { CallToolResult, Tool } from '@modelcontextprotocol/client'

import type { DocumentMime } from '../../state/conversation/response-item.ts'
import type { ChatVendorId } from '../chat-allowlist.ts'
import { connectorsKey, type ConnectorsKey } from '../codec-store.ts'
import type { CallOptions, ConnectorRuntime, RuntimeResult } from '../mcp-runtime.ts'
import { readWindowFor } from '../read-window.ts'
import {
  DriveApiError,
  downloadFile,
  exportFile,
  getMeta,
  type DriveApiDeps,
  type DriveMeta,
} from './api.ts'
import type { DriveToken } from './gis.ts'
import {
  DRIVE_MAX_DOWNLOAD_BYTES,
  DRIVE_MAX_EXPORT_BYTES,
  formatRead,
  GOOGLE_DOC,
  GOOGLE_SHEET,
  GOOGLE_SLIDES,
  readPlan,
  typeLabel,
} from './read.ts'
import { driveConfig } from './config.ts'
import { driveSession } from './session.ts'
import {
  loadDrive,
  pickedByOtherAccount,
  updatePickedMeta,
  type DriveRecord,
  type PickedFile,
} from './store.ts'

/** A file's metadata older than this (in this tab) is re-read on a list. */
export const META_STALE_MS = 5 * 60_000
const META_CONCURRENCY = 4
/** A token this close to expiry isn't presented: it would only draw a 401. */
const TOKEN_SKEW_MS = 60_000
const TEXT_CACHE_SIZE = 4
const MAX_QUERY_CHARS = 200

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
type MetaUpdate = Pick<PickedFile, 'id' | 'name' | 'mimeType' | 'modifiedTime' | 'size'>

export interface DriveRuntimeDeps {
  key: () => ConnectorsKey | null
  configured: () => boolean
  load: (key: ConnectorsKey) => Promise<DriveRecord | null>
  updateMeta: (key: ConnectorsKey, metas: MetaUpdate[]) => Promise<unknown>
  /** A token request already under way (the Send click's re-issue). */
  pendingToken: () => Promise<DriveToken | null> | null
  /** The session re-reads the picked set after the runtime wrote to it. */
  onPickedChanged?: () => void
  extract: (blob: Blob, mime: DocumentMime) => Promise<string>
  fetchImpl?: FetchLike
  now?: () => number
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false } as const

export const DRIVE_TOOLS: readonly Tool[] = [
  {
    name: 'list',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
]

/** The file's page at Google, built from its id: never a URL a response supplied. */
export function driveLink(id: string, mimeType: string): string {
  const safe = encodeURIComponent(id)
  switch (mimeType) {
    case GOOGLE_DOC:
      return `https://docs.google.com/document/d/${safe}/edit`
    case GOOGLE_SHEET:
      return `https://docs.google.com/spreadsheets/d/${safe}/edit`
    case GOOGLE_SLIDES:
      return `https://docs.google.com/presentation/d/${safe}/edit`
    default:
      return `https://drive.google.com/file/d/${safe}/view`
  }
}

export const NOT_PICKED_TEXT =
  "That file isn't one the user picked, so it was not read. Only the user's picked files can " +
  'be read, by an id exactly as given. If the user wants another file, tell them to pick it in ' +
  'Google Drive first.'

// The refusal names the readable files. List results aren't kept in the chat,
// so on a later turn a model remembers a file but not its id and guesses one;
// with the ids here it retries straight away rather than spending its last
// tool round on drive__list (seen live). From the sealed set, so still nothing
// reaches Google.
export function notPickedText(record: DriveRecord): string {
  const readable = record.picked
    .filter((p) => !pickedByOtherAccount(record, p))
    .map((p) => ({ id: p.id, name: p.name }))
  if (readable.length === 0) return NOT_PICKED_TEXT
  return `${NOT_PICKED_TEXT} The picked files, by id:\n${JSON.stringify(readable, null, 1)}`
}
export const OTHER_ACCOUNT_TEXT =
  'That file was picked with a different Google account than the one connected now, so it ' +
  'was not read. Tell the user to reconnect Google Drive with that account, or pick the file ' +
  'again.'

function text(value: string, isError = false): RuntimeResult<CallToolResult> {
  return {
    ok: true,
    value: { content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) },
  }
}

function fileText(failure: DriveApiError['kind']): string | null {
  switch (failure) {
    case 'no-access':
      return (
        'Google Drive no longer lets this app open that file (it was deleted, its sharing ' +
        'changed, or access was removed). Tell the user to pick it again if they still want it read.'
      )
    case 'too-large':
      return 'That file is too large to read (Google Drive exports at most 10 MB).'
    case 'not-downloadable':
      return "Google Drive doesn't allow that file to be downloaded, so it can't be read."
    case 'blocked-by-admin':
      return "The user's Google Workspace administrator doesn't allow this app to read that file."
    default:
      return null
  }
}

function lineArg(v: unknown): number | undefined | null {
  if (v === undefined) return undefined
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null
}

class Deadline extends Error {}

function bounded<T>(work: Promise<T>, opts: CallOptions): Promise<T> {
  const { signal, timeoutMs } = opts
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const timer =
      timeoutMs !== undefined ? setTimeout(() => reject(new Deadline()), timeoutMs) : undefined
    const onAbort = () => reject(new DOMException('aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    })
  })
}

class Refusal extends Error {
  constructor(readonly failure: 'disconnected' | 'reauthorize') {
    super(failure)
  }
}

export function createDriveRuntime(deps: DriveRuntimeDeps): ConnectorRuntime {
  const now = deps.now ?? Date.now
  // Per tab, in memory: when each file's metadata was last read from Drive,
  // and which files Drive refused at that read.
  const refreshedAt = new Map<string, number>()
  const lostAccess = new Set<string>()
  // Extracted text by `${id}@${modifiedTime}`, so reading on through a long
  // file doesn't download it again. Oldest first.
  const texts = new Map<string, string>()

  const fresh = (r: DriveRecord): r is DriveRecord & { accessToken: string } =>
    r.accessToken !== null && r.expiresAt !== null && r.expiresAt - TOKEN_SKEW_MS > now()

  async function tokenFor(
    key: ConnectorsKey,
    record: DriveRecord,
    opts: CallOptions,
  ): Promise<string> {
    if (fresh(record)) return record.accessToken
    // Only a request already under way can help: a call can't open Google's
    // popup itself, since no click is behind it.
    const pending = deps.pendingToken()
    if (pending) {
      await bounded(pending, opts)
      const after = await deps.load(key)
      if (after && fresh(after)) return after.accessToken
    }
    throw new Refusal('reauthorize')
  }

  // One per call: its requests share the one retry after a rate limit.
  function api(token: string, opts: CallOptions): DriveApiDeps {
    return { token, fetchImpl: deps.fetchImpl, signal: opts.signal, retry: { spent: false } }
  }

  function remember(meta: DriveMeta): MetaUpdate {
    refreshedAt.set(meta.id, now())
    lostAccess.delete(meta.id)
    return {
      id: meta.id,
      name: meta.name,
      mimeType: meta.mimeType,
      modifiedTime: meta.modifiedTime,
      size: meta.size,
    }
  }

  async function saveMeta(key: ConnectorsKey, updates: MetaUpdate[], before: PickedFile[]) {
    const changed = updates.filter((u) => {
      const b = before.find((p) => p.id === u.id)
      return (
        !b ||
        b.name !== u.name ||
        b.mimeType !== u.mimeType ||
        b.modifiedTime !== u.modifiedTime ||
        b.size !== u.size
      )
    })
    if (changed.length === 0) return
    try {
      await deps.updateMeta(key, changed)
      deps.onPickedChanged?.()
    } catch {
      // The stored values stay; the next stale read tries again.
    }
  }

  async function list(
    key: ConnectorsKey,
    record: DriveRecord,
    args: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<RuntimeResult<CallToolResult>> {
    if (args.query !== undefined && typeof args.query !== 'string') {
      return text('drive__list `query` must be a string.', true)
    }
    const query = (args.query ?? '').trim().slice(0, MAX_QUERY_CHARS).toLowerCase()
    if (record.picked.length === 0) {
      return text(
        "The user hasn't picked any Google Drive files yet, so there is nothing to read. Tell " +
          'them to pick files (Settings → Connectors → Google Drive, or the + menu), and answer ' +
          'without them.',
      )
    }
    const readable = record.picked.filter((p) => !pickedByOtherAccount(record, p))
    const stale = readable.filter(
      (p) => now() - (refreshedAt.get(p.id) ?? -Infinity) > META_STALE_MS,
    )
    const updates: MetaUpdate[] = []
    if (stale.length > 0) {
      const token = await tokenFor(key, record, opts)
      const client = api(token, opts)
      let next = 0
      const worker = async () => {
        while (next < stale.length) {
          const file = stale[next++]
          try {
            updates.push(remember(await bounded(getMeta(client, file.id), opts)))
          } catch (err) {
            if (!(err instanceof DriveApiError)) throw err
            if (err.kind === 'auth') throw new Refusal('reauthorize')
            if (err.kind === 'aborted') throw new DOMException('aborted', 'AbortError')
            // Drive is limiting: stop asking, and list from what is stored.
            if (err.kind === 'rate-limited') {
              next = stale.length
              continue
            }
            if (err.kind === 'no-access') {
              refreshedAt.set(file.id, now())
              lostAccess.add(file.id)
            }
            // Anything else keeps the stored values and retries next time.
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(META_CONCURRENCY, stale.length) }, worker))
      await saveMeta(key, updates, record.picked)
    }
    const byId = new Map(updates.map((u) => [u.id, u]))
    const files = record.picked
      .map((p) => ({ ...p, ...byId.get(p.id) }))
      .filter((p) => query === '' || p.name.toLowerCase().includes(query))
    const entries = files.map((p) => {
      const status = pickedByOtherAccount(record, p)
        ? 'picked with a different Google account'
        : lostAccess.has(p.id)
          ? 'no longer accessible'
          : undefined
      return {
        id: p.id,
        name: p.name,
        type: typeLabel(p.mimeType),
        ...(p.modifiedTime ? { modified: p.modifiedTime } : {}),
        ...(p.size !== null ? { size: p.size } : {}),
        url: driveLink(p.id, p.mimeType),
        ...(status ? { status } : {}),
      }
    })
    const lead =
      query === ''
        ? `The user picked ${record.picked.length} Google Drive ${record.picked.length === 1 ? 'file' : 'files'}; these are the only ones that can be read.`
        : `${entries.length} of the user's ${record.picked.length} picked Google Drive files match "${query}".`
    return text(
      `${lead} Read one with drive__read and its id.\n${JSON.stringify(entries, null, 1)}`,
    )
  }

  async function read(
    key: ConnectorsKey,
    record: DriveRecord,
    args: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<RuntimeResult<CallToolResult>> {
    if (typeof args.id !== 'string' || args.id === '') {
      return text('drive__read needs an `id` string from drive__list.', true)
    }
    const startLine = lineArg(args.startLine)
    const endLine = lineArg(args.endLine)
    if (startLine === null || endLine === null) {
      return text('`startLine` and `endLine` must be whole line numbers, 1 or more.', true)
    }
    // The gate: the picked set, checked before anything reaches Google.
    const file = record.picked.find((p) => p.id === args.id)
    if (!file) return text(notPickedText(record), true)
    if (pickedByOtherAccount(record, file)) return text(OTHER_ACCOUNT_TEXT, true)

    const token = await tokenFor(key, record, opts)
    const client = api(token, opts)
    const label = typeLabel(file.mimeType)
    let meta: DriveMeta
    try {
      meta = await bounded(getMeta(client, file.id), opts)
    } catch (err) {
      if (err instanceof DriveApiError && err.kind === 'no-access') {
        refreshedAt.set(file.id, now())
        lostAccess.add(file.id)
      }
      throw err
    }
    await saveMeta(key, [remember(meta)], record.picked)
    const plan = readPlan(meta.mimeType)
    if (plan.how === 'unsupported') {
      return text(
        `That file is a ${plan.label}, which can't be read as text. Google Docs, Sheets and ` +
          'Slides, PDF, Word, Excel, HTML, CSV, Markdown and plain text files can.',
        true,
      )
    }
    if (plan.how === 'download' && meta.size !== null && meta.size > DRIVE_MAX_DOWNLOAD_BYTES) {
      return text(`That ${plan.label} is too large to read (over 20 MB).`, true)
    }
    const cacheKey = `${meta.id}@${meta.modifiedTime ?? ''}`
    let body = texts.get(cacheKey)
    if (body === undefined) {
      if (plan.how === 'export') {
        const blob = await bounded(
          exportFile(client, meta.id, plan.mime, DRIVE_MAX_EXPORT_BYTES),
          opts,
        )
        body = (await blob.text()).trim()
      } else {
        const blob = await bounded(
          downloadFile(client, meta.id, plan.as, DRIVE_MAX_DOWNLOAD_BYTES),
          opts,
        )
        try {
          body = await bounded(deps.extract(blob, plan.as), opts)
        } catch (err) {
          if (
            err instanceof Deadline ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            throw err
          }
          return text(`The text couldn't be extracted from that ${plan.label}.`, true)
        }
      }
      texts.set(cacheKey, body)
      while (texts.size > TEXT_CACHE_SIZE) texts.delete(texts.keys().next().value as string)
    }
    const formatted = formatRead(
      {
        name: meta.name,
        label: plan.label,
        modifiedTime: meta.modifiedTime,
        link: driveLink(meta.id, meta.mimeType),
        ...(plan.how === 'export' && plan.note ? { note: plan.note } : {}),
      },
      body,
      {
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      },
      readWindowFor(opts.maxChars),
    )
    if (formatted.ok) return text(formatted.text)
    if (formatted.reason === 'empty') return text(`That ${label} has no text.`, true)
    return text(
      `That range is outside the file, which has ${formatted.lines} line${formatted.lines === 1 ? '' : 's'}. ` +
        '`startLine` must be at most that, and `endLine` at least `startLine`.',
      true,
    )
  }

  async function call(
    tool: string,
    args: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<RuntimeResult<CallToolResult>> {
    const key = deps.key()
    if (!key || !deps.configured()) return { ok: false, failure: 'disconnected' }
    const record = await bounded(deps.load(key), opts)
    if (!record) return { ok: false, failure: 'disconnected' }
    // The façade's allowlist already refuses anything else; this is the backstop.
    if (tool === 'list') return list(key, record, args, opts)
    if (tool === 'read') return read(key, record, args, opts)
    return text(`${tool} is not a Google Drive tool.`, true)
  }

  function reset(): void {
    refreshedAt.clear()
    lostAccess.clear()
    texts.clear()
  }

  return {
    async listTools(vendorId: ChatVendorId): Promise<RuntimeResult<Tool[]>> {
      if (vendorId !== 'drive') return { ok: false, failure: 'disconnected' }
      const key = deps.key()
      if (!key || !deps.configured()) return { ok: false, failure: 'disconnected' }
      try {
        // Offered whenever connected, token or not: the Send click may be
        // re-issuing it right now, and a stale one is a call-time answer.
        return (await deps.load(key))
          ? { ok: true, value: [...DRIVE_TOOLS] }
          : { ok: false, failure: 'disconnected' }
      } catch {
        return { ok: false, failure: 'vendor-error' }
      }
    },

    async callTool(vendorId, vendorTool, args, opts = {}) {
      if (vendorId !== 'drive') return { ok: false, failure: 'disconnected' }
      try {
        return await call(vendorTool, args, opts)
      } catch (err) {
        if (err instanceof Refusal) return { ok: false, failure: err.failure }
        if (err instanceof Deadline) return { ok: false, failure: 'timeout' }
        if (opts.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return { ok: false, failure: 'aborted' }
        }
        if (err instanceof DriveApiError) {
          switch (err.kind) {
            case 'rate-limited':
              return {
                ok: false,
                failure: 'rate-limited',
                ...(err.retryAfterSec !== null ? { retryAfterSec: err.retryAfterSec } : {}),
              }
            case 'auth':
              return { ok: false, failure: 'reauthorize' }
            case 'network':
              return { ok: false, failure: 'network' }
            case 'aborted':
              return { ok: false, failure: 'aborted' }
            case 'vendor':
              return { ok: false, failure: 'vendor-error' }
          }
          const said = fileText(err.kind)
          if (said) return text(said, true)
        }
        return { ok: false, failure: 'vendor-error' }
      }
    },

    reset,
    resetAll: reset,
  }
}

let shared: ConnectorRuntime | null = null

export function driveRuntime(): ConnectorRuntime {
  shared ??= createDriveRuntime({
    key: connectorsKey,
    configured: () => driveConfig() !== null,
    load: loadDrive,
    updateMeta: updatePickedMeta,
    pendingToken: () => driveSession().pendingToken(),
    onPickedChanged: () => void driveSession().refresh(),
    // Its own chunk: pdf.js and the Office extractors load on the first
    // stored-file read, not with Drive.
    extract: (blob, mime) =>
      import('../../chat/extract-document.ts').then((m) => m.extractDocumentText(blob, mime)),
  })
  return shared
}
