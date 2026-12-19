/**
 * IndexedDB persistence of the encrypted session material.
 *
 * Single DB `prf-session-key`, single object store `sessions`. Pre-multi-
 * account this was a single row keyed by the fixed string 'default'. The
 * store is now a collection keyed by credentialId (hex, as returned by
 * the WebAuthn ceremony) so each registered profile has its own warm
 * record. The encrypted root-key blob, nonce, AAD, pkSession, and the
 * pub-side (operatorId, modelId, autoMode) pair live per record.
 */

import { writePubSideSelection } from './pub-side-persist'

const DB_NAME = 'prf-session-key'
const DB_VERSION = 1
const STORE_NAME = 'sessions'

export interface SessionRecord {
  /** credentialId (hex) — the WebAuthn `rawId` of the passkey that owns this record. */
  key: string
  ciphertext: Uint8Array
  nonce: Uint8Array
  aad: Uint8Array
  pkSession: Uint8Array
  createdAt: number
  lastActivityAt: number
  // Pub-side next-turn-default pair for the composer dropdown.
  // operatorId + modelId are committed as a pair atomically
  // by the picker; either-null is the cold-start state that triggers the
  // dropdown auto-open. Read-tolerance: legacy records (pre-Prompt 2 or
  // pre-Prompt 3) hydrate the missing field(s) as `null`.
  // Additive structured-clone fields — no DB_VERSION bump.
  selectedOperatorId?: bigint | null
  selectedModelId?: string | null
  // Auto-mode posture. When true, the
  // submit-time listener routes each turn via the CompositeRouter and
  // resolves the dispatch target from the catalog; the persisted
  // (operatorId, modelId) pair is preserved as the manual-override
  // fallback. Legacy records hydrate as `false`. Additive — no
  // DB_VERSION bump.
  autoMode?: boolean
  // Per-selection attested-node pin: the user picked this model's BADGED
  // picker row, so this selection's dispatch, failover and recovery stay on
  // nodes this browser has attested. ORed with the global
  // `hayai:requireTee` preference by `effectiveRequireTee` — the preference is
  // the "always" form of the same constraint, this is the per-model one.
  // Legacy records hydrate as `false`; a security constraint never arrives
  // from a default the user did not choose. Additive — no DB_VERSION bump.
  selectedRequireTee?: boolean
}

// AUTHORITATIVE INVARIANT (logout/clear race):
// A warm-session writer (putSession, updateSelectedModel,
// updateLastActivity) must never resurrect a session record that has been
// cleared or deleted. "Is there a live session to persist?" is the
// authoritative gate — writers key off this latch, not off the mere
// presence of in-memory model/activity state.
//
// Why the latch exists: session.clear() (and the inactivity watchdog
// under the 'logout' posture) drops React-side warmRecord BEFORE the
// async deleteSession() lands, to avoid a lock-panel flash mid-logout.
// That ordering opened a race where the cold-start auto-pick (and any
// other warm-session writer) could re-create sk_session / pkSession in
// IndexedDB after deleteSession() ran — leaving the prior account's
// encrypted key material on disk indefinitely. The latch closes that
// race: callers disarm synchronously at the top of the clear/logout
// flow, and writers refuse to write while disarmed. Re-arming is
// explicit (coldStart after putSession-time, warmStart after the
// worker has the key) so the latch tracks a real live-session signal.
//
// Multi-account note: registering a second profile requires explicit
// logout first,
// so the user is only ever in one active profile. The global latch
// therefore remains a correct "is there a live session to persist"
// gate; the per-credential keying does not weaken it. A stale writer
// holding a credentialId whose session was cleared must still bail.
let sessionLive = true

export function armSessionWriters(): void {
  sessionLive = true
}

export function disarmSessionWriters(): void {
  sessionLive = false
}

export function isSessionLive(): boolean {
  return sessionLive
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode)
      const store = tx.objectStore(STORE_NAME)
      const req = fn(store)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

function normalize(rec: SessionRecord): SessionRecord {
  // Read-tolerance: legacy records pre-date these fields; normalise to null/false.
  if (rec.selectedOperatorId === undefined) rec.selectedOperatorId = null
  if (rec.selectedModelId === undefined) rec.selectedModelId = null
  if (rec.autoMode === undefined) rec.autoMode = false
  if (rec.selectedRequireTee === undefined) rec.selectedRequireTee = false
  return rec
}

export async function putSession(
  credentialId: string,
  record: Omit<SessionRecord, 'key'>,
): Promise<void> {
  if (!sessionLive) return
  await withStore('readwrite', (store) => store.put({ key: credentialId, ...record }))
}

export async function getSession(credentialId: string): Promise<SessionRecord | null> {
  const value = await withStore('readonly', (store) => store.get(credentialId))
  const rec = (value as SessionRecord | undefined) ?? null
  return rec ? normalize(rec) : null
}

export async function deleteSession(credentialId: string): Promise<void> {
  // Synchronously disarm writers BEFORE the awaited IDB delete. Any
  // warm-session writer that observes the latch in the interval between
  // here and the delete landing will bail rather than racing past it.
  // (Registering a new profile requires explicit logout first, so we
  //  are never deleting one profile's record while another is live —
  //  the global latch correctly tracks the single active profile.)
  sessionLive = false
  await withStore('readwrite', (store) => store.delete(credentialId))
}

export async function getAllSessionRecords(): Promise<SessionRecord[]> {
  const value = await withStore('readonly', (store) => store.getAll())
  const list = (value as SessionRecord[] | undefined) ?? []
  return list.map(normalize)
}

export async function updateLastActivity(credentialId: string, timestamp: number): Promise<void> {
  if (!sessionLive) return
  const existing = await getSession(credentialId)
  if (!existing) return
  if (!sessionLive) return
  const { key: _k, ...rest } = existing
  await putSession(credentialId, { ...rest, lastActivityAt: timestamp })
}

/**
 * Write through the user's `(operatorId, modelId)` selection to the
 * warm-session record's pub side as one atomic put — committing both
 * fields together is required (a model-row click commits the pair). No-op when
 * no warm record is on disk. Caller is responsible
 * for refreshing any cached React-side warmRecord state.
 */
export async function updateSelectedModel(
  credentialId: string,
  args: {
    operatorId: bigint | null
    modelId: string | null
    /** Auto-mode posture.
     *  - `true` — opt into auto-mode (the picker's Auto row).
     *  - `false` — explicitly opt out (picking a specific model row).
     *  - `undefined` — preserve the current value. Internal-sync
     *    callers (per-conversation continuity, cold-start auto-pick,
     *    stale-pair drop) only own the (operatorId, modelId) pair, not
     *    the auto-mode posture; leaving the flag intact prevents those
     *    callers from silently disabling auto-mode when they update the
     *    persisted pair. */
    autoMode?: boolean
    /** Attested-node pin for THIS selection (the picker's badged row).
     *  `undefined` preserves the current value, on the same reasoning as
     *  `autoMode` above: the internal-sync callers own the pair, not the
     *  posture, so letting them write a default would silently un-pin a
     *  selection the user deliberately constrained. */
    requireTee?: boolean
  },
): Promise<void> {
  if (!sessionLive) return
  const existing = await getSession(credentialId)
  if (!existing) return
  // Re-check after the async read: a clear() can disarm between the
  // read and the write. Without this guard the writer would still call
  // putSession with the stale-but-present record and resurrect it.
  if (!sessionLive) return
  const { key: _k, ...rest } = existing
  const autoMode = args.autoMode === undefined ? (existing.autoMode ?? false) : args.autoMode
  // A PIN IS A PROPERTY OF A SELECTION, so clearing the pair clears it —
  // overriding the preserve-on-undefined rule above, which the clearing callers
  // rely on for `autoMode`. The stale-recovery drop writes both ids null without
  // naming a posture; leaving the pin live there parks it on a null pair, and
  // the cold-start auto-pick then commits a fresh UNPINNED row into it, which
  // the require-tee staleness arm immediately flags stale again — a loop with no
  // user action that can end it.
  const requireTee =
    args.modelId === null ? false : (args.requireTee ?? existing.selectedRequireTee ?? false)
  await putSession(credentialId, {
    ...rest,
    selectedOperatorId: args.operatorId,
    selectedModelId: args.modelId,
    autoMode,
    selectedRequireTee: requireTee,
  })
  // Mirror to credentialId-keyed localStorage so the selection survives
  // this profile's own logout (IDB record is wiped on logout; localStorage
  // entry is not). The next warmStart cold-fallback / coldStart for this
  // credential restores from here before falling back to defaults.
  writePubSideSelection(credentialId, {
    operatorId: args.operatorId,
    modelId: args.modelId,
    autoMode,
    requireTee,
  })
}
