// IDB primitives backing the encrypted-at-rest half of the
// hybrid diagnostics ring buffers. Kept separate from
// `src/persistence/idb.ts` (which owns conversations + messages)
// so the diagnostics surface doesn't have to coordinate
// DB_VERSION bumps with the chat persistence path. Same shape,
// same encryption seam, separate database.

const DB_NAME_PREFIX = 'hayai-diagnostics'
const DB_VERSION = 1

// Active credential's database name suffix — mirrors
// src/persistence/idb.ts. Diagnostics partition per credentialId for
// uniformity with chat persistence: the rings inherit the same
// dek.content codec as conversation records, so partitioning here means
// the diagnostics surface for profile A doesn't decrypt under profile
// B's identity (the same atomic-across-consumers property as the codec swap).
let activeCredentialId: string | null = null

export function setActiveCredentialId(credentialId: string | null): void {
  activeCredentialId = credentialId
}

export const STORE_REQUEST_HISTORY = 'request-history'
export const STORE_JOURNAL = 'journal'

const ALL_STORES = [STORE_REQUEST_HISTORY, STORE_JOURNAL] as const
export type DiagnosticsStoreName = (typeof ALL_STORES)[number]

const CAPTURED_AT_INDEX = 'by-captured-at'

export interface DiagnosticIDBRecord {
  id: string
  capturedAt: number
  // Codec-encrypted JSON.stringify(T). AAD binds the path
  // (store name + id) so a record can't be lifted between
  // stores or ids without decrypt failing. Both at-rest shapes —
  // see ConversationRecord.encrypted in persistence/schema.ts.
  encrypted: string | Uint8Array
}

export function openDiagnosticsDb(): Promise<IDBDatabase> {
  const cid = activeCredentialId
  if (!cid) {
    return Promise.reject(
      new Error(
        'diagnostics/idb-storage: no active credentialId set (call setActiveCredentialId first)',
      ),
    )
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${DB_NAME_PREFIX}-${cid}`, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      for (const name of ALL_STORES) {
        if (!db.objectStoreNames.contains(name)) {
          const store = db.createObjectStore(name, { keyPath: 'id' })
          store.createIndex(CAPTURED_AT_INDEX, 'capturedAt', { unique: false })
        }
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// Open a transaction, run `fn` against its store, then wait for the
// transaction's `oncomplete` (not the request's `onsuccess`) before
// resolving. Closing the database while the transaction is still
// committing aborts pending writes — IndexedDB's request-callback
// fires earlier than the transaction commit.
async function runTx<T>(
  storeName: DiagnosticsStoreName,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => T | Promise<T>,
): Promise<T> {
  const db = await openDiagnosticsDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const store = tx.objectStore(storeName)
      let value: T
      let ready = false
      Promise.resolve(fn(store)).then((v) => {
        value = v
        ready = true
      }, reject)
      tx.oncomplete = () => {
        if (ready) resolve(value)
        else reject(new Error('diagnostics tx completed before fn resolved'))
      }
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function putDiagnosticRecord(
  storeName: DiagnosticsStoreName,
  record: DiagnosticIDBRecord,
): Promise<void> {
  await runTx(storeName, 'readwrite', (store) => {
    store.put(record)
  })
}

export async function putDiagnosticRecords(
  storeName: DiagnosticsStoreName,
  records: DiagnosticIDBRecord[],
): Promise<void> {
  if (records.length === 0) return
  await runTx(storeName, 'readwrite', (store) => {
    for (const r of records) store.put(r)
  })
}

// Returns records ordered by `capturedAt` ascending (oldest first).
export async function getAllDiagnosticRecords(
  storeName: DiagnosticsStoreName,
): Promise<DiagnosticIDBRecord[]> {
  return runTx(
    storeName,
    'readonly',
    (store) =>
      new Promise<DiagnosticIDBRecord[]>((resolve, reject) => {
        const index = store.index(CAPTURED_AT_INDEX)
        const req = index.getAll()
        req.onsuccess = () => resolve(req.result as DiagnosticIDBRecord[])
        req.onerror = () => reject(req.error)
      }),
  )
}

export async function deleteDiagnosticRecords(
  storeName: DiagnosticsStoreName,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  await runTx(storeName, 'readwrite', (store) => {
    for (const id of ids) store.delete(id)
  })
}

export async function clearDiagnosticStore(storeName: DiagnosticsStoreName): Promise<void> {
  await runTx(storeName, 'readwrite', (store) => {
    store.clear()
  })
}

export function diagnosticsAAD(storeName: DiagnosticsStoreName, id: string): Uint8Array {
  return new TextEncoder().encode(`diagnostics:${storeName}:${id}`)
}
