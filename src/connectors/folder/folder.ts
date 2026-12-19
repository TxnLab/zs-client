// The local folder's lifecycle on the main thread: which folder, whether this
// page may read it, and keeping the worker's index loaded and current. The
// chat runtime (runtime.ts) and the dev card both drive one shared controller.
//
// Nothing here runs until something asks: the chat façade only reaches this
// module once the folder is on in a chat, and the dev card only on
// mount (and then only reads the stats record). A connected folder that isn't
// in use costs no walk, no index load and no BM25 build.
//
// Read-only: the folder is only ever opened with `mode: 'read'`, and the
// engine's handle type has no write member.

import { recordJournalEvent } from '../../diagnostics/journal.ts'
import {
  asMirrorDirectory,
  queryPermission,
  requestPermission,
} from '../../persistence/mirror/backends/fs-access.ts'
import {
  detectReadFolderCapability,
  pickDirectory,
  type ReadFolderCapability,
} from '../../persistence/mirror/capability.ts'
import { connectorsKey, type ConnectorsKey } from '../codec-store.ts'
import { notifyConnectionChanged } from '../connectors-events.ts'
import { createFolderEngine } from './engine.ts'
import { NOT_LOADED, type IndexResult, type FolderEngine } from './engine-core.ts'
import type { LineRange, ListOutcome, ReadOutcome } from './folder-index.ts'
import * as store from './store.ts'
import type { FolderStats, StoredFolder } from './store.ts'
import type { FolderDirectory } from './walk.ts'

export type FolderPhase =
  | 'unsupported'
  | 'none'
  | 'needs-permission'
  | 'indexing'
  | 'ready'
  | 'idle'
  | 'error'

export interface FolderView {
  capability: ReadFolderCapability
  phase: FolderPhase
  /** The picked folder's leaf name: the only identity FS Access exposes. */
  name: string | null
  permission: PermissionState | null
  stats: FolderStats | null
  error: string | null
  /** While indexing: files done, of the files the walk kept; null otherwise. */
  progress: { done: number; total: number } | null
}

/** Whether the chat tools may run now, and if not, what the model is told. */
export type Readiness = 'ready' | 'disconnected' | 'reauthorize'

export interface FolderStore {
  loadFolder(credentialId: string): Promise<StoredFolder | null>
  saveFolder(credentialId: string, handle: FileSystemDirectoryHandle): Promise<string>
  loadIndex(key: ConnectorsKey): Promise<{ json: string; rev: string | null } | null>
  saveIndex(
    key: ConnectorsKey,
    json: string,
    gen: string,
  ): Promise<{ bytes: number; rev: string } | null>
  saveStats(key: ConnectorsKey, stats: FolderStats, gen: string): Promise<boolean>
  loadStats(key: ConnectorsKey): Promise<FolderStats | null>
  loadRev(credentialId: string): Promise<string | null>
  deleteDb(credentialId: string): Promise<void>
}

export interface FolderControllerDeps {
  key: () => ConnectorsKey | null
  engine: FolderEngine
  store: FolderStore
  /** `request` asks the user (needs a gesture); otherwise only queries. */
  permission: (handle: FileSystemDirectoryHandle, request: boolean) => Promise<PermissionState>
  pick: () => Promise<FileSystemDirectoryHandle | null>
  capability: () => ReadFolderCapability
  /**
   * A connection change. `thisTab: false` for an index-only change, which
   * other tabs must reload but which leaves this tab's tools as they are.
   */
  notify: (opts: { thisTab: boolean }) => void
  now?: () => number
}

function asFolderDirectory(handle: FileSystemDirectoryHandle): FolderDirectory {
  return handle as unknown as FolderDirectory
}

function isPermissionError(err: unknown): boolean {
  return (
    err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
  )
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class FolderController {
  private readonly now: () => number
  private readonly listeners = new Set<() => void>()
  private credentialId: string | null = null
  private handle: FileSystemDirectoryHandle | null = null
  /** The pick the handle came from; every save must still match it. */
  private gen: string | null = null
  private loaded = false
  /** The stored revision the engine's index was loaded from or built as. */
  private loadedRev: string | null = null
  /** Something changed elsewhere (another tab, a disconnect): re-check the store. */
  private stale = false
  /** The engine lost its index (a crashed worker): reload it under the lock. */
  private engineLost = false
  /** The once-per-tab freshness check after the sealed index first loads. */
  private checked = false
  private chain: Promise<unknown> = Promise.resolve()
  private view_: FolderView

  constructor(private readonly deps: FolderControllerDeps) {
    this.now = deps.now ?? (() => performance.now())
    this.view_ = {
      capability: deps.capability(),
      phase: 'idle',
      name: null,
      permission: null,
      stats: null,
      error: null,
      progress: null,
    }
  }

  // ─── View (dev card) ───────────────────────────────────────────

  view(): FolderView {
    return this.view_
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private patch(next: Partial<FolderView>): void {
    this.view_ = { ...this.view_, ...next }
    for (const l of this.listeners) l()
  }

  // ─── Serialization ─────────────────────────────────────────────

  /** One folder operation at a time: two walks racing would persist whichever lost. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  private scope(key: ConnectorsKey): void {
    if (this.credentialId === key.credentialId) return
    // The first profile has nothing to drop, and clearing would spawn the
    // worker just to empty it (the dev card's mount reads only stats).
    const switching = this.credentialId !== null
    this.credentialId = key.credentialId
    this.handle = null
    this.gen = null
    this.loaded = false
    this.loadedRev = null
    this.stale = false
    this.engineLost = false
    this.checked = false
    if (!switching) return
    // Another profile: nothing of the last one's folder or index carries over.
    void this.deps.engine.clear()
    this.patch({ phase: 'idle', name: null, permission: null, stats: null, error: null })
  }

  private async folder(key: ConnectorsKey): Promise<FileSystemDirectoryHandle | null> {
    this.scope(key)
    if (!this.handle) {
      const stored = await this.deps.store.loadFolder(key.credentialId)
      this.handle = stored?.handle ?? null
      this.gen = stored?.gen ?? null
    }
    return this.handle
  }

  /**
   * The chat runtime's reset, on any connection change: another tab may have
   * re-indexed, re-picked or disconnected. The next prepare re-reads the folder
   * record and compares revisions, so our own change (same revision) doesn't
   * reload what this tab just built.
   */
  markStale(): void {
    this.stale = true
  }

  // ─── Dev card: read-only refresh ───────────────────────────────

  /** Folder name, permission and the small stats record. No walk, no index load. */
  refresh(): Promise<void> {
    return this.exclusive(async () => {
      const cap = this.deps.capability()
      const key = this.deps.key()
      if (!cap.supported || !key) {
        this.patch({ capability: cap, phase: cap.supported ? 'idle' : 'unsupported' })
        return
      }
      const handle = await this.folder(key)
      if (!handle) {
        this.patch({ capability: cap, phase: 'none', name: null, permission: null, stats: null })
        return
      }
      const permission = await this.deps.permission(handle, false)
      const stats = await this.deps.store.loadStats(key)
      this.patch({
        capability: cap,
        name: handle.name,
        permission,
        stats,
        phase: permission !== 'granted' ? 'needs-permission' : this.loaded ? 'ready' : 'idle',
      })
    })
  }

  // ─── Chat path ─────────────────────────────────────────────────

  /**
   * Make the tools usable, or say why not. Loads the sealed index into the
   * engine on first use (building it if there is none), and once per tab
   * starts a background check for notes changed since it was built.
   *
   * With an index already loaded this only re-checks permission and takes no
   * lock, so a chat call never queues behind a walk (a background check, or a
   * re-index from the dev card): it answers from the loaded index, which the
   * engine swaps whole when the walk finishes.
   */
  prepare(): Promise<Readiness> {
    const key = this.deps.key()
    const handle = this.handle
    if (
      key &&
      handle &&
      key.credentialId === this.credentialId &&
      this.loaded &&
      !this.stale &&
      !this.engineLost
    ) {
      return this.deps.permission(handle, false).then((permission) => {
        if (permission === 'granted') return 'ready'
        this.patch({ phase: 'needs-permission', permission })
        return 'reauthorize'
      })
    }
    return this.exclusive(() => this.prepareLocked())
  }

  /** `retries`: how many times to follow a folder re-picked mid-build before giving up. */
  private async prepareLocked(retries = 1): Promise<Readiness> {
    const key = this.deps.key()
    if (!key) return 'disconnected'
    this.scope(key)
    if (this.engineLost) {
      this.engineLost = false
      this.loaded = false
    }
    if (this.stale) {
      this.stale = false
      this.handle = null
      if (this.loaded && (await this.deps.store.loadRev(key.credentialId)) !== this.loadedRev) {
        this.loaded = false
      }
    }
    const handle = await this.folder(key)
    if (!handle) {
      this.loaded = false
      this.patch({ phase: 'none', name: null })
      return 'disconnected'
    }
    const permission = await this.deps.permission(handle, false)
    if (permission !== 'granted') {
      this.patch({ phase: 'needs-permission', name: handle.name, permission })
      return 'reauthorize'
    }
    if (!this.loaded) {
      const stored = await this.deps.store.loadIndex(key)
      let ok = false
      if (stored !== null) {
        const t0 = this.now()
        const res = await this.deps.engine.load(asFolderDirectory(handle), stored.json)
        ok = res.ok
        this.loadedRev = stored.rev
        this.journal({
          mode: 'load',
          outcome: ok ? 'ok' : 'incompatible',
          notes: res.notes,
          chunks: res.chunks,
          ms: Math.round(this.now() - t0),
        })
      }
      if (!ok) {
        await this.indexLocked(key, handle, 'full')
        // Another tab re-picked while this built: nothing was saved and the
        // engine holds the old folder. Start over on the new pick rather
        // than serve it.
        if (this.stale) return retries > 0 ? this.prepareLocked(retries - 1) : 'disconnected'
      }
      this.loaded = true
      if (ok && !this.checked) {
        // After the lock is released: tools are usable on the loaded index
        // (prepare's fast path) while the walk looks for changes.
        queueMicrotask(() => void this.exclusive(() => this.refreshIndexLocked('incremental')))
      }
      this.checked = true
    }
    this.patch({ phase: 'ready', name: handle.name, permission })
    return 'ready'
  }

  async search(query: string, limit?: number): Promise<string> {
    return this.withEngine(() => this.deps.engine.search(query, limit))
  }

  async read(path: string, range?: LineRange, window?: number): Promise<ReadOutcome> {
    return this.withEngine(() => this.deps.engine.read(path, range, window))
  }

  async list(path?: string, limit?: number): Promise<ListOutcome> {
    return this.withEngine(() => this.deps.engine.list(path, limit))
  }

  /** A worker that crashed lost its index: reload from the sealed copy once. */
  private async withEngine<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      if (!(err instanceof Error) || err.name !== NOT_LOADED) throw err
      // Flagged, not unloaded here: the reload runs under the lock, so a
      // concurrent connect can't mark it loaded again in between.
      this.engineLost = true
      const ready = await this.prepare()
      if (ready !== 'ready') throw new DOMException('folder unavailable', 'NotAllowedError')
      return fn()
    }
  }

  /** Permission lapsed mid-call (or was revoked in site settings). */
  permissionLost(): void {
    this.patch({ phase: 'needs-permission', permission: 'prompt' })
  }

  // ─── Dev card actions (each from a click) ──────────────────────

  /** Pick a folder (a user gesture), then index it in full. */
  connect(): Promise<void> {
    // The picker must open inside the click, so it runs before the lock; its
    // failure (say, a picker already open) is shown, never left unhandled.
    const picked = this.deps.pick().catch((err: unknown) => {
      this.patch({ error: message(err) })
      return null
    })
    return this.exclusive(async () => {
      const key = this.deps.key()
      const handle = await picked
      if (!key || !handle) return
      this.scope(key)
      await this.guard(async () => {
        this.gen = await this.deps.store.saveFolder(key.credentialId, handle)
        this.handle = handle
        this.loaded = false
        this.stale = false
        this.checked = true
        await this.deps.engine.clear()
        this.patch({ name: handle.name, permission: 'granted', stats: null })
        await this.indexLocked(key, handle, 'full')
        // Unless another tab re-picked meanwhile (the save was refused).
        if (!this.stale) this.loaded = true
      })
      this.notify({ thisTab: true })
    })
  }

  /** Ask for access again (a user gesture), then pick up any changes. */
  reconnect(): Promise<void> {
    const key = this.deps.key()
    const handle = this.handle
    // requestPermission must run inside the click; a queued call would lose it.
    const asked = handle
      ? this.deps.permission(handle, true).catch((err: unknown) => {
          this.patch({ error: message(err) })
          return null
        })
      : Promise.resolve(null)
    return this.exclusive(async () => {
      if (!key) return
      const permission = await asked
      if (permission === null) return
      this.patch({ permission })
      if (permission !== 'granted') {
        this.patch({ phase: 'needs-permission' })
        return
      }
      // This walks once itself, so the load must not queue a second walk.
      this.checked = true
      const ready = await this.guard(() => this.prepareLocked())
      if (ready === 'ready') await this.guard(() => this.refreshIndexLocked('incremental'))
      // Always: the façade holds a refused grant until a connection change.
      this.notify({ thisTab: true })
    })
  }

  reindex(mode: 'full' | 'incremental' = 'incremental'): Promise<void> {
    return this.exclusive(async () => {
      const ready = await this.guard(() => this.prepareLocked())
      if (ready === 'ready') await this.guard(() => this.refreshIndexLocked(mode))
    })
  }

  disconnect(): Promise<void> {
    return this.exclusive(async () => {
      const key = this.deps.key()
      if (!key) return
      await this.deps.engine.clear()
      await this.deps.store.deleteDb(key.credentialId)
      this.handle = null
      this.gen = null
      this.loaded = false
      this.loadedRev = null
      this.checked = false
      this.patch({ phase: 'none', name: null, permission: null, stats: null, error: null })
      this.notify({ thisTab: true })
    })
  }

  private notify(opts: { thisTab: boolean }): void {
    this.deps.notify(opts)
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try {
      this.patch({ error: null })
      return await fn()
    } catch (err) {
      if (isPermissionError(err)) this.permissionLost()
      else this.patch({ phase: 'error', error: message(err) })
      return undefined
    }
  }

  // ─── Indexing ──────────────────────────────────────────────────

  private async refreshIndexLocked(mode: 'full' | 'incremental'): Promise<void> {
    const key = this.deps.key()
    // Stale: the folder may no longer be ours to walk; the next prepare re-reads it.
    if (!key || !this.handle || !this.loaded || this.stale) return
    if (key.credentialId !== this.credentialId) return
    const handle = this.handle
    try {
      if ((await this.deps.permission(handle, false)) !== 'granted') return
      const changed = await this.indexLocked(key, handle, mode)
      // Other tabs reload; this tab's tools are unchanged (the engine swapped
      // its index in place), so a local reset would only drop them mid-turn.
      if (changed) this.notify({ thisTab: false })
    } catch (err) {
      if (isPermissionError(err)) this.permissionLost()
      // A failed background check leaves the loaded index in place.
    }
  }

  /** Walk and (re)build; seal and store when anything changed. Returns whether it did. */
  private async indexLocked(
    key: ConnectorsKey,
    handle: FileSystemDirectoryHandle,
    mode: 'full' | 'incremental',
  ): Promise<boolean> {
    this.patch({ phase: 'indexing', progress: null })
    const gen = this.gen
    const t0 = this.now()
    let res: IndexResult
    try {
      res = await this.deps.engine.index(asFolderDirectory(handle), mode, (done, total) =>
        this.patch({ progress: { done, total } }),
      )
    } catch (err) {
      this.journal({ mode, outcome: isPermissionError(err) ? 'permission' : 'error' })
      this.patch({ phase: this.loaded ? 'ready' : 'idle', progress: null })
      throw err
    }
    const { report } = res
    let indexBytes = this.view_.stats?.indexBytes ?? 0
    let sealMs = 0
    let stats = this.view_.stats
    if (res.json !== null) {
      const s0 = this.now()
      const saved = gen === null ? null : await this.deps.store.saveIndex(key, res.json, gen)
      sealMs = this.now() - s0
      if (!saved) {
        // Re-picked or disconnected (another tab, an account move) while this
        // walked: nothing was written, and what the engine holds is no longer
        // this profile's folder.
        this.stale = true
        this.loaded = false
        this.journal({ mode: report.mode, outcome: 'folder-changed' })
        this.patch({ phase: 'idle', progress: null })
        return false
      }
      indexBytes = saved.bytes
      this.loadedRev = saved.rev
      stats = {
        notes: report.notes,
        byKind: report.byKind,
        chunks: report.chunks,
        noteBytes: report.noteBytes,
        indexBytes,
        lastIndexedAt: Date.now(),
        mode: report.mode,
        stopped: report.stopped,
        visited: report.visited,
        skipped: report.skipped,
        redacted: report.redacted,
        profile: report.profile,
        ms: {
          walk: Math.round(report.ms.walk),
          read: Math.round(report.ms.read),
          chunk: Math.round(report.ms.chunk),
          bm25: Math.round(res.bm25Ms),
          seal: Math.round(sealMs),
          total: Math.round(this.now() - t0),
        },
      }
      await this.deps.store.saveStats(key, stats, gen!)
    }
    this.journal({
      mode: report.mode,
      outcome: 'ok',
      notes: report.notes,
      chunks: report.chunks,
      added: report.added,
      changed: report.changed,
      removed: report.removed,
      reused: report.reused,
      skippedHidden: report.skipped.hidden,
      skippedIgnored: report.skipped.ignored,
      skippedDependency: report.skipped.dependency,
      skippedSecret: report.skipped.secret,
      skippedCode: report.skipped.code,
      skippedType: report.skipped.type,
      skippedSize: report.skipped.size,
      skippedGone: report.skipped.gone,
      skippedName: report.skipped.name,
      skippedNotext: report.skipped.notext,
      skippedFailed: report.skipped.failed,
      skippedTimeout: report.skipped.timeout,
      skippedBudget: report.skipped.budget,
      markdown: report.byKind.markdown,
      text: report.byKind.text,
      pdf: report.byKind.pdf,
      docx: report.byKind.docx,
      html: report.byKind.html,
      visited: report.visited,
      stopped: report.stopped ?? 'none',
      redacted: report.redacted,
      profile: report.profile,
      bytes: indexBytes,
      ms: Math.round(this.now() - t0),
      sealMs: Math.round(sealMs),
    })
    this.patch({ phase: 'ready', stats, progress: null })
    return res.json !== null
  }

  // Counts, bytes, timings and the profile's kind only: never a path, a
  // name, a note's text, a redacted secret or a query.
  private journal(payload: Record<string, string | number | boolean>): void {
    recordJournalEvent({
      category: 'request',
      type: 'request:folder-index',
      conversationId: null,
      payload,
    })
  }
}

let shared: FolderController | null = null

export function folderController(): FolderController {
  shared ??= new FolderController({
    key: connectorsKey,
    engine: createFolderEngine(),
    store: {
      loadFolder: store.loadFolder,
      saveFolder: store.saveFolder,
      loadIndex: store.loadFolderIndex,
      saveIndex: store.saveFolderIndex,
      saveStats: store.saveFolderStats,
      loadStats: store.loadFolderStats,
      loadRev: store.loadFolderRev,
      deleteDb: store.deleteFolderDb,
    },
    permission: (handle, request) =>
      request
        ? requestPermission(asMirrorDirectory(handle), 'read')
        : queryPermission(asMirrorDirectory(handle), 'read'),
    pick: () => pickDirectory({ id: 'zs-folder', mode: 'read' }),
    capability: detectReadFolderCapability,
    notify: ({ thisTab }) => notifyConnectionChanged('folder', { thisTab }),
  })
  return shared
}
