// The app list's version 1 rows, which an earlier build wrote for the accounts
// it gave apps. The app only reads them now, so tests write their own.

import type { Network } from '../algorand/network'
import {
  connectAppAad,
  connectAppId,
  listConnected,
  type ConnectApp,
  type StoredRecord,
} from '../connect/app-store'
import type { EncryptionCodec } from '../persistence/codec'

export interface CardEntry {
  network: Network
  origin: string
  generation: number
  cardAddress: string
}

export async function sealCardRow(app: ConnectApp, codec: EncryptionCodec): Promise<StoredRecord> {
  const sealed = await codec.encrypt(JSON.stringify(app).padEnd(1024, ' '), connectAppAad(app.id))
  return { id: app.id, v: 1, sealed }
}

/** Writes a row as it is, whatever it holds. */
export async function putRow(credentialId: string, row: unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(`zs-connect-${credentialId}`)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('apps', 'readwrite')
      tx.objectStore('apps').put(row)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function saveCardRow(
  credentialId: string,
  entry: CardEntry,
  codec: EncryptionCodec,
  now: number = Date.now(),
): Promise<ConnectApp> {
  const app: ConnectApp = {
    ...entry,
    id: connectAppId(entry.network, entry.cardAddress),
    rail: 'algorand',
    addedAt: now,
    seenAt: now,
  }
  // Makes the database, as the app's own first read does.
  await listConnected(credentialId, codec)
  await putRow(credentialId, await sealCardRow(app, codec))
  return app
}
