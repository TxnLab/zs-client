// In-memory index cache for document RAG.
//
// The index is REBUILDABLE DERIVED DATA keyed off the extracted text + chunk
// params, so a multi-turn conversation doesn't re-chunk and (more importantly)
// re-embed the same large document on every turn. The encrypted persistence
// behind it is `index-store.ts`.
// The cache shape — `{ chunks, bm25,
// chunkVecs }` keyed by doc + content hash + params — is deliberately the same
// rebuildable unit that an encrypted IDB store would persist, so B can swap the
// backing Map without touching the retrieval core.

import { BM25 } from './bm25.ts'
import { CHUNKER_VERSION, chunkText, type Chunk } from './chunk.ts'
import { DEFAULT_CHUNK_PARAMS, type ChunkParams } from './config.ts'
import { loadPersistedIndex, UNRESOLVED_DTYPE } from './index-store.ts'

export interface IndexEntry {
  chunks: Chunk[]
  bm25: BM25
  /** L2-normalised per-chunk embeddings, set lazily once the embedder runs;
   *  `null` until embedded (or if embedding was never attempted / failed). */
  chunkVecs: Float32Array[] | null
}

// Small LRU — a session rarely has many distinct large documents in flight, and
// each entry can hold a book's worth of vectors, so we cap memory rather than
// grow unbounded. Insertion order in a Map is the LRU order; get() refreshes.
const MAX_ENTRIES = 16
const cache = new Map<string, IndexEntry>()

/** Cheap non-crypto FNV-1a hash. Only used to distinguish document *versions*
 *  for cache keying — a collision merely reuses a stale (still-rebuildable)
 *  index for one turn, never a correctness hazard. */
function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

// Keyed on dtype like the persisted L2 key: `chunkVecs` is memoised on the
// entry, so without it vectors embedded at q8 would be ranked against an fp32
// query after the embedder upgrades mid-session (a mixed-precision read).
function keyFor(docId: string, text: string, params: ChunkParams, dtype: string): string {
  return `${docId}:${hashText(text)}:c${CHUNKER_VERSION}:${params.chunkTokens}:${params.overlapTokens}:${params.charsPerToken}:${dtype}`
}

/** Get (or build) the chunk + BM25 index for a document. The returned entry is
 *  the cached object — mutate `chunkVecs` on it to memoise embeddings, and the
 *  memoisation persists for the next turn. Chunking + BM25 are cheap (sub-ms
 *  for a book); the embeddings are the expensive part worth caching. */
export function getIndex(
  docId: string,
  text: string,
  params: ChunkParams = DEFAULT_CHUNK_PARAMS,
  dtype: string = UNRESOLVED_DTYPE,
): IndexEntry {
  const key = keyFor(docId, text, params, dtype)
  const existing = cache.get(key)
  if (existing) {
    // Refresh LRU position.
    cache.delete(key)
    cache.set(key, existing)
    return existing
  }
  const chunks = chunkText(text, params)
  const entry: IndexEntry = {
    chunks,
    bm25: new BM25(chunks.map((c) => c.text)),
    chunkVecs: null,
  }
  setEntry(key, entry)
  return entry
}

/** Insert into L1 and evict the oldest while over cap. Insertion order is the
 *  LRU order. Shared by the build path and the L2-hydrate path so eviction
 *  isn't duplicated. */
function setEntry(key: string, entry: IndexEntry): void {
  cache.set(key, entry)
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/** L1-then-L2 lookup for a document's index. Checks the in-memory cache first
 *  (the within-conversation fast path), then the encrypted persisted store
 *  (the cross-conversation path — same content under a fresh `docId`), and
 *  finally builds fresh. On an L2 hit the cheap BM25 is rebuilt from the
 *  persisted chunks rather than serialised. Used by `retrieveForTurn`;
 *  `getIndex` remains the synchronous L1-only entry point. */
export async function hydrateIndex(
  docId: string,
  text: string,
  params: ChunkParams = DEFAULT_CHUNK_PARAMS,
  dtype: string = UNRESOLVED_DTYPE,
): Promise<IndexEntry> {
  const key = keyFor(docId, text, params, dtype)
  const existing = cache.get(key)
  if (existing) {
    // Refresh LRU position.
    cache.delete(key)
    cache.set(key, existing)
    return existing
  }
  // L2: encrypted persisted index (rebuildable derived data). Returns null on
  // any miss / unavailable-codec / decrypt failure → fall through to build.
  // The persisted vectors only matter when an embedder is present this turn, so
  // a BM25-only turn keys on `UNRESOLVED_DTYPE` and simply misses any
  // vector-bearing entry — the correct outcome (no mixed-precision read).
  const persisted = await loadPersistedIndex(text, params, dtype)
  if (persisted) {
    const entry: IndexEntry = {
      chunks: persisted.chunks,
      bm25: new BM25(persisted.chunks.map((c) => c.text)),
      chunkVecs: persisted.chunkVecs,
    }
    setEntry(key, entry)
    return entry
  }
  // L2 miss → build fresh in memory.
  return getIndex(docId, text, params, dtype)
}

/** Test-only: drop all cached indices so cases don't bleed across files. */
export function __clearIndexCache(): void {
  cache.clear()
}
