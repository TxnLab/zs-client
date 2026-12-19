// The folder engine: holds the folder handle and the loaded index, and answers
// load / index / search / read. Runs inside folder.worker.ts; the same class is
// the in-process fallback when a Worker can't be constructed, and what tests
// drive directly. Everything that walks, reads, chunks or ranks happens here,
// off the main thread. Sealing stays on the main thread (the codec never
// leaves it), so the engine trades in plaintext JSON only.

import {
  buildIndex,
  formatSearch,
  indexChanged,
  FolderSearchIndex,
  parseIndexData,
  type BuildReport,
  type LineRange,
  type ListOutcome,
  type ReadOutcome,
} from './folder-index.ts'
import { createFolderExtractor, type DocumentExtractor } from './extract.ts'
import type { FolderDirectory } from './walk.ts'

export interface LoadResult {
  ok: boolean
  notes: number
  chunks: number
  bm25Ms: number
}

export interface IndexResult {
  report: BuildReport
  /** The new index to seal, or null when nothing changed. */
  json: string | null
  bm25Ms: number
}

/** Files done, of the files the walk kept. */
export type IndexProgress = (done: number, total: number) => void

/** How often progress is reported while indexing; the last file always is. */
export const PROGRESS_INTERVAL_MS = 250

export interface FolderEngine {
  /** Install a sealed-then-opened index; false when it is from other chunking. */
  load(root: FolderDirectory, json: string): Promise<LoadResult>
  /** Walk the folder; `incremental` reuses unchanged files from the loaded index. */
  index(
    root: FolderDirectory,
    mode: 'full' | 'incremental',
    onProgress?: IndexProgress,
  ): Promise<IndexResult>
  search(query: string, limit?: number): Promise<string>
  /** `window`: the characters of lines a read may show (read-window.ts). */
  read(path: string, range?: LineRange, window?: number): Promise<ReadOutcome>
  list(path?: string, limit?: number): Promise<ListOutcome>
  isLoaded(): Promise<boolean>
  clear(): Promise<void>
}

/** Search or read before any index is loaded (a fresh worker after a crash). */
export const NOT_LOADED = 'FolderIndexNotLoaded'

function notLoaded(): Error {
  const err = new Error('folder index not loaded')
  err.name = NOT_LOADED
  return err
}

export class LocalFolderEngine implements FolderEngine {
  private root: FolderDirectory | null = null
  private index_: FolderSearchIndex | null = null
  /**
   * Reads extract with their own extractor, never an index run's: a read that
   * times out stops its worker, and must not take a walk's documents with it.
   */
  private reader: DocumentExtractor | null = null

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly makeExtractor: () => DocumentExtractor = () => createFolderExtractor(),
  ) {}

  async load(root: FolderDirectory, json: string): Promise<LoadResult> {
    const data = parseIndexData(json)
    if (!data) return { ok: false, notes: 0, chunks: 0, bm25Ms: 0 }
    const t0 = this.now()
    const index = new FolderSearchIndex(data)
    this.root = root
    this.index_ = index
    return { ok: true, notes: index.noteCount, chunks: index.chunkCount, bm25Ms: this.now() - t0 }
  }

  async index(
    root: FolderDirectory,
    mode: 'full' | 'incremental',
    onProgress?: IndexProgress,
  ): Promise<IndexResult> {
    // Not keyed on handle identity: a handle posted to the worker arrives as a
    // fresh clone every time. A different folder is the caller's to signal,
    // by asking for `full` (the controller does when a folder is picked).
    const prev = mode === 'incremental' ? (this.index_?.data ?? null) : null
    let reported = -Infinity
    const progress: IndexProgress | undefined = onProgress
      ? (done, total) => {
          const t = this.now()
          if (done < total && t - reported < PROGRESS_INTERVAL_MS) return
          reported = t
          onProgress(done, total)
        }
      : undefined
    // Its nested workers live for this run only: a large folder's PDFs
    // shouldn't keep a parser's memory once they are indexed.
    const extractor = this.makeExtractor()
    let built: Awaited<ReturnType<typeof buildIndex>>
    try {
      built = await buildIndex(root, prev, { now: this.now, extractor, onProgress: progress })
    } finally {
      extractor.dispose()
    }
    const { data, report } = built
    const changed = indexChanged(report)
    let bm25Ms = 0
    if (changed || !this.index_) {
      const t0 = this.now()
      // Swapped in whole, so a search running meanwhile sees the old index or
      // the new one, never a half-built one.
      this.index_ = new FolderSearchIndex(data)
      bm25Ms = this.now() - t0
    }
    this.root = root
    return { report, json: changed ? JSON.stringify(data) : null, bm25Ms }
  }

  async search(query: string, limit?: number): Promise<string> {
    if (!this.index_) throw notLoaded()
    return formatSearch(this.index_.search(query, limit))
  }

  async read(path: string, range?: LineRange, window?: number): Promise<ReadOutcome> {
    if (!this.index_ || !this.root) throw notLoaded()
    this.reader ??= this.makeExtractor()
    return this.index_.read(this.root, path, range, this.reader, window)
  }

  async list(path?: string, limit?: number): Promise<ListOutcome> {
    if (!this.index_ || !this.root) throw notLoaded()
    return this.index_.list(this.root.name, path, limit)
  }

  async isLoaded(): Promise<boolean> {
    return this.index_ !== null
  }

  async clear(): Promise<void> {
    this.root = null
    this.index_ = null
    this.reader?.dispose()
    this.reader = null
  }
}
