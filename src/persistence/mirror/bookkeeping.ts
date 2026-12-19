// Per-profile mirror bookkeeping: `zs-mirror-<credentialId>`.
//
// A standalone database rather than new stores on the chat DB, following the
// `hayai-userprompt-<cred>` / `hayai-rag-<cred>` precedent. That keeps the
// chat DB's `DB_VERSION` where it is — a bump there means an upgrade path for
// every existing profile, and this feature has no business forcing one.
//
// **Deliberately plaintext.** It holds record ids, stamps, push fingerprints
// and opaque per-file revision tokens — no prompts, no completions, no titles.
// The chat DB already keeps `createdAt`, `role` and `terminalReason` in the
// clear for indexing, and the ticket store is plaintext for the same reason, so
// this adds no at-rest exposure that isn't already there. Everything that
// leaves the machine is sealed; this never leaves the machine.
//
// That claim is load-bearing and it constrains what may be stored here. The
// bucket backend is the case it anticipated: its connection descriptor carries
// an access key, so it is NOT stored as a plain record. `saveConnection` seals
// the whole config with the mirror codec under its own AAD and writes only the
// ciphertext, which is what keeps the sentence above true — everything in the
// clear here is still ids, stamps and revision tokens. Anything else with a
// secret in it has to do the same.
//
// It is also per-credential, which is what makes an account move behave
// correctly for free: account B derives different keys and cannot read A's
// folder, so B simply starts with no connection and the mirror stays off until
// the user connects one.

import { base64 } from '@scure/base'

import type { EncryptionCodec } from '../codec.ts'
import type { S3MirrorConfig } from './backends/s3/client.ts'
import type { S3ProviderId } from './backends/s3/providers.ts'
import type { ConversationStamps, MessageStamps, Stamp } from './types.ts'

const DB_NAME_PREFIX = 'zs-mirror'
const DB_VERSION = 1

const META_STORE = 'meta'
const RECORDS_STORE = 'records'
const INDEX_STORE = 'folderIndex'
const OUTBOX_STORE = 'outbox'

// Module-level active credential, installed on the same seam as the chat DB's
// `setActiveCredentialId`. Never persisted: a stale "last active profile"
// pointer is exactly how records land in the wrong profile's database.
let activeCredentialId: string | null = null

export function setActiveMirrorCredential(credentialId: string | null): void {
  activeCredentialId = credentialId
}

export function getActiveMirrorCredential(): string | null {
  return activeCredentialId
}

export class MirrorNotReadyError extends Error {
  constructor() {
    super('mirror: no active credential')
    this.name = 'MirrorNotReadyError'
  }
}

function openMirrorDb(credentialId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${DB_NAME_PREFIX}-${credentialId}`, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      // Out-of-line keys: one row per named setting.
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE)
      if (!db.objectStoreNames.contains(RECORDS_STORE)) {
        db.createObjectStore(RECORDS_STORE, { keyPath: 'recordId' })
      }
      if (!db.objectStoreNames.contains(INDEX_STORE)) {
        db.createObjectStore(INDEX_STORE, { keyPath: 'path' })
      }
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        db.createObjectStore(OUTBOX_STORE, { keyPath: 'seq', autoIncrement: true })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const cid = activeCredentialId
  if (!cid) throw new MirrorNotReadyError()
  const db = await openMirrorDb(cid)
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const req = fn(tx.objectStore(storeName))
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

// ─── Meta ───────────────────────────────────────────────────────────

const META_DEVICE_ID = 'deviceId'
/** Pre-port key: a bare `FileSystemDirectoryHandle`. Read-only now — see `loadConnection`. */
const META_HANDLE = 'directoryHandle'
const META_CONNECTION = 'connection'
const META_ROOT_NAME = 'rootName'
const META_PROVIDER = 'provider'
const META_SEQ = 'seq'
const META_HLC = 'hlc'
const META_LAST_SCAN = 'lastFullScanAt'
/** Identity of the folder the push ledger describes. */
const META_FOLDER_ID = 'connectedFolderId'

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return withStore<T | undefined>(
    META_STORE,
    'readonly',
    (s) => s.get(key) as IDBRequest<T | undefined>,
  )
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await withStore(META_STORE, 'readwrite', (s) => s.put(value, key))
}

/**
 * This device's stable id, minted on first use.
 *
 * Sixteen random bytes with no relationship to the credential, passkey,
 * Algorand address or user agent — it exists only to namespace this device's
 * subtree, and it dies with the profile. What it reveals to anyone holding
 * the folder is how many devices have written and how many files each wrote,
 * which the directory structure discloses regardless.
 */
export async function getDeviceId(): Promise<string> {
  const existing = await getMeta<string>(META_DEVICE_ID)
  if (existing) return existing
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const minted = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  await setMeta(META_DEVICE_ID, minted)
  return minted
}

/**
 * Where this profile mirrors to, in a form that survives a browser restart.
 *
 * A discriminated union rather than a bare handle because "the target" is the
 * one part of the mirror that is genuinely backend-specific: File System Access
 * remembers a folder by handle, and the bucket backend remembers an endpoint
 * and a key pair. Everything else in this file describes records, not
 * transports.
 *
 * `FileSystemDirectoryHandle` is structured-cloneable, so IndexedDB can hold it
 * across sessions — which is the only reason reconnecting doesn't mean
 * re-picking the folder every time the browser restarts. The permission it
 * carries can still lapse; that is a separate question, asked through the
 * backend's `isReachable` / `reconnect`.
 */
export type MirrorConnection =
  | { kind: 'fs-access'; handle: FileSystemDirectoryHandle }
  | {
      kind: 's3'
      config: S3MirrorConfig
      /**
       * Which preset the user picked. Not a secret and not used by the
       * transport — it is kept so a connection string handed to another device
       * arrives on the right preset. That is more than cosmetic for a vendor
       * with one signing region: landing on `other` leaves the region field
       * editable, and a user "correcting" Filebase's `auto` to `us-east-1`
       * breaks every signature.
       */
      providerId?: S3ProviderId
    }

/**
 * What actually lands in IndexedDB.
 *
 * The folder arm stores its handle directly — a handle is a capability, not a
 * secret, and it is worthless to anyone who cannot also satisfy the browser's
 * permission prompt. The bucket arm stores ciphertext and nothing else: an
 * access key IS a bearer credential, and a plaintext copy of one sitting in a
 * database this file's header describes as deliberately plaintext would be a
 * defect in two places at once.
 */
type StoredConnection =
  | { kind: 'fs-access'; handle: FileSystemDirectoryHandle }
  // `providerId` sits OUTSIDE the seal deliberately: it is a vendor name, not a
  // credential, and sealing it would mean a profile that cannot re-derive its
  // codec loses the ability to name what it was connected to.
  // The sealed credential is one of the formats held fixed at base64 through
  // the at-rest bytes migration: `saveConnection` encodes so what is STORED stays a
  // string. The read side tolerates bytes as well, as a belt against a value
  // some build left byte-shaped — this is the one record the migration cannot
  // regenerate, and losing it silently disconnects the user's bucket.
  | { kind: 's3'; sealed: string | Uint8Array; providerId?: S3ProviderId }

/**
 * Its own AAD, so a sealed connection cannot be replayed into any other slot
 * this codec protects. Follows the fixed-record-key pattern in
 * `state/user-prompt/store.ts`.
 */
function connectionAad(): Uint8Array {
  return new TextEncoder().encode('mirror:connection')
}

export async function saveConnection(
  connection: MirrorConnection,
  targetName: string,
  codec: EncryptionCodec,
): Promise<void> {
  const stored: StoredConnection =
    connection.kind === 's3'
      ? {
          kind: 's3',
          sealed: base64.encode(
            await codec.encrypt(JSON.stringify(connection.config), connectionAad()),
          ),
          providerId: connection.providerId,
        }
      : connection
  await setMeta(META_CONNECTION, stored)
  await setMeta(META_ROOT_NAME, targetName)
}

export async function loadConnection(codec: EncryptionCodec): Promise<MirrorConnection | null> {
  const stored = await getMeta<StoredConnection>(META_CONNECTION)
  if (stored?.kind === 'fs-access' && stored.handle) return stored
  if (stored?.kind === 's3' && stored.sealed) {
    try {
      return {
        kind: 's3',
        config: JSON.parse(await codec.decrypt(stored.sealed, connectionAad())),
        // Absent on a bucket connected before this field existed. The caller
        // falls back to the generic preset rather than guessing a vendor.
        providerId: stored.providerId,
      }
    } catch {
      // Sealed under a key this profile cannot re-derive, or truncated. Either
      // way the credentials are gone, and reporting "no connection" leaves the
      // user able to enter them again — which is the only recovery there is.
      console.warn('[zs/mirror] stored bucket connection could not be opened')
      return null
    }
  }
  // Read-tolerance for a connection saved before the descriptor existed, which
  // held the raw handle under its own key. Cheaper than an `onupgradeneeded`
  // that rewrites the store, and the alternative is silently disconnecting a
  // folder the user already chose. Safe to drop once no profile predates it.
  const legacy = await getMeta<FileSystemDirectoryHandle>(META_HANDLE)
  return legacy ? { kind: 'fs-access', handle: legacy } : null
}

/** The connected target's display name: a folder's leaf name, or `bucket/prefix`. */
export async function getTargetName(): Promise<string | null> {
  return (await getMeta<string>(META_ROOT_NAME)) ?? null
}

export async function setDetectedProvider(provider: string): Promise<void> {
  await setMeta(META_PROVIDER, provider)
}

export async function getDetectedProvider(): Promise<string | null> {
  return (await getMeta<string>(META_PROVIDER)) ?? null
}

export async function getSeq(): Promise<number> {
  return (await getMeta<number>(META_SEQ)) ?? 0
}

export async function setSeq(seq: number): Promise<void> {
  await setMeta(META_SEQ, seq)
}

export interface PersistedHlc {
  ms: number
  counter: number
}

export async function getHlc(): Promise<PersistedHlc> {
  return (await getMeta<PersistedHlc>(META_HLC)) ?? { ms: 0, counter: 0 }
}

export async function setHlc(state: PersistedHlc): Promise<void> {
  await setMeta(META_HLC, state)
}

export async function getLastFullScanAt(): Promise<number> {
  return (await getMeta<number>(META_LAST_SCAN)) ?? 0
}

export async function setLastFullScanAt(at: number): Promise<void> {
  await setMeta(META_LAST_SCAN, at)
}

// ─── Push ledger ────────────────────────────────────────────────────

export interface PushState {
  recordId: string
  kind: 'conv' | 'msg'
  conversationId?: string
  /** Stamps this device last published for the record. */
  stamps: ConversationStamps | MessageStamps
  /**
   * Cheap change detector — see push.ts for why it means "was re-persisted"
   * rather than "logically changed".
   */
  pushedFingerprint: string
  /** Stamps last applied INTO IndexedDB from the folder, so a pull is idempotent. */
  appliedStamps?: ConversationStamps | MessageStamps
  /**
   * Set once this record's files have been removed from the folder after a
   * deletion.
   *
   * Distinct from the settled marker on `pushedFingerprint`, which tracks
   * local IndexedDB state. A deleted conversation keeps its ledger row (that
   * marker is what stops the delete being re-applied every pass), so without
   * a separate flag the retirement sweep re-probes its file on every pull,
   * forever, for every chat ever deleted.
   */
  filesRetired?: boolean
}

export async function getPushState(recordId: string): Promise<PushState | undefined> {
  return withStore<PushState | undefined>(RECORDS_STORE, 'readonly', (s) => s.get(recordId))
}

export async function putPushState(state: PushState): Promise<void> {
  await withStore(RECORDS_STORE, 'readwrite', (s) => s.put(state))
}

export async function allPushStates(): Promise<PushState[]> {
  return withStore<PushState[]>(RECORDS_STORE, 'readonly', (s) => s.getAll())
}

export async function allPushedRecordIds(): Promise<Set<string>> {
  const keys = await withStore<IDBValidKey[]>(RECORDS_STORE, 'readonly', (s) => s.getAllKeys())
  return new Set(keys.map(String))
}

export async function deletePushState(recordId: string): Promise<void> {
  await withStore(RECORDS_STORE, 'readwrite', (s) => s.delete(recordId))
}

// ─── Folder index (scan cache) ──────────────────────────────────────

export interface FolderIndexEntry {
  /** Slash-joined path relative to the picked directory. */
  path: string
  deviceId: string
  kind: 'conv' | 'msg' | 'tomb' | 'head'
  recordId: string
  /**
   * The backend's opaque change token for this file — a size/mtime pair on a
   * filesystem, an entity tag over HTTP. Compared for equality and never
   * parsed. Head entries carry `''`, since they are keyed by `seq` instead.
   */
  revision: string
  /**
   * - `ok`         — parsed; `stamps` is populated.
   * - `unreadable` — failed to authenticate or validate. Cached against the
   *                  `revision` so it is not retried until the bytes change,
   *                  which is also how a half-replicated file heals itself.
   *                  Never garbage-collected.
   * - `unknown`    — a format version this build does not understand. Left
   *                  strictly alone so an older client cannot destroy what a
   *                  newer one wrote.
   */
  state: 'ok' | 'unreadable' | 'unknown'
  stamps?: Record<string, Stamp>
  /**
   * Which conversation a message file belongs to. Known only for entries we
   * could open, and needed so a conversation's tombstone can confirm its
   * messages are gone from the folder before retiring itself.
   */
  conversationId?: string
  /** Present on tombstone entries. */
  tombstone?: { kind: 'conv' | 'msg'; id: string; conversationId?: string; at: string }
  /** Present on head entries. */
  seq?: number
  /** True when the filename carries a sync client's conflict-copy marker. */
  conflict?: boolean
}

export async function getFolderIndex(): Promise<FolderIndexEntry[]> {
  return withStore<FolderIndexEntry[]>(INDEX_STORE, 'readonly', (s) => s.getAll())
}

export async function putFolderIndexEntry(entry: FolderIndexEntry): Promise<void> {
  await withStore(INDEX_STORE, 'readwrite', (s) => s.put(entry))
}

export async function deleteFolderIndexEntry(path: string): Promise<void> {
  await withStore(INDEX_STORE, 'readwrite', (s) => s.delete(path))
}

// ─── Tombstone outbox ───────────────────────────────────────────────

export interface OutboxTombstone {
  seq?: number
  kind: 'conv' | 'msg'
  id: string
  conversationId?: string
  at: string
  stamp: Stamp
  flushed: boolean
  attempts: number
  lastError?: string
}

/**
 * Record a deletion the user asked for, BEFORE it is applied to IndexedDB.
 *
 * The ordering is the point. A reconciler that inferred deletion from absence
 * would turn a cleared browser store into a history wipe on every other
 * device, so it is forbidden — which leaves this journal as the only source
 * of tombstones, and therefore load-bearing. Journalling first means a crash
 * between here and the IDB delete leaves a tombstone for a record that still
 * exists locally, and the next pass simply deletes it locally too. The
 * reverse order could lose the deletion outright.
 */
export async function enqueueTombstone(entry: Omit<OutboxTombstone, 'seq'>): Promise<void> {
  await withStore(OUTBOX_STORE, 'readwrite', (s) => s.add(entry))
}

export async function pendingTombstones(): Promise<OutboxTombstone[]> {
  return (await allTombstones()).filter((t) => !t.flushed)
}

/**
 * Every deletion this device has ever journalled, flushed or not.
 *
 * The pull pass needs these because it deliberately does not scan our own
 * subtree — so without them the device that performed a delete would never
 * observe its own tombstone, and would leave the deleted chat's files sitting
 * in the folder forever.
 */
export async function allTombstones(): Promise<OutboxTombstone[]> {
  return withStore<OutboxTombstone[]>(OUTBOX_STORE, 'readonly', (s) => s.getAll())
}

export async function markTombstoneFlushed(seq: number): Promise<void> {
  const existing = await withStore<OutboxTombstone | undefined>(OUTBOX_STORE, 'readonly', (s) =>
    s.get(seq),
  )
  if (!existing) return
  await withStore(OUTBOX_STORE, 'readwrite', (s) => s.put({ ...existing, flushed: true }))
}

/**
 * Forget a tombstone entirely, once its file has been retired from the folder.
 *
 * Only ever called when nothing anywhere can still resurrect the record — see
 * the retirability argument in pull.ts. Dropping the row is what stops
 * `flushTombstones` from re-publishing the file we just collected.
 */
export async function deleteTombstone(seq: number): Promise<void> {
  await withStore(OUTBOX_STORE, 'readwrite', (s) => s.delete(seq))
}

export async function recordTombstoneFailure(seq: number, message: string): Promise<void> {
  const existing = await withStore<OutboxTombstone | undefined>(OUTBOX_STORE, 'readonly', (s) =>
    s.get(seq),
  )
  if (!existing) return
  await withStore(OUTBOX_STORE, 'readwrite', (s) =>
    s.put({ ...existing, attempts: existing.attempts + 1, lastError: message }),
  )
}

// ─── Teardown ───────────────────────────────────────────────────────

/**
 * Drop a profile's bookkeeping entirely — used when disconnecting and when a
 * profile is retired (`migration/discard-source.ts`).
 *
 * Never touches the folder's files. Disconnecting is "stop syncing here", not
 * "delete my chats"; and on a profile retirement the folder may still be the
 * only copy of that history.
 */
export function deleteMirrorDb(credentialId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`${DB_NAME_PREFIX}-${credentialId}`)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
    // Another tab holding the database open blocks deletion. Resolve anyway:
    // the delete completes once that tab releases it, and blocking the
    // disconnect on another tab's lifecycle would strand the UI.
    req.onblocked = () => resolve()
  })
}

/**
 * Forget everything that describes ONE folder: what we published into it, and
 * what we last saw in it.
 *
 * The push ledger is the record of "already in the folder", so carrying it to
 * a different folder makes push skip every record as already-published — and
 * the new folder receives a manifest and nothing else. Kept across a
 * reconnect to the SAME folder, where it is exactly what avoids re-uploading
 * the whole archive.
 *
 * The device id and the clock survive: those really do describe this device.
 *
 * **Every tombstone is dropped, and that is the whole point of this function
 * existing at all.** A journalled deletion describes a tree, not this device,
 * and carrying one into a new tree destroys data. A tombstone beats everything
 * unconditionally and permanently (`resolveConversation` answers `deleted`
 * before it looks at a single candidate), so a row carried into a new tree
 * suppresses that record there forever. Worse, `runPass` pushes before it
 * pulls: the push writes the archive into the new target and the pull's
 * retirement sweep then walks the ledger it has just populated and deletes
 * those very files back out of the target. Copy everything in, wipe it, one
 * pass, no error. That is a real incident, not a hypothetical.
 *
 * A flushed tombstone is unaffected by this in the tree it belongs to: it is a
 * FILE there, and that file is what carries the deletion to that tree's other
 * devices. The local row's only remaining job is letting this device observe
 * its own deletion in a subtree the pull pass skips, and that job ends the
 * moment we point somewhere else.
 *
 * An UNflushed one is the deliberate trade. Its deletion has reached no tree,
 * so dropping it means a chat deleted while disconnected comes back if the
 * newly adopted tree still holds it — a resurrection, which merge.ts otherwise
 * forbids. Accepted, and the asymmetry is why: carrying a
 * tombstone destroys data irreversibly, while dropping one leaves a chat the
 * user can simply delete again. Switching targets is unconditionally safe now,
 * which is the property worth having.
 */
export async function resetFolderState(): Promise<void> {
  await withStore(RECORDS_STORE, 'readwrite', (s) => s.clear())
  await withStore(INDEX_STORE, 'readwrite', (s) => s.clear())
  await withStore(OUTBOX_STORE, 'readwrite', (s) => s.clear())
  await setMeta(META_SEQ, 0)
}

export async function getConnectedFolderId(): Promise<string | null> {
  return (await getMeta<string>(META_FOLDER_ID)) ?? null
}

export async function setConnectedFolderId(id: string): Promise<void> {
  await setMeta(META_FOLDER_ID, id)
}

export async function clearConnection(): Promise<void> {
  await setMeta(META_CONNECTION, undefined)
  // Cleared too, or `loadConnection`'s legacy fallback would resurrect a folder
  // the user just disconnected.
  await setMeta(META_HANDLE, undefined)
  await setMeta(META_ROOT_NAME, undefined)
  await setMeta(META_PROVIDER, undefined)
}
