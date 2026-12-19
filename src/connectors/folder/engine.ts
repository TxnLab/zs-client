// Main-thread proxy for the folder worker. A lazily spawned singleton, with an
// injectable factory for tests. If the Worker can't be constructed, or dies
// before ever answering (its script failed to load, e.g. a stale tab after a
// deploy), the engine runs in-process instead: correct, just on the main
// thread. Mirrors the extraction worker's dispatcher (src/chat/extract-document.ts).

import {
  LocalFolderEngine,
  NOT_LOADED,
  type FolderEngine,
  type IndexProgress,
} from './engine-core.ts'
import type { LineRange } from './folder-index.ts'
import type { FolderDirectory } from './walk.ts'

type Op =
  | { op: 'load'; root: FolderDirectory; json: string }
  | { op: 'index'; root: FolderDirectory; mode: 'full' | 'incremental' }
  | { op: 'search'; query: string; limit?: number }
  | { op: 'read'; path: string; range?: LineRange; window?: number }
  | { op: 'list'; path?: string; limit?: number }
  | { op: 'isLoaded' }
  | { op: 'clear' }

export type FolderWorkerRequest = Op & { type: 'zs-folder-engine'; requestId: string }

export type FolderWorkerReply =
  | { type: 'zs-folder-engine'; requestId: string; ok: true; result: unknown }
  | { type: 'zs-folder-engine'; requestId: string; ok: false; name: string; message: string }
  /** While an index runs, before its reply: files done, of how many. */
  | { type: 'zs-folder-engine'; requestId: string; progress: { done: number; total: number } }

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  onProgress?: IndexProgress
}

// Imported inside the literal flag check, not at the top: Vite bundles and
// emits a `?worker` asset as soon as its importer is transformed, before tree
// shaking can drop that importer, so a static import here would ship the
// worker in builds without connectors (scripts/check-connectors-dce.mjs).
async function defaultWorker(): Promise<Worker> {
  if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) throw new Error('connectors not built')
  const { default: FolderWorker } = await import('./folder.worker.ts?worker')
  return new FolderWorker()
}

let createWorker: () => Promise<Worker> | Worker = defaultWorker

/**
 * Errors keep their DOMException name across the boundary, so a lapsed
 * permission (`NotAllowedError`) reads the same from the worker as in-process.
 */
function rebuildError(name: string, message: string): Error {
  if (name === NOT_LOADED) {
    const err = new Error(message)
    err.name = name
    return err
  }
  return new DOMException(message, name)
}

class WorkerFolderEngine implements FolderEngine {
  private worker: Promise<Worker | null> | null = null
  private fallback: LocalFolderEngine | null = null
  private replied = false
  private readonly pending = new Map<string, Pending>()

  private ensure(): Promise<Worker | null> {
    if (this.fallback) return Promise.resolve(null)
    this.worker ??= (async () => {
      try {
        const w = await createWorker()
        w.addEventListener('message', (e: MessageEvent<FolderWorkerReply>) =>
          this.onMessage(e.data),
        )
        w.addEventListener('error', () => this.onCrash(w))
        return w
      } catch {
        this.fallback ??= new LocalFolderEngine()
        return null
      }
    })()
    return this.worker
  }

  private onMessage(msg: FolderWorkerReply): void {
    if (msg?.type !== 'zs-folder-engine') return
    const entry = this.pending.get(msg.requestId)
    if (!entry) return
    this.replied = true
    if ('progress' in msg) {
      entry.onProgress?.(msg.progress.done, msg.progress.total)
      return
    }
    this.pending.delete(msg.requestId)
    if (msg.ok) entry.resolve(msg.result)
    else entry.reject(rebuildError(msg.name, msg.message))
  }

  // The loaded index dies with the worker; the next search answers NOT_LOADED
  // and the controller reloads it from the sealed copy. A worker that never
  // answered at all won't do better respawned, so stop spawning it.
  private onCrash(w: Worker): void {
    for (const entry of this.pending.values()) entry.reject(new Error('folder worker crashed'))
    this.pending.clear()
    w.terminate()
    this.worker = null
    if (!this.replied) this.fallback ??= new LocalFolderEngine()
  }

  private async call<T>(op: Op, onProgress?: IndexProgress): Promise<T> {
    const w = await this.ensure()
    if (!w) return this.runLocal(op, onProgress) as Promise<T>
    const requestId = crypto.randomUUID()
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        ...(onProgress ? { onProgress } : {}),
      })
      const msg: FolderWorkerRequest = { ...op, type: 'zs-folder-engine', requestId }
      w.postMessage(msg)
    })
  }

  private runLocal(op: Op, onProgress?: IndexProgress): Promise<unknown> {
    const e = this.fallback!
    switch (op.op) {
      case 'load':
        return e.load(op.root, op.json)
      case 'index':
        return e.index(op.root, op.mode, onProgress)
      case 'search':
        return e.search(op.query, op.limit)
      case 'read':
        return e.read(op.path, op.range, op.window)
      case 'list':
        return e.list(op.path, op.limit)
      case 'isLoaded':
        return e.isLoaded()
      case 'clear':
        return e.clear()
    }
  }

  load: FolderEngine['load'] = (root, json) => this.call({ op: 'load', root, json })
  index: FolderEngine['index'] = (root, mode, onProgress) =>
    this.call({ op: 'index', root, mode }, onProgress)
  search: FolderEngine['search'] = (query, limit) => this.call({ op: 'search', query, limit })
  read: FolderEngine['read'] = (path, range, window) =>
    this.call({ op: 'read', path, range, window })
  list: FolderEngine['list'] = (path, limit) => this.call({ op: 'list', path, limit })
  isLoaded: FolderEngine['isLoaded'] = () => this.call({ op: 'isLoaded' })
  clear: FolderEngine['clear'] = () => this.call({ op: 'clear' })
}

export function createFolderEngine(): FolderEngine {
  return new WorkerFolderEngine()
}

/** Test seam: swap the worker factory. `null` restores the `?worker` import. */
export function setFolderWorkerFactory(factory: (() => Worker) | null): void {
  createWorker = factory ?? defaultWorker
}
