// App-wide singleton wrapping the hybrid (in-memory + encrypted-IDB)
// `ReportStore`. The pipeline writes here; the `/debug`
// route reads here. The in-memory mirror keeps the last 20 turns so the
// live UI stays snappy;
// encrypted IDB extends survival across reloads + locks up to 200
// turns with oldest-first eviction.

import { createHybridStore, type HybridReportStore } from './hybrid-store'
import type { DiagnosticRecord } from './report-store'
import { STORE_REQUEST_HISTORY } from './idb-storage'

export const DIAGNOSTICS_BUFFER_CAPACITY = 20
export const DIAGNOSTICS_IDB_CAPACITY = 200

export const diagnosticsStore: HybridReportStore<DiagnosticRecord> =
  createHybridStore<DiagnosticRecord>({
    storeName: STORE_REQUEST_HISTORY,
    mirrorCapacity: DIAGNOSTICS_BUFFER_CAPACITY,
    idbCapacity: DIAGNOSTICS_IDB_CAPACITY,
    // Per-event writes: turns are infrequent but each carries
    // high diagnostic value. A tab-death between SSE events on an
    // in-progress turn still leaves the partial record in IDB.
    logger:
      typeof console !== 'undefined'
        ? { warn: (msg, cause) => console.warn(msg, cause) }
        : undefined,
  })
