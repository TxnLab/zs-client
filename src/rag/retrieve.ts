// Retrieval orchestration for document RAG rung 2.
//
// Pipeline per user turn:
//   chunk each doc → BM25 index + (cached) chunk embeddings → embed the query →
//   BM25-rank (lexical hits only) + cosine-rank → RRF-fuse → over-retrieve 3×K →
//   drop overlapping/adjacent chunks → take top-K under a token budget, in
//   relevance order → assemble the kept passages per parent document.
//
// Ranking happens over the COMBINED chunk space of all the turn's attached
// documents (one BM25, one fused list), so a multi-doc turn ranks cross-doc and
// a single large book contributes multiple distinct passages (the confirmed
// dedupe policy — NOT Lumo's strict best-chunk-per-parent, which would collapse
// a book to one passage).
//
// Graceful degradation: if no embedder is supplied or it throws, the hybrid
// drops to BM25-only — still 100% lexical recall@10 in the eval, and needs no
// model. BM25-only pads its hits with a round-robin over each document's
// opening chunks so a no-overlap query doesn't starve the later documents.

import { BM25 } from './bm25.ts'
import { CHUNKER_VERSION, type Chunk } from './chunk.ts'
import {
  DEFAULT_CHUNK_PARAMS,
  RAG_INJECTION_BUDGET_TOKENS,
  RAG_OVERRETRIEVE_FACTOR,
  RAG_TOP_K,
  type ChunkParams,
} from './config.ts'
import { hydrateIndex } from './index-cache.ts'
import { persistIndex, UNRESOLVED_DTYPE } from './index-store.ts'
import { bm25Rank, embeddingRank, lexicalHits, rrfFuse, type Ranking } from './retrievers.ts'

export interface RagDocument {
  id: string
  name: string
  text: string
}

/** Embeds a batch of texts into one L2-normalised vector each. Supplied by the
 *  caller (the listener wires the shared embedding worker) so this module stays
 *  a pure leaf with no dependency on src/router. */
export type EmbedFn = (texts: string[]) => Promise<Float32Array[]>

/** Resolves the current session's embedding dtype (`q8`, `fp32`, …), warming
 *  the worker first. Injected alongside `embed` so this leaf stays free of any
 *  src/router dependency. The persisted L2 index keys on the result so a dtype
 *  change is a clean cache miss rather than a mixed-precision read. */
export type EmbedDtypeFn = () => Promise<string | null>

export interface RetrieveOptions {
  embed?: EmbedFn | null
  embedDtype?: EmbedDtypeFn | null
  params?: ChunkParams
  topK?: number
  injectionBudgetTokens?: number
  overretrieveFactor?: number
}

export interface RetrievedDoc {
  id: string
  name: string
  /** Assembled passage text to inject in place of the full document, or a
   *  placeholder when nothing from this doc was relevant to the query. */
  passages: string
  chunkCount: number
  /** How many chunks the document has in all. Equal to `chunkCount` means every
   *  chunk made the cut — the passages ARE the whole document, and the caller
   *  must not frame them as a partial view. */
  totalChunks: number
  /** False when every kept chunk is BM25-only filler (no query term matched it,
   *  and no embedder ranked it) — the caller must not call it a selection. */
  matched: boolean
  /** Whether the semantic half actually contributed (false = BM25-only). */
  usedEmbeddings: boolean
}

/** Separates non-contiguous excerpts so the model reads them as distinct
 *  passages from the same document rather than one run-on block. */
const EXCERPT_SEPARATOR = '\n\n[...]\n\n'

/** Stands in for a document none of whose chunks made the cut. Worded so the
 *  model can't mistake it for a truncated or failed upload: the file is there,
 *  this message just didn't match it, and the model hasn't seen the whole thing.
 *  "This message": it rides with the user message it was selected for. */
export const NO_EXCERPT =
  '[This document is attached, but no passage matched this message, so none of its contents are shown here. You have not seen the full document.]'

// Query vectors, memoised because a turn's excerpts are rebuilt on each of the
// next few requests (apply-retrieval.ts) — the rebuild must not re-embed. Keyed
// on dtype and CHUNKER_VERSION alongside the query window, matching the index
// keys, so a precision or chunker change misses rather than mixing vectors.
// Each query is still embedded alone, as the original turn embedded it: a
// batched call could round differently and flip a near-tie in the ranking.
const MAX_QUERY_VECS = 64
const queryVecs = new Map<string, Float32Array>()

async function embedQuery(embed: EmbedFn, query: string, dtype: string): Promise<Float32Array> {
  const key = `c${CHUNKER_VERSION}:${dtype}:${query}`
  const hit = queryVecs.get(key)
  if (hit) {
    queryVecs.delete(key)
    queryVecs.set(key, hit)
    return hit
  }
  const [vec] = await embed([query])
  queryVecs.set(key, vec)
  while (queryVecs.size > MAX_QUERY_VECS) {
    const oldest = queryVecs.keys().next().value
    if (oldest === undefined) break
    queryVecs.delete(oldest)
  }
  return vec
}

/** Test-only: drop memoised query vectors so cases don't bleed. */
export function __clearQueryVecCache(): void {
  queryVecs.clear()
}

interface CombinedChunk {
  docId: string
  localIdx: number
  chunk: Chunk
}

/** BM25-only filler for the chunks that share no term with the query: the
 *  opening chunks of each document in turn (doc0 c0, doc1 c0, doc0 c1, …).
 *  Arbitrary either way, but plain index order would spend the whole budget on
 *  the first document before a later one got anything. */
function roundRobinFill(combined: CombinedChunk[], hits: Ranking[]): Ranking[] {
  const hit = new Set(hits.map((h) => h.idx))
  // `combined` is laid out doc by doc, so for equal localIdx the combined index
  // IS document order.
  return combined
    .map((c, idx) => ({ c, idx }))
    .filter(({ idx }) => !hit.has(idx))
    .sort((a, b) => a.c.localIdx - b.c.localIdx || a.idx - b.idx)
    .map(({ idx }) => ({ idx, score: 0 }))
}

export async function retrieveForTurn(
  docs: RagDocument[],
  query: string,
  opts: RetrieveOptions = {},
): Promise<RetrievedDoc[]> {
  const params = opts.params ?? DEFAULT_CHUNK_PARAMS
  const topK = opts.topK ?? RAG_TOP_K
  const budget = opts.injectionBudgetTokens ?? RAG_INJECTION_BUDGET_TOKENS
  const overretrieve = opts.overretrieveFactor ?? RAG_OVERRETRIEVE_FACTOR

  // Resolve the session's embedding dtype up front (this warms the worker) so
  // the L2 lookup key matches the precision the persisted vectors were built
  // under. Only meaningful when an embedder is wired — a BM25-only turn never
  // reads or writes vectors, so it keys on UNRESOLVED_DTYPE and harmlessly
  // misses any vector-bearing entry. Warming here is free in the embeddings
  // path: the query embed (below) warms the worker anyway.
  const dtype = (opts.embed ? await opts.embedDtype?.() : null) ?? UNRESOLVED_DTYPE

  // L1 (in-memory) → L2 (encrypted persisted index) → build. Hydrating from L2
  // skips the expensive re-embed when the same document was indexed in an
  // earlier conversation.
  const entries = await Promise.all(docs.map((d) => hydrateIndex(d.id, d.text, params, dtype)))

  // Embed each doc's chunks (cached) when an embedder is available. All-or-
  // nothing across docs: a partial semantic ranking would distort RRF, so any
  // failure drops the whole turn to BM25-only.
  let useEmbeddings = false
  if (opts.embed) {
    // Indices whose vectors are computed *this* turn (chunkVecs was null going
    // in). Only these are written back to L2 — an L2-hydrated or already-
    // embedded entry's chunkVecs is non-null, so it isn't re-encrypted every
    // turn, and a failed/partial embed never reaches the store.
    const freshlyEmbedded: number[] = []
    try {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        if (!entry.chunkVecs) {
          entry.chunkVecs = await opts.embed(entry.chunks.map((c) => c.text))
          freshlyEmbedded.push(i)
        }
      }
      useEmbeddings = entries.every(
        (e) => e.chunkVecs !== null && e.chunkVecs.length === e.chunks.length,
      )
    } catch {
      useEmbeddings = false
    }
    // Best-effort, non-blocking write-back (embeddings already live on the
    // in-memory entry). persistIndex swallows its own failures.
    for (const i of freshlyEmbedded) {
      const entry = entries[i]
      if (entry.chunkVecs && entry.chunkVecs.length === entry.chunks.length) {
        void persistIndex(docs[i].text, params, entry, dtype).catch(() => {})
      }
    }
  }

  // Flatten to the combined chunk space, preserving parent linkage.
  const combined: CombinedChunk[] = []
  const combinedVecs: Float32Array[] = []
  docs.forEach((d, di) => {
    const entry = entries[di]
    entry.chunks.forEach((chunk, li) => {
      combined.push({ docId: d.id, localIdx: li, chunk })
      if (useEmbeddings) combinedVecs.push(entry.chunkVecs![li])
    })
  })

  if (combined.length === 0) {
    return docs.map((d) => ({
      id: d.id,
      name: d.name,
      passages: NO_EXCERPT,
      chunkCount: 0,
      totalChunks: 0,
      matched: false,
      usedEmbeddings: false,
    }))
  }

  // BM25 over the combined corpus. Single-doc reuses the cached per-doc index
  // (identical corpus → identical idf); multi-doc needs a fresh combined index.
  const bm25 = docs.length === 1 ? entries[0].bm25 : new BM25(combined.map((c) => c.chunk.text))
  const hits = lexicalHits(bm25Rank(bm25, query))

  let fused: Ranking[] | null = null
  if (useEmbeddings) {
    try {
      const queryVec = await embedQuery(opts.embed!, query, dtype)
      // With no lexical hits the embedder's ranking decides alone.
      fused = rrfFuse([hits, embeddingRank(queryVec, combinedVecs)])
    } catch {
      useEmbeddings = false
    }
  }
  let filler = new Set<CombinedChunk>()
  if (!fused) {
    const fill = roundRobinFill(combined, hits)
    filler = new Set(fill.map((r) => combined[r.idx]))
    fused = [...hits, ...fill]
  }

  // Over-retrieve, then dedupe overlapping/adjacent chunks and apply the token
  // budget, keeping relevance order.
  const overretrieveN = Math.max(topK * overretrieve, topK)
  const candidates = fused.slice(0, overretrieveN)
  const selected: CombinedChunk[] = []
  let tokenSum = 0
  for (const cand of candidates) {
    if (selected.length >= topK) break
    const e = combined[cand.idx]
    // Adjacent chunks of the same doc share overlap text — keep the higher-
    // ranked one, drop the neighbour, so injected passages stay distinct.
    const adjacent = selected.some(
      (s) => s.docId === e.docId && Math.abs(s.localIdx - e.localIdx) <= 1,
    )
    if (adjacent) continue
    // Always keep the single most-relevant chunk even if it alone exceeds the
    // budget; otherwise skip chunks that would blow it (a later, smaller chunk
    // may still fit).
    if (selected.length > 0 && tokenSum + e.chunk.estTokens > budget) continue
    selected.push(e)
    tokenSum += e.chunk.estTokens
  }

  const byDoc = new Map<string, CombinedChunk[]>()
  for (const e of selected) {
    const arr = byDoc.get(e.docId)
    if (arr) arr.push(e)
    else byDoc.set(e.docId, [e])
  }

  return docs.map((d, di) => {
    const kept = byDoc.get(d.id)
    const totalChunks = entries[di].chunks.length
    if (!kept || kept.length === 0) {
      return {
        id: d.id,
        name: d.name,
        passages: NO_EXCERPT,
        chunkCount: 0,
        totalChunks,
        matched: false,
        usedEmbeddings: useEmbeddings,
      }
    }
    // Within a doc, present passages in document order so they read naturally.
    kept.sort((a, b) => a.localIdx - b.localIdx)
    return {
      id: d.id,
      name: d.name,
      passages: kept.map((e) => e.chunk.text).join(EXCERPT_SEPARATOR),
      chunkCount: kept.length,
      totalChunks,
      matched: kept.some((e) => !filler.has(e)),
      usedEmbeddings: useEmbeddings,
    }
  })
}
