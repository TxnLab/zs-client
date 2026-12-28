// The apps this device has connected: `zs-connect-<credentialId>`.
//
// A standalone database per credential, following `zs-connectors-<cred>`, so
// the chat DB's `DB_VERSION` is untouched and an account move starts the new
// profile with no list rather than ciphertext it cannot open.
//
// It holds three kinds of row. A grant's (version 2) names the site a spending
// grant was made for, which nothing on chain says. A card's (version 1) is of
// an account an earlier build gave an app: read, so Settings can still switch
// it off, and never written. The third (version 3) is the user's own name for a
// grant they made themselves, and is ./agent-names's.
//
// **The origin is the secret; the id is not.** A row is keyed in the clear by
// what is public on chain: the network and the grant's number, or the card's
// address. Both are already tied to the user's account there, so keying by
// them reveals nothing a chain reader lacks. The origin, which names the site
// the user uses, is only in the sealed record, so a stolen profile shows no
// app names.
//
// **Writes follow `persistence/zs-journal.ts`, not `connection-store.ts`.** A
// record must be on disk before a transaction that makes its grant is signed,
// or a reload between the two leaves a grant no list on this device can name.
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
// Nothing here deletes a site's row or a card's. A row that does not open
// (another key, another version) is skipped when listing, never removed, so a
// profile that comes back finds it. Save never deletes either, but it does
// decide what to do with a row it cannot read: one of a later version makes it
// throw and write nothing, because this writer must not replace what a later
// build stored; one of its own version that fails to open (corrupt, or sealed
// under a key this profile no longer derives) is overwritten with `addedAt`
// restarted, because it was already unreadable and refusing would stop this
// device ever recording that grant again.
//
// An account move (`migration/discard-source.ts`) does not delete this
// database, unlike the connectors one. Its rows are the device's only pointer
// to cards that may still hold the user's money, and nothing sweeps those
// cards on a move.

import type { Network } from '../algorand/network.ts'
import type { EncryptionCodec } from '../persistence/codec.ts'

const DB_VERSION = 1
const STORE = 'apps'

/** Each bumped only by a change its readers must refuse rather than misread. */
export const CONNECT_APP_RECORD_VERSION = 1
export const CONNECT_GRANT_RECORD_VERSION = 2

export const OPEN_TIMEOUT_MS = 10_000

/**
 * Every row's plaintext is padded to this many characters before sealing. The
 * worst real record measures 478 (see app-store.test.ts); the rest is headroom.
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

/** The sealed plaintext of a card's row. */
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

export interface ConnectGrantEntry {
  network: Network
  origin: string
  escrowAppId: bigint
  /** Decimal. */
  grantId: string
}

/** The sealed plaintext of a grant's row. */
export interface ConnectGrant extends Omit<ConnectGrantEntry, 'escrowAppId'> {
  id: string
  /** Decimal: JSON holds no bigint. */
  escrowAppId: string
  /** Epoch ms this device first recorded the grant. */
  addedAt: number
  /** Epoch ms of the last approval on this device that reached the grant. */
  seenAt: number
}

export interface StoredRecord {
  id: string
  v: number
  sealed: Uint8Array
}

export function connectAppId(network: Network, cardAddress: string): string {
  return `${network}:${cardAddress}`
}

/** No card's: an address holds no colon, and is longer than "g". */
export function connectGrantId(e: {
  network: Network
  escrowAppId: bigint | string
  grantId: string
}): string {
  return `${e.network}:g:${e.escrowAppId}:${e.grantId}`
}

/**
 * The record key is the id, so without it in the AAD a row copied over another
 * row's key would open and list the wrong app against that grant or card.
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

export async function withDb<T>(
  credentialId: string,
  fn: (db: IDBDatabase) => Promise<T>,
): Promise<T> {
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
export function run<T>(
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

export async function sealConnectGrant(
  grant: ConnectGrant,
  codec: EncryptionCodec,
): Promise<StoredRecord> {
  const json = JSON.stringify(grant)
  // Never seal an unpadded row: its length would carry the origin's.
  if (json.length > SEALED_PLAINTEXT_LENGTH) {
    throw new ConnectStoreError('the app record is too long to store')
  }
  return {
    id: grant.id,
    v: CONNECT_GRANT_RECORD_VERSION,
    sealed: await codec.encrypt(json.padEnd(SEALED_PLAINTEXT_LENGTH, ' '), connectAppAad(grant.id)),
  }
}

/**
 * Null for anything that cannot be trusted as this row's: another version, a
 * seal under a key this profile cannot derive, a row moved from another id, or
 * a plaintext whose own fields do not make the id it sits under.
 */
async function unseal<T extends { id: string }>(
  stored: StoredRecord,
  codec: EncryptionCodec,
  version: number,
  idOf: (row: T) => string,
): Promise<T | null> {
  if (stored.v !== version) return null
  try {
    const row = JSON.parse(await codec.decrypt(stored.sealed, connectAppAad(stored.id))) as T
    return row.id === stored.id && idOf(row) === stored.id ? row : null
  } catch {
    return null
  }
}

export function unsealConnectApp(
  stored: StoredRecord,
  codec: EncryptionCodec,
): Promise<ConnectApp | null> {
  return unseal<ConnectApp>(stored, codec, CONNECT_APP_RECORD_VERSION, (app) =>
    connectAppId(app.network, app.cardAddress),
  )
}

export function unsealConnectGrant(
  stored: StoredRecord,
  codec: EncryptionCodec,
): Promise<ConnectGrant | null> {
  return unseal<ConnectGrant>(stored, codec, CONNECT_GRANT_RECORD_VERSION, connectGrantId)
}

export async function saveConnectGrant(
  credentialId: string,
  entry: ConnectGrantEntry,
  codec: EncryptionCodec,
  now: number = Date.now(),
): Promise<ConnectGrant> {
  const id = connectGrantId(entry)
  return withDb(credentialId, async (db) => {
    const existing = await run<StoredRecord | undefined>(db, 'readonly', (s) => s.get(id))
    if (existing && existing.v !== CONNECT_GRANT_RECORD_VERSION) {
      throw new ConnectStoreError('this grant is recorded by a newer version of the app')
    }
    const prior = existing ? await unsealConnectGrant(existing, codec) : null
    const grant: ConnectGrant = {
      network: entry.network,
      origin: entry.origin,
      escrowAppId: entry.escrowAppId.toString(),
      grantId: entry.grantId,
      id,
      addedAt: prior ? prior.addedAt : now,
      seenAt: now,
    }
    const record = await sealConnectGrant(grant, codec)
    await run(db, 'readwrite', (s) => s.put(record))
    return grant
  })
}

/** Every row of this device's that opens, of either kind. */
export async function listConnected(
  credentialId: string,
  codec: EncryptionCodec,
): Promise<{ cards: ConnectApp[]; grants: ConnectGrant[] }> {
  return withDb(credentialId, async (db) => {
    const rows = await run<StoredRecord[]>(db, 'readonly', (s) => s.getAll())
    const cards = await Promise.all(rows.map((r) => unsealConnectApp(r, codec)))
    const grants = await Promise.all(rows.map((r) => unsealConnectGrant(r, codec)))
    return { cards: cards.filter((c) => c !== null), grants: grants.filter((g) => g !== null) }
  })
}
