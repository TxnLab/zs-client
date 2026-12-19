// Per-profile connector connections: `zs-connectors-<credentialId>`.
//
// A standalone database, following the `zs-mirror-<cred>` precedent in
// `persistence/mirror/bookkeeping.ts`, so the chat DB's `DB_VERSION` is never
// bumped for a feature that is still a probe. Per-credential for the same
// reason the mirror is: an account move derives different keys, so profile B
// starts with no connections rather than with A's ciphertext it cannot open.
//
// **Nothing but the vendor id is stored in the clear.** A connection carries an
// access token and a refresh token — bearer credentials to the user's Linear or
// Notion workspace — so the whole record is sealed, as `saveConnection` seals
// the S3 credential. The registered client id and the endpoints are not
// secret, but sealing them too costs nothing and keeps the "what does a stolen
// profile reveal" answer to one line: which vendors are connected.
//
// At-rest shape: this record
// lives only in IndexedDB and never leaves the device, so it is stored as raw
// AGE bytes — the canonical IDB shape — not as the base64 string the S3
// credential keeps (that one is a pre-existing format the migration held
// fixed). The codec's `decrypt` still accepts a string, so a record some future
// boundary writes base64-shaped remains readable.

import type {
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client'

import type { EncryptionCodec } from '../persistence/codec.ts'

const DB_NAME_PREFIX = 'zs-connectors'
const DB_VERSION = 1
const STORE = 'connections'

/** Bumped only by a change a v1 reader must refuse rather than misread. */
export const CONNECTION_RECORD_VERSION = 1

/** The sealed plaintext. */
export interface ConnectorConnection {
  vendorId: string
  serverUrl: string
  /** The client this origin registered via RFC 7591; per-origin, so per-deploy alias. */
  client: StoredOAuthClientInformation
  tokens: StoredOAuthTokens
  /** Epoch ms the access token expires, from `expires_in` at the moment it was saved. */
  expiresAt: number | null
  /** Endpoints from RFC 9728 + RFC 8414 discovery, so reuse needs no rediscovery. */
  discovery: OAuthDiscoveryState
  savedAt: number
}

interface StoredRecord {
  vendorId: string
  v: number
  sealed: Uint8Array | string
}

/**
 * One AAD slot per vendor. The record key is the vendor id, so without the id
 * in the AAD a Linear row copied over Notion's key would open cleanly and hand
 * Notion's server a Linear token. With it, the swapped row fails to decrypt.
 * The `connectors:` prefix keeps the slot disjoint from every other record
 * this codec could ever be asked to open.
 */
export function connectionAad(vendorId: string): Uint8Array {
  return new TextEncoder().encode(`connectors:connection:${vendorId}`)
}

function openDb(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${DB_NAME_PREFIX}-${credentialId}`, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'vendorId' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** One request against this profile's connections store. Google Drive keeps its
 *  own sealed record here too (drive/store.ts), so a move's wipe covers it. */
export async function withStore<T>(
  credentialId: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb(credentialId)
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE))
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

export async function sealConnection(
  connection: ConnectorConnection,
  codec: EncryptionCodec,
): Promise<StoredRecord> {
  return {
    vendorId: connection.vendorId,
    v: CONNECTION_RECORD_VERSION,
    sealed: await codec.encrypt(JSON.stringify(connection), connectionAad(connection.vendorId)),
  }
}

/**
 * Null for anything that cannot be trusted as this vendor's connection: an
 * unknown version, a seal under a key this profile cannot derive, or a row
 * moved from another vendor's slot. Every one of those has the same recovery —
 * connect again — so they are not distinguished to the caller.
 */
export async function unsealConnection(
  stored: StoredRecord,
  codec: EncryptionCodec,
): Promise<ConnectorConnection | null> {
  if (stored.v !== CONNECTION_RECORD_VERSION) return null
  try {
    const parsed = JSON.parse(
      await codec.decrypt(stored.sealed, connectionAad(stored.vendorId)),
    ) as ConnectorConnection
    // The AAD already binds the slot; this catches a plaintext that was sealed
    // for this slot with the wrong vendor inside it, which only a bug can make.
    return parsed.vendorId === stored.vendorId ? parsed : null
  } catch {
    return null
  }
}

export async function saveConnectorConnection(
  credentialId: string,
  connection: ConnectorConnection,
  codec: EncryptionCodec,
): Promise<void> {
  const record = await sealConnection(connection, codec)
  await withStore(credentialId, 'readwrite', (s) => s.put(record))
}

export async function loadConnectorConnection(
  credentialId: string,
  vendorId: string,
  codec: EncryptionCodec,
): Promise<ConnectorConnection | null> {
  const stored = await withStore<StoredRecord | undefined>(credentialId, 'readonly', (s) =>
    s.get(vendorId),
  )
  return stored ? unsealConnection(stored, codec) : null
}

export async function deleteConnectorConnection(
  credentialId: string,
  vendorId: string,
): Promise<void> {
  await withStore(credentialId, 'readwrite', (s) => s.delete(vendorId))
}

/** Whether a record exists, without opening it: the per-turn "still connected?" check. */
export async function hasConnectorConnection(
  credentialId: string,
  vendorId: string,
): Promise<boolean> {
  const count = await withStore<number>(credentialId, 'readonly', (s) => s.count(vendorId))
  return count > 0
}
