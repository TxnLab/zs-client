import type { ConversationRecord, MessageRecord, PersistedTicket } from './schema.ts'

const DB_NAME_PREFIX = 'hayai-client'
// v2 reshapes MessagePriv from { content: string } to { items: ResponseItem[] }
// for the Responses API migration. The upgrade
// deletes and recreates the messages store — no legacy-decode branch.
// v3 adds a `tickets` store (additive) for the payer-side ticket
// reconciler.
// v4 added a `catalog` store for a warm-start operator catalog. Nothing reads
// or writes it now (the SDK registry saves its own, outside every profile); it
// holds only public node data, and dropping it would need a version bump an
// older bundle could not open, so it waits for the next bump that has a reason.
const DB_VERSION = 4

const CONVERSATIONS_STORE = 'conversations'
const MESSAGES_STORE = 'messages'
const IDMAP_STORE = 'idmap'
const TICKETS_STORE = 'tickets'
const CATALOG_STORE = 'catalog'

const CONVERSATIONS_UPDATED_INDEX = 'by-updated-at'
const MESSAGES_CONV_CREATED_INDEX = 'by-conversation-created'
const MESSAGES_CONV_INDEX = 'by-conversation'
const TICKETS_STATUS_INDEX = 'by-status'

// Active credential's database name suffix. Set by the session provider
// at coldStart/warmStart time, before the codec install or any read
// against this DB. The active
// profile is in-memory only — there is no persisted last-active pointer
// and switching profiles requires explicit logout first.
let activeCredentialId: string | null = null

export function setActiveCredentialId(credentialId: string | null): void {
  activeCredentialId = credentialId
}

export function getActiveCredentialId(): string | null {
  return activeCredentialId
}

function dbNameFor(credentialId: string): string {
  return `${DB_NAME_PREFIX}-${credentialId}`
}

export function openDb(): Promise<IDBDatabase> {
  const cid = activeCredentialId
  if (!cid) {
    return Promise.reject(
      new Error('persistence/idb: no active credentialId set (call setActiveCredentialId first)'),
    )
  }
  return openDbForCredential(cid)
}

/**
 * Open a specific profile's conversation DB by explicit credentialId,
 * independent of the module-level active credential. Used by the
 * account-to-account history carry (Path 2), which reads the SOURCE
 * profile's DB and writes the DESTINATION profile's DB while the
 * active-credential seam (set by AppStoreProvider's effect) may still be
 * mid-transition. Same schema/upgrade path as `openDb()` so opening a
 * not-yet-created destination DB creates it correctly.
 */
export function openDbForCredential(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbNameFor(credentialId), DB_VERSION)
    req.onupgradeneeded = (event) => {
      const db = req.result
      const oldVersion = event.oldVersion
      if (!db.objectStoreNames.contains(CONVERSATIONS_STORE)) {
        const store = db.createObjectStore(CONVERSATIONS_STORE, {
          keyPath: 'id',
        })
        store.createIndex(CONVERSATIONS_UPDATED_INDEX, 'updatedAt', {
          unique: false,
        })
      }
      // v1 → v2: delete and recreate the messages store so any stale
      // { content: string } records are evicted alongside the schema shift.
      if (oldVersion < 2 && db.objectStoreNames.contains(MESSAGES_STORE)) {
        db.deleteObjectStore(MESSAGES_STORE)
      }
      if (!db.objectStoreNames.contains(MESSAGES_STORE)) {
        const store = db.createObjectStore(MESSAGES_STORE, { keyPath: 'id' })
        store.createIndex(MESSAGES_CONV_CREATED_INDEX, ['conversationId', 'createdAt'], {
          unique: false,
        })
        store.createIndex(MESSAGES_CONV_INDEX, 'conversationId', {
          unique: false,
        })
      }
      if (!db.objectStoreNames.contains(IDMAP_STORE)) {
        db.createObjectStore(IDMAP_STORE, { keyPath: 'localId' })
      }
      // v3: additive `tickets` store for payer-side ticket reconciler.
      // Pure-additive — no v2 data touched. Keyed by base64 ticketId
      // (matches reserved.ticket.ticket_id elsewhere). `by-status`
      // index lets the reconciler enumerate non-terminal records cheaply.
      if (!db.objectStoreNames.contains(TICKETS_STORE)) {
        const store = db.createObjectStore(TICKETS_STORE, { keyPath: 'ticketId' })
        store.createIndex(TICKETS_STATUS_INDEX, 'localStatus', { unique: false })
      }
      // v4: the unused `catalog` store; see DB_VERSION.
      if (!db.objectStoreNames.contains(CATALOG_STORE)) {
        db.createObjectStore(CATALOG_STORE, { keyPath: 'url' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/**
 * Drop the per-credential conversation DB. Used when retiring a profile.
 * Safe to call even if no active credential is set; the caller passes
 * the credentialId explicitly so deletion is unambiguous.
 */
export function deleteConversationDb(credentialId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(dbNameFor(credentialId))
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
    req.onblocked = () => resolve()
  })
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | Promise<T>,
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const store = tx.objectStore(storeName)
      const result = fn(store)
      if (result instanceof Promise) {
        result.then(resolve, reject)
        return
      }
      result.onsuccess = () => resolve(result.result)
      result.onerror = () => reject(result.error)
    })
  } finally {
    db.close()
  }
}

export async function putConversationRecord(record: ConversationRecord): Promise<void> {
  await withStore(CONVERSATIONS_STORE, 'readwrite', (store) => store.put(record))
}

export async function putMessageRecord(record: MessageRecord): Promise<void> {
  await withStore(MESSAGES_STORE, 'readwrite', (store) => store.put(record))
}

export async function getMostRecentConversationRecord(): Promise<ConversationRecord | null> {
  return withStore(
    CONVERSATIONS_STORE,
    'readonly',
    (store) =>
      new Promise<ConversationRecord | null>((resolve, reject) => {
        const index = store.index(CONVERSATIONS_UPDATED_INDEX)
        const req = index.openCursor(null, 'prev')
        req.onsuccess = () => {
          const cursor = req.result
          resolve(cursor ? (cursor.value as ConversationRecord) : null)
        }
        req.onerror = () => reject(req.error)
      }),
  )
}

export async function getAllConversationRecords(): Promise<ConversationRecord[]> {
  return withStore(
    CONVERSATIONS_STORE,
    'readonly',
    (store) =>
      new Promise<ConversationRecord[]>((resolve, reject) => {
        const index = store.index(CONVERSATIONS_UPDATED_INDEX)
        const req = index.openCursor(null, 'prev')
        const out: ConversationRecord[] = []
        req.onsuccess = () => {
          const cursor = req.result
          if (cursor) {
            out.push(cursor.value as ConversationRecord)
            cursor.continue()
          } else {
            resolve(out)
          }
        }
        req.onerror = () => reject(req.error)
      }),
  )
}

export async function getMessagesForConversation(conversationId: string): Promise<MessageRecord[]> {
  return withStore(
    MESSAGES_STORE,
    'readonly',
    (store) =>
      new Promise<MessageRecord[]>((resolve, reject) => {
        const index = store.index(MESSAGES_CONV_CREATED_INDEX)
        const range = IDBKeyRange.bound([conversationId, ''], [conversationId, '￿'])
        const req = index.getAll(range)
        req.onsuccess = () => resolve(req.result as MessageRecord[])
        req.onerror = () => reject(req.error)
      }),
  )
}

export async function deleteMessageRecord(messageId: string): Promise<void> {
  await withStore(MESSAGES_STORE, 'readwrite', (store) => store.delete(messageId))
}

// Whole-store read of every message record in the active profile's DB,
// regardless of conversation. Used by the same-passkey history backup,
// which exports
// the raw stored ciphertext records verbatim — no decrypt, no per-
// conversation iteration. Order is unspecified (insertion order under
// fake-indexeddb / most engines); the importer dedupes by id and the
// reader re-sorts by createdAt, so backup ordering is not load-bearing.
export async function getAllMessageRecords(): Promise<MessageRecord[]> {
  return withStore(
    MESSAGES_STORE,
    'readonly',
    (store) => store.getAll() as IDBRequest<MessageRecord[]>,
  )
}

// ─── Key-only + streaming reads (folder mirror) ─────────────────────
//
// `getAllMessageRecords` above materialises every message at once, which is
// fine for a one-shot backup but not for something that runs on a timer: a
// user-pasted image rides inline in the message priv blob as a base64
// dataUrl, capped at 20 MB apiece, so a large archive is hundreds of
// megabytes in one array. The mirror's reconciler therefore diffs on keys and
// streams records through a cursor, materialising one at a time.

export async function getAllConversationRecordKeys(): Promise<string[]> {
  const keys = await withStore(CONVERSATIONS_STORE, 'readonly', (store) => store.getAllKeys())
  return keys.map(String)
}

export async function getAllMessageRecordKeys(): Promise<string[]> {
  const keys = await withStore(MESSAGES_STORE, 'readonly', (store) => store.getAllKeys())
  return keys.map(String)
}

export async function getConversationRecord(id: string): Promise<ConversationRecord | null> {
  const rec = await withStore(
    CONVERSATIONS_STORE,
    'readonly',
    (store) => store.get(id) as IDBRequest<ConversationRecord | undefined>,
  )
  return rec ?? null
}

export async function getMessageRecord(id: string): Promise<MessageRecord | null> {
  const rec = await withStore(
    MESSAGES_STORE,
    'readonly',
    (store) => store.get(id) as IDBRequest<MessageRecord | undefined>,
  )
  return rec ?? null
}

function forEachRecord<T>(storeName: string, visit: (record: T) => void): Promise<void> {
  // Returns a Promise rather than the raw request: `withStore` resolves on a
  // request's own `onsuccess`, which for a cursor fires once per row, so
  // handing it the request would resolve on the FIRST record. The promise
  // form (which `withStore` also accepts) resolves when the cursor runs out,
  // which is what makes this mean "the whole store was visited".
  return withStore(
    storeName,
    'readonly',
    (store) =>
      new Promise<void>((resolve, reject) => {
        const req = store.openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve()
            return
          }
          visit(cursor.value as T)
          cursor.continue()
        }
        req.onerror = () => reject(req.error)
      }),
  )
}

export function forEachConversationRecord(
  visit: (record: ConversationRecord) => void,
): Promise<void> {
  return forEachRecord(CONVERSATIONS_STORE, visit)
}

export function forEachMessageRecord(visit: (record: MessageRecord) => void): Promise<void> {
  return forEachRecord(MESSAGES_STORE, visit)
}

export interface HistoryImportCounts {
  conversationsAdded: number
  conversationsSkipped: number
  messagesAdded: number
  messagesSkipped: number
}

// Additive, dedupe-by-record-ID import of raw conversation + message
// records into the active profile's DB — the write half of the same-
// passkey history restore. A record whose `id` already exists is skipped
// (never overwritten), so re-importing the same backup is idempotent and
// importing into a profile that already holds some of those conversations
// merges rather than clobbers. Both stores are written in a single
// readwrite transaction so a mid-import failure leaves nothing partially
// applied. Caller is responsible for re-hydrating the slice afterwards.
export async function importHistoryRecords(
  conversations: ConversationRecord[],
  messages: MessageRecord[],
): Promise<HistoryImportCounts> {
  const db = await openDb()
  try {
    return await importRecordsInto(db, conversations, messages)
  } finally {
    db.close()
  }
}

// Shared additive, dedupe-by-record-ID write half. Operates on an
// already-open DB so both the active-profile importer (Path 1 restore) and
// the by-credential carry (Path 2) reuse the exact same transaction shape.
function importRecordsInto(
  db: IDBDatabase,
  conversations: ConversationRecord[],
  messages: MessageRecord[],
): Promise<HistoryImportCounts> {
  return new Promise<HistoryImportCounts>((resolve, reject) => {
    const counts: HistoryImportCounts = {
      conversationsAdded: 0,
      conversationsSkipped: 0,
      messagesAdded: 0,
      messagesSkipped: 0,
    }
    const tx = db.transaction([CONVERSATIONS_STORE, MESSAGES_STORE], 'readwrite')
    const convStore = tx.objectStore(CONVERSATIONS_STORE)
    const msgStore = tx.objectStore(MESSAGES_STORE)
    // get-then-conditional-put within one transaction: the put queued
    // inside a get's onsuccess keeps the tx alive (a pending request is
    // outstanding), so all writes land before oncomplete fires.
    for (const rec of conversations) {
      const getReq = convStore.get(rec.id)
      getReq.onsuccess = () => {
        if (getReq.result === undefined) {
          convStore.put(rec)
          counts.conversationsAdded++
        } else {
          counts.conversationsSkipped++
        }
      }
    }
    for (const rec of messages) {
      const getReq = msgStore.get(rec.id)
      getReq.onsuccess = () => {
        if (getReq.result === undefined) {
          msgStore.put(rec)
          counts.messagesAdded++
        } else {
          counts.messagesSkipped++
        }
      }
    }
    tx.oncomplete = () => resolve(counts)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/**
 * Read a specific profile's RAW (still-encrypted) conversation + message
 * records by explicit credentialId, independent of the active profile. The
 * SOURCE half of the Path 2 on-device history carry: the records come out
 * sealed under the source's `dek.content` and the carry re-encrypts them
 * under the destination's. Returns empty arrays for a profile with no
 * history.
 */
export async function readProfileHistoryRecords(
  credentialId: string,
): Promise<{ conversations: ConversationRecord[]; messages: MessageRecord[] }> {
  const db = await openDbForCredential(credentialId)
  try {
    return await new Promise<{ conversations: ConversationRecord[]; messages: MessageRecord[] }>(
      (resolve, reject) => {
        const tx = db.transaction([CONVERSATIONS_STORE, MESSAGES_STORE], 'readonly')
        const convReq = tx.objectStore(CONVERSATIONS_STORE).getAll()
        const msgReq = tx.objectStore(MESSAGES_STORE).getAll()
        tx.oncomplete = () =>
          resolve({
            conversations: convReq.result as ConversationRecord[],
            messages: msgReq.result as MessageRecord[],
          })
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      },
    )
  } finally {
    db.close()
  }
}

/**
 * Additive, dedupe-by-record-ID write into a specific profile's DB by
 * explicit credentialId — the DESTINATION half of the Path 2 history carry.
 * Mirrors `importHistoryRecords` but targets the destination profile's DB
 * directly (creating it if absent) rather than the active profile, so the
 * carry does not depend on the active-credential effect having settled.
 */
export async function writeProfileHistoryRecords(
  credentialId: string,
  conversations: ConversationRecord[],
  messages: MessageRecord[],
): Promise<HistoryImportCounts> {
  const db = await openDbForCredential(credentialId)
  try {
    return await importRecordsInto(db, conversations, messages)
  } finally {
    db.close()
  }
}

export async function deleteConversationRecord(conversationId: string): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([CONVERSATIONS_STORE, MESSAGES_STORE], 'readwrite')
      tx.objectStore(CONVERSATIONS_STORE).delete(conversationId)
      const msgIndex = tx.objectStore(MESSAGES_STORE).index(MESSAGES_CONV_INDEX)
      const cursorReq = msgIndex.openCursor(IDBKeyRange.only(conversationId))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (cursor) {
          cursor.delete()
          cursor.continue()
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/**
 * Atomically write one conversation record plus all of its message records
 * in a single readwrite transaction across both stores — the storage half of
 * a chat fork. Unlike
 * `importRecordsInto` this is an unconditional `put` with no dedupe-by-ID:
 * fork mints fresh UUIDs, so no collision with the source is possible, and a
 * partial write must never leave the new conversation without its prefix.
 * Mirrors `deleteConversationRecord`'s all-or-nothing atomicity posture.
 */
export async function writeForkedRecords(
  conversation: ConversationRecord,
  messages: MessageRecord[],
): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([CONVERSATIONS_STORE, MESSAGES_STORE], 'readwrite')
      tx.objectStore(CONVERSATIONS_STORE).put(conversation)
      const msgStore = tx.objectStore(MESSAGES_STORE)
      for (const rec of messages) msgStore.put(rec)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function putTicketRecord(record: PersistedTicket): Promise<void> {
  await withStore(TICKETS_STORE, 'readwrite', (store) => store.put(record))
}

export async function getTicketRecord(ticketId: string): Promise<PersistedTicket | null> {
  const out = await withStore(
    TICKETS_STORE,
    'readonly',
    (store) =>
      new Promise<PersistedTicket | null>((resolve, reject) => {
        const req = store.get(ticketId)
        req.onsuccess = () => resolve((req.result as PersistedTicket | undefined) ?? null)
        req.onerror = () => reject(req.error)
      }),
  )
  return out
}

// Returns every ticket whose `localStatus` is non-terminal (i.e. every
// row in the store — terminal tickets are deleted on box-absent). The
// reconciler scans this list each sweep and matches against the
// authoritative on-chain box state. Uses the `by-status` index so a
// future "queryable terminal states" change can re-use the same cursor
// shape without reshuffling the schema.
export async function getNonTerminalTicketRecords(): Promise<PersistedTicket[]> {
  return withStore(
    TICKETS_STORE,
    'readonly',
    (store) =>
      new Promise<PersistedTicket[]>((resolve, reject) => {
        const index = store.index(TICKETS_STATUS_INDEX)
        const req = index.openCursor()
        const out: PersistedTicket[] = []
        req.onsuccess = () => {
          const cursor = req.result
          if (cursor) {
            out.push(cursor.value as PersistedTicket)
            cursor.continue()
          } else {
            resolve(out)
          }
        }
        req.onerror = () => reject(req.error)
      }),
  )
}

export async function deleteTicketRecord(ticketId: string): Promise<void> {
  await withStore(TICKETS_STORE, 'readwrite', (store) => store.delete(ticketId))
}

export async function clearAll(): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        [CONVERSATIONS_STORE, MESSAGES_STORE, IDMAP_STORE, TICKETS_STORE],
        'readwrite',
      )
      tx.objectStore(CONVERSATIONS_STORE).clear()
      tx.objectStore(MESSAGES_STORE).clear()
      tx.objectStore(IDMAP_STORE).clear()
      tx.objectStore(TICKETS_STORE).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
