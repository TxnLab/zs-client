// Hybrid in-memory + encrypted-at-rest ReportStore implementation.
//
// Pre-auth posture: in memory before unlock, encrypted after, flushed on
// vault unlock. Keeping it in memory always, with an explicit flush, was
// rejected: the point of persisting is crash survival, which that shape
// can't give.
//
// Granularity per ring:
//   - Request History (`DiagnosticRecord`, low rate, high value):
//     **per-event** writes through to IDB. Every `enqueue` and
//     every `update` re-encrypts and puts so a tab-death between
//     SSE events still leaves the in-progress turn recoverable.
//   - Journal (`JournalEvent`, high rate, low value): **debounced
//     batched flush** (5s). Pending events are an in-memory list
//     that can be lost on crash; we accept that
//     trade for batching efficiency.
//
// In both rings, the in-memory mirror stays windowed (20 turns / 200
// events) so the live UI surfaces stay snappy and `useSyncExternalStore`
// snapshot identity holds across this wrapper. The encrypted IDB record holds a richer window
// (200 turns / 2000 events) so a reload post-unlock recovers
// older context than the live mirror carries.

import type { EncryptionCodec } from '../persistence/codec'
import {
  clearDiagnosticStore,
  deleteDiagnosticRecords,
  diagnosticsAAD,
  getAllDiagnosticRecords,
  putDiagnosticRecord,
  putDiagnosticRecords,
  type DiagnosticIDBRecord,
  type DiagnosticsStoreName,
} from './idb-storage'
import type { ReportStore } from './report-store'

export type HybridReportRecord = { id: string; capturedAt: number }

export interface HybridReportStore<T extends HybridReportRecord> extends ReportStore<T> {
  // Vault-unlock seam. Flushes any pre-auth in-memory events to
  // encrypted IDB (in capture order), then hydrates the in-memory
  // mirror with the most-recent `mirrorCapacity` records from IDB
  // (covering both this session's pre-auth events and any prior
  // session's records that survived the lock). Transitions mode to
  // post-auth on success. Resolves once subscribers have seen the
  // hydrated snapshot.
  installCodec(codec: EncryptionCodec): Promise<void>
  // Vault-lock / session-end seam. Drops the in-memory mirror and
  // returns to pre-auth mode. The IDB record is untouched and
  // survives until the next unlock or an explicit `clear()`.
  dropCodec(): void
  // Drops every record the predicate matches, from the mirror and from
  // encrypted IDB. IDB records carry only id + capturedAt in the clear, so
  // the IDB pass decrypts each one to test it; without a codec only the
  // mirror can be purged.
  removeWhere(predicate: (record: T) => boolean): Promise<void>
  // Test-only: synchronously drain any pending debounced IDB writes.
  // No-op when the store is in pre-auth mode or has no pending work.
  flushPending(): Promise<void>
}

export interface HybridStoreOptions {
  storeName: DiagnosticsStoreName
  mirrorCapacity: number
  idbCapacity: number
  // When set, journal-style debounced flush: enqueues batch into IDB
  // every `debounceMs` after the most recent enqueue. When omitted,
  // per-event writes: every enqueue/update writes through.
  debounceMs?: number
  // Pluggable error reporter — IDB failures are non-fatal for the
  // surface (the mirror still works), but we surface them to a
  // logger so testers can spot encrypt/write regressions.
  logger?: { warn: (msg: string, cause?: unknown) => void }
}

const NOOP_LOGGER = {
  warn: () => {},
}

export function createHybridStore<T extends HybridReportRecord>(
  opts: HybridStoreOptions,
): HybridReportStore<T> {
  const { storeName, mirrorCapacity, idbCapacity, debounceMs, logger = NOOP_LOGGER } = opts

  if (mirrorCapacity <= 0) {
    throw new Error('createHybridStore: mirrorCapacity must be > 0')
  }
  if (idbCapacity < mirrorCapacity) {
    throw new Error('createHybridStore: idbCapacity must be >= mirrorCapacity')
  }

  const buffer: T[] = []
  const listeners = new Set<(snapshot: T[]) => void>()
  let cachedSnapshot: T[] = []
  let codec: EncryptionCodec | null = null

  // Debounced-flush state. `pendingIds` is a Set so duplicates
  // (e.g. an update after an enqueue, same turn) collapse to one
  // write per id.
  const pendingIds = new Set<string>()
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  // Tracks the per-event fire-and-forget IDB writes so `flushPending`
  // can deterministically wait for them. Self-deletes on settle.
  const inflightWrites = new Set<Promise<void>>()

  function trackInflight(p: Promise<void>): void {
    inflightWrites.add(p)
    p.finally(() => {
      inflightWrites.delete(p)
    })
  }

  // Per-event single-flight coalescing (non-debounced ring). At most one IDB
  // write per record id is in flight at a time; an `update`/`enqueue` that
  // arrives while a write is running sets `dirtyIds[id]` so the running loop
  // does exactly one more write with the latest state on completion.
  //
  // Without this, a high-event-rate turn — e.g. a reasoning model streaming
  // thousands of SSE deltas, each an `update` that pushes onto the record's
  // `responseEvents` — fires one full-record `JSON.stringify` + encrypt + put
  // per event with UNBOUNDED concurrency. The in-flight writes pile up, each
  // retaining an O(n)-sized serialized+encrypted copy of the growing record,
  // so retained memory grows O(n^2) and exhausts the renderer heap (Chromium
  // renderer OOM — "Aw, Snap! error code 5"). Coalescing bounds concurrent
  // writes (and retained encrypt buffers) to O(1) per record while still
  // flushing the latest state shortly after the final update, preserving the
  // ring's crash-survival intent.
  const writingIds = new Set<string>()
  const dirtyIds = new Set<string>()

  function requestCoalescedWrite(id: string): void {
    if (!codec) return
    if (writingIds.has(id)) {
      dirtyIds.add(id)
      return
    }
    writingIds.add(id)
    trackInflight(runCoalescedWrite(id))
  }

  async function runCoalescedWrite(id: string): Promise<void> {
    try {
      // Loop so updates landing mid-write fold into one trailing write
      // instead of each spawning a concurrent one. The dirty flag is cleared
      // at the top of each pass and re-set (synchronously, no interleaving)
      // by any `update` that runs during the `await` below.
      do {
        dirtyIds.delete(id)
        const record = buffer.find((r) => r.id === id)
        // Evicted from the mirror (capacity exceeded): `update` is a no-op on
        // evicted ids by contract, and IDB already holds the prior state.
        if (!record) break
        await writeOneToIDB(record)
      } while (dirtyIds.has(id))
    } finally {
      writingIds.delete(id)
    }
  }

  function invalidate(): void {
    cachedSnapshot = buffer.slice()
    for (const cb of listeners) {
      try {
        cb(cachedSnapshot)
      } catch {
        // listeners must not break each other.
      }
    }
  }

  async function encryptForIDB(record: T): Promise<DiagnosticIDBRecord> {
    if (!codec) {
      throw new Error('encryptForIDB called without a codec')
    }
    const encrypted = await codec.encrypt(
      JSON.stringify(record),
      diagnosticsAAD(storeName, record.id),
    )
    return { id: record.id, capturedAt: record.capturedAt, encrypted }
  }

  async function decryptFromIDB(rec: DiagnosticIDBRecord): Promise<T | null> {
    if (!codec) return null
    try {
      const plaintext = await codec.decrypt(rec.encrypted, diagnosticsAAD(storeName, rec.id))
      return JSON.parse(plaintext) as T
    } catch (err) {
      logger.warn(`diagnostics decrypt failed (${storeName}/${rec.id})`, err)
      return null
    }
  }

  async function pruneIDB(): Promise<void> {
    try {
      const all = await getAllDiagnosticRecords(storeName)
      if (all.length <= idbCapacity) return
      const excess = all.slice(0, all.length - idbCapacity)
      await deleteDiagnosticRecords(
        storeName,
        excess.map((r) => r.id),
      )
    } catch (err) {
      logger.warn(`diagnostics prune failed (${storeName})`, err)
    }
  }

  async function writeOneToIDB(record: T): Promise<void> {
    if (!codec) return
    try {
      const encrypted = await encryptForIDB(record)
      await putDiagnosticRecord(storeName, encrypted)
      await pruneIDB()
    } catch (err) {
      logger.warn(`diagnostics write failed (${storeName}/${record.id})`, err)
    }
  }

  function scheduleFlush(): void {
    if (debounceMs === undefined) return
    if (flushTimer !== null) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      trackInflight(drainPending())
    }, debounceMs)
  }

  async function drainPending(): Promise<void> {
    if (!codec) {
      pendingIds.clear()
      return
    }
    if (pendingIds.size === 0) return
    const ids = Array.from(pendingIds)
    pendingIds.clear()
    // Re-resolve each id from the current buffer so we always
    // write the latest in-memory state. Ids that have been evicted
    // from the mirror are skipped — `update` is a no-op on evicted
    // ids by the existing interface contract, and the IDB already
    // carries the older record.
    const byId = new Map(buffer.map((r) => [r.id, r] as const))
    const encrypted: DiagnosticIDBRecord[] = []
    for (const id of ids) {
      const record = byId.get(id)
      if (!record) continue
      try {
        encrypted.push(await encryptForIDB(record))
      } catch (err) {
        logger.warn(`diagnostics encrypt failed (${storeName}/${id})`, err)
      }
    }
    if (encrypted.length === 0) return
    try {
      await putDiagnosticRecords(storeName, encrypted)
      await pruneIDB()
    } catch (err) {
      logger.warn(`diagnostics batched write failed (${storeName})`, err)
    }
  }

  return {
    enqueue(record) {
      buffer.push(record)
      if (buffer.length > mirrorCapacity) {
        buffer.splice(0, buffer.length - mirrorCapacity)
      }
      invalidate()
      if (!codec) return
      if (debounceMs === undefined) {
        requestCoalescedWrite(record.id)
      } else {
        pendingIds.add(record.id)
        scheduleFlush()
      }
    },

    update(id, mutate) {
      const target = buffer.find((r) => r.id === id)
      if (!target) return
      mutate(target)
      invalidate()
      if (!codec) return
      if (debounceMs === undefined) {
        requestCoalescedWrite(id)
      } else {
        pendingIds.add(id)
        scheduleFlush()
      }
    },

    snapshot() {
      return cachedSnapshot
    },

    clear() {
      buffer.length = 0
      pendingIds.clear()
      writingIds.clear()
      dirtyIds.clear()
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      invalidate()
      if (codec) {
        void clearDiagnosticStore(storeName).catch((err) => {
          logger.warn(`diagnostics clear failed (${storeName})`, err)
        })
      }
    },

    async removeWhere(predicate) {
      const removed = new Set<string>()
      for (let i = buffer.length - 1; i >= 0; i--) {
        if (predicate(buffer[i])) {
          removed.add(buffer[i].id)
          buffer.splice(i, 1)
        }
      }
      for (const id of removed) {
        pendingIds.delete(id)
        dirtyIds.delete(id)
      }
      if (removed.size > 0) invalidate()
      if (!codec) return
      // A write already past `buffer.find` would land after the delete below
      // and resurrect the record.
      await Promise.all(Array.from(inflightWrites))
      try {
        const all = await getAllDiagnosticRecords(storeName)
        const doomed: string[] = []
        for (const rec of all) {
          if (removed.has(rec.id)) {
            doomed.push(rec.id)
            continue
          }
          if (!codec) {
            logger.warn(`diagnostics purge stopped: vault locked mid-pass (${storeName})`)
            break
          }
          const value = await decryptFromIDB(rec)
          if (value && predicate(value)) doomed.push(rec.id)
        }
        if (doomed.length > 0) await deleteDiagnosticRecords(storeName, doomed)
      } catch (err) {
        logger.warn(`diagnostics purge failed (${storeName})`, err)
      }
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async installCodec(next) {
      codec = next
      // 1. Flush any pre-auth events to IDB so they survive across
      //    locks/reloads from this point on.
      if (buffer.length > 0) {
        try {
          const encrypted: DiagnosticIDBRecord[] = []
          for (const record of buffer) {
            encrypted.push(await encryptForIDB(record))
          }
          await putDiagnosticRecords(storeName, encrypted)
        } catch (err) {
          logger.warn(`diagnostics flush-on-unlock failed (${storeName})`, err)
        }
      }
      // 2. Hydrate the in-memory mirror from IDB. After step 1 the
      //    pre-auth events are already in the IDB tail; pulling them
      //    back lets us also pick up any prior-session records that
      //    survived the lock.
      try {
        const all = await getAllDiagnosticRecords(storeName)
        const tail = all.slice(Math.max(0, all.length - mirrorCapacity))
        const decrypted: T[] = []
        for (const rec of tail) {
          const value = await decryptFromIDB(rec)
          if (value) decrypted.push(value)
        }
        // ascending order matches the buffer's capture-order invariant
        // (the cursor index is `capturedAt` ascending, so `tail` is
        // already in order).
        buffer.length = 0
        buffer.push(...decrypted)
        invalidate()
        // 3. Trim IDB to the configured cap; oldest-first eviction.
        if (all.length > idbCapacity) {
          const excess = all.slice(0, all.length - idbCapacity)
          await deleteDiagnosticRecords(
            storeName,
            excess.map((r) => r.id),
          )
        }
      } catch (err) {
        logger.warn(`diagnostics hydrate-on-unlock failed (${storeName})`, err)
      }
    },

    dropCodec() {
      codec = null
      pendingIds.clear()
      writingIds.clear()
      dirtyIds.clear()
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      buffer.length = 0
      invalidate()
    },

    async flushPending() {
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      await drainPending()
      // Per-event writes are fire-and-forget at enqueue/update time;
      // drain anything still in flight. Snapshot the set first so
      // newly-added writes don't extend the await indefinitely.
      const pending = Array.from(inflightWrites)
      await Promise.all(pending)
    },
  }
}
