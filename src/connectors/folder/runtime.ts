// The local folder behind the chat façade's runtime contract: the same
// `listTools` / `callTool` / `reset` that hosted MCP vendors answer, so the
// façade's curation, executor allowlist, budgets, output cap, reconnect state
// and estimate lockstep apply to `folder__*` with no folder-specific path.
//
// No vendor, no network: "listing" returns our own two definitions, and a
// "call" runs against the index in the folder worker. It never throws; every
// failure comes back as one of the runtime's failure kinds.

import type { CallToolResult, Tool } from '@modelcontextprotocol/client'

import type { ChatVendorId } from '../chat-allowlist.ts'
import type { CallOptions, ConnectorRuntime, RuntimeResult } from '../mcp-runtime.ts'
import { readWindowFor } from '../read-window.ts'
import { folderController, type FolderController } from './folder.ts'
import {
  FOLDER_LIST_MAX,
  FOLDER_SEARCH_MAX,
  type LineRange,
  type ReadOutcome,
  type UnindexedReason,
} from './folder-index.ts'

/** A query longer than this is a paste, not a search. */
const MAX_QUERY_CHARS = 500

type Handler = (
  controller: FolderController,
  args: Record<string, unknown>,
  bound: <T>(work: Promise<T>) => Promise<T>,
  opts: CallOptions,
) => Promise<RuntimeResult<CallToolResult>>

interface FolderTool {
  /** Our schema. The description the model sees is chat-allowlist.ts's; the
   *  façade strips prose from listed schemas anyway, so this carries none. */
  inputSchema: Tool['inputSchema']
  run: Handler
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false } as const

/** A 1-based line number, or absent. Anything else is the model's mistake to hear about. */
function lineArg(v: unknown): number | undefined | null {
  if (v === undefined) return undefined
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null
}

// Each tool is its schema and its handler, and the listing is derived from
// this table, so a tool is offered exactly when it can run. A new tool is one
// entry here, one curated entry (chat-allowlist.ts) and one presenter
// (chat-presenters.ts).
const HANDLERS: Readonly<Record<string, FolderTool>> = {
  list: {
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: FOLDER_LIST_MAX },
      },
      additionalProperties: false,
    },
    run: async (controller, args, bound) => {
      if (args.path !== undefined && typeof args.path !== 'string') {
        return text(
          'folder__list takes a folder `path` string, or none for the whole folder.',
          true,
        )
      }
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      const outcome = await bound(controller.list(args.path, limit))
      if (outcome.ok) return text(outcome.text)
      return text(
        outcome.reason === 'is-file'
          ? 'That path is a file, not a folder: read it with folder__read.'
          : 'No indexed folder at that path. Call folder__list with no path for the whole ' +
              "folder, and use a folder's path exactly as a list gave it.",
        true,
      )
    },
  },
  search: {
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: FOLDER_SEARCH_MAX },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: async (controller, args, bound) => {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query === '') return text('folder__search needs a non-empty `query` string.', true)
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      return text(await bound(controller.search(query.slice(0, MAX_QUERY_CHARS), limit)))
    },
  },
  read: {
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run: async (controller, args, bound, opts) => {
      if (typeof args.path !== 'string') return text('folder__read needs a `path` string.', true)
      const startLine = lineArg(args.startLine)
      const endLine = lineArg(args.endLine)
      if (startLine === null || endLine === null) {
        return text('`startLine` and `endLine` must be whole line numbers, 1 or more.', true)
      }
      const range: LineRange = {
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      }
      const outcome = await bound(controller.read(args.path, range, readWindowFor(opts.maxChars)))
      return outcome.ok ? text(outcome.text) : text(readFailure(outcome), true)
    },
  },
}

export const FOLDER_TOOLS: readonly Tool[] = Object.entries(HANDLERS).map(
  ([name, { inputSchema }]) => ({ name, inputSchema, annotations: READ_ONLY }),
)

function text(value: string, isError = false): RuntimeResult<CallToolResult> {
  return {
    ok: true,
    value: { content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) },
  }
}

function mib(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MiB`
}

const UNREADABLE: Readonly<Record<UnindexedReason, string>> = {
  notext:
    'That document has no text to read now (it may be a scan, or it changed since it was indexed).',
  timeout: 'That document took too long to read as text. Tell the user it could not be read.',
  failed: "That document couldn't be read as text (it may be damaged or password-protected).",
}

function readFailure(outcome: Exclude<ReadOutcome, { ok: true }>): string {
  switch (outcome.reason) {
    case 'not-indexed':
      return (
        'That path is not an indexed file in the folder. Use a path exactly as folder__search ' +
        "or a read's link list gave it, or search to find the file."
      )
    case 'too-large':
      return `That file is too large to read (over ${mib(outcome.limit)}).`
    case 'unreadable':
      return UNREADABLE[outcome.cause]
    case 'gone':
      return 'That file is no longer in the folder (moved or deleted since it was indexed).'
    case 'bad-range':
      return outcome.lines === 0
        ? 'That file is empty.'
        : `That range is outside the file, which has ${outcome.lines} line${outcome.lines === 1 ? '' : 's'}. ` +
            '`startLine` must be at most that, and `endLine` at least `startLine`.'
  }
}

function isPermissionError(err: unknown): boolean {
  return (
    err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
  )
}

class Deadline extends Error {}

/** Bound a call by the façade's timeout and the turn's abort signal. */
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

export function createFolderRuntime(controller: FolderController): ConnectorRuntime {
  async function call(
    tool: string,
    args: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<RuntimeResult<CallToolResult>> {
    // Bounded too: a first load (or a lost index's reload) waits on the
    // folder lock, and Stop or the call timeout must still end the call.
    const ready = await bounded(controller.prepare(), opts)
    if (ready !== 'ready') return { ok: false, failure: ready }
    // The façade's allowlist already refuses anything else; this is the backstop.
    const handler = Object.hasOwn(HANDLERS, tool) ? HANDLERS[tool] : undefined
    if (!handler) return text(`${tool} is not a local-folder tool.`, true)
    return handler.run(controller, args, (work) => bounded(work, opts), opts)
  }

  return {
    async listTools(vendorId: ChatVendorId): Promise<RuntimeResult<Tool[]>> {
      if (vendorId !== 'folder') return { ok: false, failure: 'disconnected' }
      try {
        const ready = await controller.prepare()
        return ready === 'ready'
          ? { ok: true, value: [...FOLDER_TOOLS] }
          : { ok: false, failure: ready }
      } catch (err) {
        if (isPermissionError(err)) {
          controller.permissionLost()
          return { ok: false, failure: 'reauthorize' }
        }
        return { ok: false, failure: 'vendor-error' }
      }
    },

    async callTool(vendorId, vendorTool, args, opts = {}) {
      if (vendorId !== 'folder') return { ok: false, failure: 'disconnected' }
      try {
        return await call(vendorTool, args, opts)
      } catch (err) {
        if (err instanceof Deadline) return { ok: false, failure: 'timeout' }
        if (opts.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return { ok: false, failure: 'aborted' }
        }
        if (isPermissionError(err)) {
          controller.permissionLost()
          return { ok: false, failure: 'reauthorize' }
        }
        return { ok: false, failure: 'vendor-error' }
      }
    },

    reset: () => controller.markStale(),
    resetAll: () => controller.markStale(),
  }
}

let shared: ConnectorRuntime | null = null

export function folderRuntime(): ConnectorRuntime {
  shared ??= createFolderRuntime(folderController())
  return shared
}
