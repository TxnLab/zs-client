// Encrypted, cross-conversation persistence for the document RAG index.
// This is the L2
// backing store behind the in-memory L1 LRU in `index-cache.ts`.
//
// The index is REBUILDABLE DERIVED DATA, so this layer carries no
// recovery/migration machinery: a content, chunk-param or chunker-version
// change misses → the index is rebuilt, and on /recover or /migrate it is
// simply dropped and rebuilt from the recovered extracted text (never
// carried). Persistence is best-effort and never on the correctness path —
// every read/write failure degrades silently to building the index in
// memory.
//
// KEYING. L1 keys by the full `keyFor` (which embeds the per-upload `docId`
// UUID, so it can't be hit across conversations). L2 keys by the
// CONTENT-ADDRESSED projection of that key — `keyFor` minus `docId` — so the
// same document attached in a fresh conversation hits the persisted index. The
// content hash is SHA-256 (not L1's 32-bit FNV-1a): once `docId` no longer
// namespaces entries, a weak hash could collide two different documents into
// each other's chunks.
//
// AT REST. Encrypted under the `dek.search_index` DEK (a sibling of
// dek.content). The AAD stanza binds the content key, which is also
// the IDB primary key — deterministic and reproducible (key-exchange-free).
// `dek.search_index` already differs per profile, so a cross-profile record
// simply fails to decrypt.

import { base64 } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import type { EncryptionCodec } from '../persistence/codec.ts'
import { CHUNKER_VERSION, type Chunk } from './chunk.ts'
import { DEFAULT_CHUNK_PARAMS, type ChunkParams } from './config.ts'

const DB_NAME_PREFIX = 'hayai-rag'
const STORE = 'index'

/** Key-segment stand-in for "the embedding dtype is not known this turn" —
 *  used when no embedder is wired (BM25-only) or warm failed. It is never a
 *  real ORT dtype (`q8`, `fp32`, …), so it can only ever *miss* a vector-bearing
 *  entry; persistIndex is reached only after a successful embed, where the
 *  resolved dtype is always concrete, so this value is never written. */
export const UNRESOLVED_DTYPE = 'unknown'

// Module-level codec + credential, installed by AppStoreProvider when the
// session is ready and cleared on logout / session-not-ready. Mirrors the
// dek.content seam (`setActiveCredentialId` + `diagnosticsStore.installCodec`).
let codec: EncryptionCodec | null = null
let credentialId: string | null = null

export function installSearchIndexCodec(c: EncryptionCodec, cid: string): void {
  codec = c
  credentialId = cid
}

export function dropSearchIndexCodec(): void {
  codec = null
  credentialId = null
}

function sha256hex(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)))
}

/** Content-addressed projection of the L1 cache key (drops `docId`). This is
 *  both the IDB primary key and the bound AAD for the persisted record.
 *
 *  `dtype` is the **resolved** embedding dtype the chunk vectors were produced
 *  under (`q8`, `fp32`, …). It is part of the key — and so part of the AAD —
 *  because the persisted vectors' precision is device-dependent: a device whose
 *  WebGPU availability flips between sessions would otherwise query a
 *  q8-persisted index with an fp32 query embed (or vice-versa), mixing
 *  precisions inside one retrieval. Including dtype makes any dtype change a
 *  clean cache miss → rebuild (the rebuildable-derived-data guard). We key on
 *  dtype only, not device: dtype is the material determinant of the vectors,
 *  and same-dtype WASM-vs-WebGPU float drift is within cosine-ranking noise. */
export function contentKeyFor(
  text: string,
  params: ChunkParams = DEFAULT_CHUNK_PARAMS,
  dtype: string,
): string {
  return `${sha256hex(text)}:c${CHUNKER_VERSION}:${params.chunkTokens}:${params.overlapTokens}:${params.charsPerToken}:${dtype}`
}

function aadFor(contentKey: string): Uint8Array {
  return new TextEncoder().encode(contentKey)
}

interface PersistedIndex {
  v: 1
  chunks: Chunk[]
  /** Embedding dimensionality, so `vecs` can be sliced back into per-chunk rows. */
  dim: number
  /** base64 of the concatenated per-chunk Float32 vectors (native byte order;
   *  IDB is device-local so reader == writer and endianness never crosses). */
  vecs: string
}

function serialize(chunks: Chunk[], vecs: Float32Array[]): string {
  const dim = vecs.length > 0 ? vecs[0].length : 0
  const flat = new Float32Array(vecs.length * dim)
  vecs.forEach((v, i) => flat.set(v, i * dim))
  const bytes = new Uint8Array(flat.buffer, flat.byteOffset, flat.byteLength)
  const payload: PersistedIndex = {
    v: 1,
    chunks,
    dim,
    vecs: base64.encode(bytes),
  }
  return JSON.stringify(payload)
}

function deserialize(json: string): { chunks: Chunk[]; chunkVecs: Float32Array[] } | null {
  const parsed = JSON.parse(json) as PersistedIndex
  if (parsed.v !== 1 || !Array.isArray(parsed.chunks)) return null
  // Copy into a fresh, 4-byte-aligned buffer so the Float32Array view can't
  // throw on a non-zero byteOffset.
  const bytes = base64.decode(parsed.vecs).slice()
  const flat = new Float32Array(bytes.buffer)
  const { dim } = parsed
  const chunkVecs: Float32Array[] = []
  if (dim > 0) {
    for (let i = 0; i < parsed.chunks.length; i++) {
      // slice() copies, so each row owns its buffer (matches what embed()
      // returns and what retrieve.ts indexes per chunk).
      chunkVecs.push(flat.slice(i * dim, i * dim + dim))
    }
  }
  // Alignment guard: a row per chunk, or treat the record as a miss.
  if (chunkVecs.length !== parsed.chunks.length) return null
  return { chunks: parsed.chunks, chunkVecs }
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | Promise<T>,
): Promise<T> {
  const cid = credentialId
  if (!cid) throw new Error('rag/index-store: no active credentialId')
  const db = await openRagDb(cid)
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const store = tx.objectStore(STORE)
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

function openRagDb(cid: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${DB_NAME_PREFIX}-${cid}`, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      // Out-of-line keys: the content key is passed explicitly to put/get; the
      // stored value is the opaque ciphertext (raw AGE bytes; base64 text on
      // records written before the codec stopped encoding).
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Hydrate the persisted `{ chunks, chunkVecs }` for a document, or `null` on
 *  any miss / unavailable-codec / decrypt failure (skip-on-fail). BM25 is NOT
 *  persisted — the caller rebuilds it (sub-ms). */
export async function loadPersistedIndex(
  text: string,
  params: ChunkParams = DEFAULT_CHUNK_PARAMS,
  dtype: string,
): Promise<{ chunks: Chunk[]; chunkVecs: Float32Array[] } | null> {
  if (!codec) return null
  try {
    const contentKey = contentKeyFor(text, params, dtype)
    const ciphertext = await withStore<string | Uint8Array | undefined>(
      'readonly',
      (store) =>
        new Promise<string | Uint8Array | undefined>((resolve, reject) => {
          const req = store.get(contentKey)
          req.onsuccess = () => resolve(req.result as string | Uint8Array | undefined)
          req.onerror = () => reject(req.error)
        }),
    )
    if (!ciphertext) return null
    const json = await codec.decrypt(ciphertext, aadFor(contentKey))
    return deserialize(json)
  } catch {
    return null
  }
}

/** Write `{ chunks, chunkVecs }` back to the encrypted L2 store. Best-effort:
 *  no-op when the codec is unavailable or `chunkVecs` is unset, and all errors
 *  are swallowed — a persistence failure must never surface to retrieval. */
export async function persistIndex(
  text: string,
  params: ChunkParams,
  entry: { chunks: Chunk[]; chunkVecs: Float32Array[] | null },
  dtype: string,
): Promise<void> {
  if (!codec || !entry.chunkVecs) return
  try {
    const contentKey = contentKeyFor(text, params, dtype)
    const payload = serialize(entry.chunks, entry.chunkVecs)
    const ciphertext = await codec.encrypt(payload, aadFor(contentKey))
    await withStore('readwrite', (store) => store.put(ciphertext, contentKey))
  } catch {
    // best-effort
  }
}
