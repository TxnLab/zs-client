// The apps this device has connected: `zs-connect-<credentialId>`.
//
// A standalone database per credential, following `zs-connectors-<cred>`, so
// the chat DB's `DB_VERSION` is untouched and an account move starts the new
// profile with no list rather than ciphertext it cannot open.
//
// **The origin is the secret; the id is not.** A row is keyed by
// `<network>:<cardAddress>` in the clear. The card address is already tied to
// the user's account on chain (the fund group sends to it), so keying by it
// reveals nothing a chain reader lacks. The origin, which names the site the
// user uses, is only in the sealed record, so a stolen profile shows card
// addresses and no app names.
//
// **Writes follow `persistence/zs-journal.ts`, not `connection-store.ts`.** A
// record must be on disk before a transaction that funds its card is signed,
// or a reload between the two leaves a card holding money that no list shows.
// So a write asks for strict durability and resolves on the transaction's
// commit, never on the request's success, which a later abort can undo.
//
// Opening is bounded because the caller holds a cross-tab Web Lock on the
// user's account while it waits; an open stuck behind another tab's upgrade
// would otherwise freeze every other tab's approvals.
//
// **The sealed length is fixed.** Age adds a constant to the plaintext length
// and the id is in the clear, so an unpadded row would give away the origin's
// length to the byte; the list of origins allowed to connect is public, and a
// length would name the app. The plaintext is padded with trailing spaces to
// `SEALED_PLAINTEXT_LENGTH`, which `JSON.parse` ignores.
//
// Nothing here deletes a row. A row that does not open (another key, another
// version) is skipped when listing, never removed, so a profile that comes
// back finds it. Save never deletes either, but it does decide what to do with
// a row it cannot read: one of another version (`v` is not ours) makes it
// throw and write nothing, because a v1 writer must not replace what a later
// build stored; one of the current version that fails to open (corrupt, or
// sealed under a key this profile no longer derives) is overwritten with
// `addedAt` restarted, because it was already unreadable and refusing would
// stop this device ever recording that card again.
//
// An account move (`migration/discard-source.ts`) does not delete this
// database, unlike the connectors one. Its rows are the device's only pointer
// to cards that may still hold the user's money, and nothing sweeps those
// cards on a move.

import type { Network } from '../algorand/network.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'

const DB_VERSION = 1
const STORE = 'apps'

/** Bumped only by a change a v1 reader must refuse rather than misread. */
export const CONNECT_APP_RECORD_VERSION = 1

export const OPEN_TIMEOUT_MS = 10_000

/**
 * Every row's plaintext is padded to this many characters before sealing. The
 * worst real record measures 540 (see app-store.test.ts); the rest is headroom.
 */
export const SEALED_PLAINTEXT_LENGTH = 1024

// Built in a function: a string constant at module scope can survive dead-code
// elimination in a build without the feature flag (see seed.ts).
const dbName = (credentialId: string) => `zs-connect-${credentialId}`

/** Could not read or write this device's list, as opposed to a chain or signing failure. */
export class ConnectStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ConnectStoreError'
  }
}

/** The sealed plaintext. */
export interface ConnectApp {
  id: string
  network: Network
  origin: string
  rail: 'algorand'
  generation: number
  cardAddress: string
  /** Epoch ms this device first recorded the card. */
  addedAt: number
  /** Epoch ms of the last approval on this device that reached the card. */
  seenAt: number
}

export interface ConnectAppEntry {
  network: Network
  origin: string
  generation: number
  cardAddress: string
}

interface StoredRecord {
  id: string
  v: number
  sealed: Uint8Array
}

export function connectAppId(network: Network, cardAddress: string): string {
  return `${network}:${cardAddress}`
}

/**
 * The record key is the id, so without it in the AAD a row copied over another
 * card's key would open and list the wrong app against that card.
 */
export function connectAppAad(id: string): Uint8Array {
  return new TextEncoder().encode(`connect:app:${id}`)
}

function wrap(e: unknown, what: string): ConnectStoreError {
  if (e instanceof ConnectStoreError) return e
  const detail = e instanceof Error ? e.message : String(e)
  return new ConnectStoreError(`${what}: ${detail}`, { cause: e })
}

function openDb(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false
    let req: IDBOpenDBRequest
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new ConnectStoreError('could not open the app list in time'))
    }, OPEN_TIMEOUT_MS)
    const fail = (e: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    }
    try {
      req = indexedDB.open(dbName(credentialId), DB_VERSION)
    } catch (e) {
      fail(wrap(e, 'could not open the app list'))
      return
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'id' })
      }
    }
    req.onsuccess = () => {
      if (settled) {
        // Arrived after the caller was told it failed: nobody will close it.
        req.result.close()
        return
      }
      settled = true
      clearTimeout(timer)
      resolve(req.result)
    }
    req.onerror = () => fail(wrap(req.error, 'could not open the app list'))
    req.onblocked = () => fail(new ConnectStoreError('the app list is blocked by another tab'))
  })
}

async function withDb<T>(credentialId: string, fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await openDb(credentialId)
  try {
    return await fn(db)
  } catch (e) {
    throw wrap(e, 'the app list failed')
  } finally {
    db.close()
  }
}

/** Resolved on commit, not on the request: an aborted write must not read as saved. */
function run<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode, { durability: 'strict' })
    const req = op(tx.objectStore(STORE))
    tx.oncomplete = () => resolve(req.result)
    tx.onerror = () => reject(tx.error ?? req.error)
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'))
  })
}

export async function sealConnectApp(
  app: ConnectApp,
  codec: EncryptionCodec,
): Promise<StoredRecord> {
  const json = JSON.stringify(app)
  // Never seal an unpadded row: its length would carry the origin's.
  if (json.length > SEALED_PLAINTEXT_LENGTH) {
    throw new ConnectStoreError('the app record is too long to store')
  }
  return {
    id: app.id,
    v: CONNECT_APP_RECORD_VERSION,
    sealed: await codec.encrypt(json.padEnd(SEALED_PLAINTEXT_LENGTH, ' '), connectAppAad(app.id)),
  }
}

/**
 * Null for anything that cannot be trusted as this row's app: an unknown
 * version, a seal under a key this profile cannot derive, a row moved from
 * another id, or a plaintext whose own fields do not make the id it sits under.
 */
export async function unsealConnectApp(
  stored: StoredRecord,
  codec: EncryptionCodec,
): Promise<ConnectApp | null> {
  if (stored.v !== CONNECT_APP_RECORD_VERSION) return null
  try {
    const app = JSON.parse(
      await codec.decrypt(stored.sealed, connectAppAad(stored.id)),
    ) as ConnectApp
    if (app.id !== stored.id) return null
    if (app.id !== connectAppId(app.network, app.cardAddress)) return null
    return app
  } catch {
    return null
  }
}

export async function saveConnectApp(
  credentialId: string,
  entry: ConnectAppEntry,
  codec: EncryptionCodec,
  now: number = Date.now(),
): Promise<ConnectApp> {
  const id = connectAppId(entry.network, entry.cardAddress)
  return withDb(credentialId, async (db) => {
    const existing = await run<StoredRecord | undefined>(db, 'readonly', (s) => s.get(id))
    if (existing && existing.v !== CONNECT_APP_RECORD_VERSION) {
      throw new ConnectStoreError('this card is recorded by a newer version of the app')
    }
    const prior = existing ? await unsealConnectApp(existing, codec) : null
    const app: ConnectApp = {
      network: entry.network,
      origin: entry.origin,
      generation: entry.generation,
      cardAddress: entry.cardAddress,
      id,
      rail: 'algorand',
      addedAt: prior ? prior.addedAt : now,
      seenAt: now,
    }
    const record = await sealConnectApp(app, codec)
    await run(db, 'readwrite', (s) => s.put(record))
    return app
  })
}

export async function listConnectApps(
  credentialId: string,
  codec: EncryptionCodec,
): Promise<ConnectApp[]> {
  return withDb(credentialId, async (db) => {
    const rows = await run<StoredRecord[]>(db, 'readonly', (s) => s.getAll())
    const apps = await Promise.all(rows.map((r) => unsealConnectApp(r, codec)))
    return apps.filter((a): a is ConnectApp => a !== null)
  })
}

export async function loadConnectApp(
  credentialId: string,
  id: string,
  codec: EncryptionCodec,
): Promise<ConnectApp | null> {
  return withDb(credentialId, async (db) => {
    const row = await run<StoredRecord | undefined>(db, 'readonly', (s) => s.get(id))
    return row ? unsealConnectApp(row, codec) : null
  })
}
