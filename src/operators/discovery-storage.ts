/**
 * Where the tab's discovery saves its catalog: one IndexedDB key-value store,
 * outside every profile, because discovery runs before login. It holds the
 * chain's node set and the nodes' own advertisements in the SDK's catalog
 * format, nothing of the payer's.
 */

import type { StorageAdapter } from '@txnlab/zerosignal'

const DB_NAME = 'zs-discovery'
const DB_VERSION = 1
const STORE = 'kv'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// Resolves on the transaction's completion, not the request's success: a
// write is durable only then.
async function run<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const req = fn(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(req.result)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

/** The SDK's StorageAdapter over the discovery store. */
export function discoveryStorage(): StorageAdapter {
  return {
    async get(key) {
      const v: unknown = await run('readonly', (s) => s.get(key))
      return typeof v === 'string' ? v : undefined
    },
    async set(key, value) {
      await run('readwrite', (s) => s.put(value, key))
    },
    async delete(key) {
      await run('readwrite', (s) => s.delete(key))
    },
  }
}
