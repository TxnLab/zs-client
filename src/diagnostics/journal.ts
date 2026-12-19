// App-wide singleton wrapping the hybrid (in-memory + encrypted-IDB)
// breadcrumb journal store. Capacity choices:
//   - Mirror: 200 events. Wider than the request-history mirror (20)
//     because events are smaller and the inline "Help us debug"
//     affordance bundles a 50-event slice around the triggering
//     event.
//   - IDB: 2000 events. Survives reloads + locks so a tester who
//     reloads mid-debug recovers richer breadcrumbs than the live
//     mirror carries.
//
// Granularity: debounced batched flush (5 s) — events are high
// rate, low value per event; batching trades some crash-window
// loss for lower encryption + IDB-write cost.

import { createHybridStore, type HybridReportStore } from './hybrid-store'
import type { JournalEvent } from './journal-store'
import { STORE_JOURNAL } from './idb-storage'
import { createDiagnosticId } from './report-store'

export const JOURNAL_CAPACITY = 200
export const JOURNAL_IDB_CAPACITY = 2000
export const JOURNAL_FLUSH_DEBOUNCE_MS = 5000

export const journalStore: HybridReportStore<JournalEvent> = createHybridStore<JournalEvent>({
  storeName: STORE_JOURNAL,
  mirrorCapacity: JOURNAL_CAPACITY,
  idbCapacity: JOURNAL_IDB_CAPACITY,
  debounceMs: JOURNAL_FLUSH_DEBOUNCE_MS,
  logger:
    typeof console !== 'undefined' ? { warn: (msg, cause) => console.warn(msg, cause) } : undefined,
})

// Helper used by every emission site. Centralises id + timestamp
// minting so call sites stay terse.
export function recordJournalEvent(
  partial: Omit<JournalEvent, 'id' | 'capturedAt'> & Partial<Pick<JournalEvent, 'capturedAt'>>,
): JournalEvent {
  const event: JournalEvent = {
    id: createDiagnosticId(),
    capturedAt: partial.capturedAt ?? Date.now(),
    category: partial.category,
    type: partial.type,
    conversationId: partial.conversationId ?? null,
    payload: partial.payload,
    stack: partial.stack,
  }
  journalStore.enqueue(event)
  return event
}
