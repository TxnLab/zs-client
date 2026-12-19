// In-memory ring buffer that backs the `/debug` Request History
// tab and the breadcrumb Journal. Pure module — no React, no Redux. The
// encrypted-IDB layer (`hybrid-store.ts`) implements the same
// `ReportStore<T>` interface.

import type { TerminalReason } from '../state/conversation/slice'

export interface DiagnosticTerminalState {
  reason: TerminalReason | 'error' | string
  timestamp: number
}

export interface DiagnosticRecord {
  // ULID-ish id: time-prefixed, monotonic-enough for newest-first
  // sort + sufficiently unique for a 20-record ring.
  id: string
  capturedAt: number
  conversationId: string | null
  // The /v1/responses request body at envelope-construction time
  // (pre-seal, plaintext). The redactor walks this verbatim.
  request: unknown
  // Decoded SSE events for the turn, pushed as they arrive in the
  // pipeline.
  responseEvents: unknown[]
  terminalState: DiagnosticTerminalState | null
}

// Generic ring-buffer contract. Parameterised so the `JournalEvent`
// store shares the same shape as the `DiagnosticRecord` store. Both records carry an `id` so `update`
// can locate by id without a separate keyer.
export interface ReportStore<T extends { id: string } = DiagnosticRecord> {
  enqueue(record: T): void
  // Update an already-enqueued record in place. Used by the pipeline to
  // append a streaming SSE event onto a turn's `responseEvents` array
  // and to stamp `terminalState` on done/error without reshaping the
  // buffer. No-op if the id is absent (the record was evicted mid-
  // stream). Listeners fire after a successful update.
  update(id: string, mutate: (record: T) => void): void
  // Returns a cached snapshot of the buffer (stable identity until the
  // next mutation). Callers must not mutate it.
  snapshot(): T[]
  clear(): void
  subscribe(listener: (snapshot: T[]) => void): () => void
}

export function createDiagnosticId(): string {
  // Time prefix in ms (base36) keeps the id newest-last-ascending so a
  // lexicographic sort matches capture order. Random suffix avoids
  // collisions inside the same millisecond.
  const ts = Date.now().toString(36).padStart(9, '0')
  const rand = Math.random().toString(36).slice(2, 10)
  return `${ts}-${rand}`
}

export function createMemoryStore<T extends { id: string } = DiagnosticRecord>(
  capacity: number = 20,
): ReportStore<T> {
  if (capacity <= 0) {
    throw new Error('createMemoryStore: capacity must be > 0')
  }
  const buffer: T[] = []
  const listeners = new Set<(snapshot: T[]) => void>()
  // Cached snapshot — `useSyncExternalStore` compares with `Object.is`,
  // so handing back a fresh array on every read would loop. We invalidate
  // the cache on every mutation (enqueue / update / clear) and rebuild
  // lazily on the next `snapshot()` call.
  let cachedSnapshot: T[] = []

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

  return {
    enqueue(record) {
      buffer.push(record)
      if (buffer.length > capacity) {
        // Oldest-first eviction; the head is the oldest record.
        buffer.splice(0, buffer.length - capacity)
      }
      invalidate()
    },
    update(id, mutate) {
      const target = buffer.find((r) => r.id === id)
      if (!target) return
      mutate(target)
      invalidate()
    },
    snapshot() {
      return cachedSnapshot
    },
    clear() {
      buffer.length = 0
      invalidate()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
