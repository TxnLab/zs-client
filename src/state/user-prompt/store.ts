// Encrypted at-rest storage for the profile-global user system prompt.
// This is the
// "global" half of the hybrid user prompt; the per-conversation override rides
// inside the conversation priv blob (see `Conversation.systemPrompt`).
//
// The prompt is CONTENT written in the user's own voice ("I'm a physician in
// Boston"), so it must not sit unencrypted on disk — hence a per-profile
// encrypted IDB record under the existing `dek.content` codec, NOT the plaintext
// keyed-localStorage settings partition (that partition holds preference
// metadata like the platform-layer toggle, not content).
//
// Shape mirrors `src/rag/index-store.ts`: a standalone per-profile database
// (`hayai-userprompt-<credentialId>`) with a single out-of-line key, module-level
// codec + credentialId installed by AppStoreProvider on the same seam as
// dek.content, and skip-on-fail reads (a cross-profile record simply fails to
// decrypt under the wrong DEK). A decrypt-once in-memory cache keyed to the
// active profile serves the synchronous send path (listeners.ts / compaction.ts).

import type { EncryptionCodec } from '../../persistence/codec.ts'

const DB_NAME_PREFIX = 'hayai-userprompt'
const STORE = 'prompt'
// Single fixed record key — there is exactly one global prompt per profile.
const RECORD_KEY = 'global'

// Module-level codec + credential, installed by AppStoreProvider when the
// session is ready and cleared on logout / session-not-ready. Mirrors the
// dek.content / dek.search_index seams.
let codec: EncryptionCodec | null = null
let credentialId: string | null = null

// Decrypt-once in-memory cache for the synchronous send path. Populated by
// `loadGlobalUserPrompt()` (warmed at install time) and kept in sync by
// `saveGlobalUserPrompt()`. Guarded by the credentialId it was read under so a
// stale value from a prior profile can never leak into the current send path.
let cachedPrompt = ''
let cachedForCredentialId: string | null = null

export function installUserPromptCodec(c: EncryptionCodec, cid: string): void {
  codec = c
  credentialId = cid
  // Invalidate any cache carried over from a previous profile until the warm
  // read for `cid` completes.
  if (cachedForCredentialId !== cid) {
    cachedPrompt = ''
    cachedForCredentialId = null
  }
}

export function dropUserPromptCodec(): void {
  codec = null
  credentialId = null
  cachedPrompt = ''
  cachedForCredentialId = null
}

function aad(): Uint8Array {
  return new TextEncoder().encode('user_prompt:global')
}

function openUserPromptDb(cid: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${DB_NAME_PREFIX}-${cid}`, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      // Out-of-line key: the record key is passed explicitly to put/get; the
      // stored value is the opaque ciphertext (raw AGE bytes; base64 text on
      // records written before the codec stopped encoding).
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function withStore<T>(
  cid: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openUserPromptDb(cid)
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const store = tx.objectStore(STORE)
      const req = fn(store)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

/** Read the profile-global prompt from the encrypted store, warm the in-memory
 *  cache, and return it. Returns `''` on any miss / unavailable-codec / decrypt
 *  failure (skip-on-fail — a cross-profile record fails closed). */
export async function loadGlobalUserPrompt(): Promise<string> {
  const cid = credentialId
  if (!codec || !cid) return ''
  try {
    const ciphertext = await withStore<string | Uint8Array | undefined>(cid, 'readonly', (store) =>
      store.get(RECORD_KEY),
    )
    const plaintext = ciphertext ? await codec.decrypt(ciphertext, aad()) : ''
    // Only cache if we're still on the profile we read under (an intervening
    // profile switch would have re-installed the codec with a new credentialId).
    if (credentialId === cid) {
      cachedPrompt = plaintext
      cachedForCredentialId = cid
    }
    return plaintext
  } catch {
    if (credentialId === cid) {
      cachedPrompt = ''
      cachedForCredentialId = cid
    }
    return ''
  }
}

/** Persist the profile-global prompt (encrypted) and update the in-memory
 *  cache. Throws on codec-unavailable or an IDB/crypto failure so the caller
 *  (the Settings editor) can surface a save error. */
export async function saveGlobalUserPrompt(text: string): Promise<void> {
  const cid = credentialId
  if (!codec || !cid) throw new Error('user-prompt/store: no active profile')
  const ciphertext = await codec.encrypt(text, aad())
  await withStore(cid, 'readwrite', (store) => store.put(ciphertext, RECORD_KEY))
  if (credentialId === cid) {
    cachedPrompt = text
    cachedForCredentialId = cid
  }
}

/** Synchronous accessor for the send path. Returns the decrypt-once cache when
 *  it belongs to the active profile, else `''` (the async warm read populates
 *  it at install time; a not-yet-warmed cache simply omits the section for one
 *  turn rather than blocking the send). */
export function getGlobalUserPromptSync(): string {
  if (!credentialId || cachedForCredentialId !== credentialId) return ''
  return cachedPrompt
}
