// Shape-only breadcrumb journal that backs the `/debug`
// Journal tab and feeds the inline "Help us debug" affordance's
// recent-context slice.
//
// Every event is recorded for *shape*, not for *content* — the
// payload field carries metadata (timing, ids, transition names) and
// never carries user text. Js-error events additionally carry a
// stack but no surrounding content.

import { createMemoryStore, type ReportStore } from './report-store'

export type JournalCategory =
  | 'route'
  | 'dev-controls'
  | 'request'
  | 'router'
  | 'selection'
  | 'autoswap'
  | 'watchdog'
  | 'error-catalog'
  | 'compaction'
  | 'settlement'
  | 'document'
  | 'js-error'

export interface JournalEvent {
  // ULID-ish id, same shape as DiagnosticRecord — `createDiagnosticId`
  // is the shared factory.
  id: string
  capturedAt: number
  category: JournalCategory
  // Category-namespaced specific type, e.g. `route:change`,
  // `watchdog:pre-stream-fire`, `error-catalog:in-stream-error`.
  type: string
  conversationId: string | null
  payload?: Record<string, unknown>
  // Populated for js-error events only.
  stack?: string
}

export type JournalStore = ReportStore<JournalEvent>

export function createJournalStore(capacity: number = 200): JournalStore {
  return createMemoryStore<JournalEvent>(capacity)
}
