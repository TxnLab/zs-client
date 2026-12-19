// The two scorers and the fusion:
//
//   - bm25:       lexical scorer (bm25.ts)
//   - embeddings: cosine similarity of the bundled embedder's vectors
//   - hybrid:     reciprocal-rank fusion (RRF) of the two above
//
// Each produces a ranked list of chunk indices (best first) over the SAME chunk
// set, so the comparison/fusion isolates the scorer — `lexicalHits` narrows the
// BM25 list to the chunks that actually matched before it is fused. Pure JS.

import type { BM25, Ranking } from './bm25.ts'
import { RRF_K } from './config.ts'

export type { Ranking }

/** Cosine similarity for L2-normalised vectors (a plain dot product). Mirrors
 *  the router's `cosineSimilarity` (src/router/worker/inference.ts); the
 *  embedder normalises by config, so this is the right metric. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

/** BM25 ranking over the indexed chunks for `query`. */
export function bm25Rank(bm25: BM25, query: string): Ranking[] {
  return bm25.rank(query)
}

/** The chunks that actually share a term with the query. `BM25.rank` returns
 *  every chunk, and the zero-score tail is ordered by chunk index alone — fed to
 *  `rrfFuse` it hands out 1/(K+rank) votes by position, favouring the earliest
 *  chunk of the earliest document on a query with no lexical overlap. */
export function lexicalHits(ranking: Ranking[]): Ranking[] {
  return ranking.filter((r) => r.score > 0)
}

/** Cosine ranking of pre-computed chunk embeddings against a query embedding. */
export function embeddingRank(queryVec: Float32Array, chunkVecs: Float32Array[]): Ranking[] {
  return chunkVecs
    .map((v, idx) => ({ idx, score: cosine(queryVec, v) }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
}

/** Reciprocal-rank fusion: each chunk's fused score is the sum over input
 *  rankings of 1/(RRF_K + rank), where rank is 0-based position in that ranking.
 *  Independent of the two scorers' incomparable score scales. */
export function rrfFuse(rankings: Ranking[][], rrfK = RRF_K): Ranking[] {
  const fused = new Map<number, number>()
  for (const ranking of rankings) {
    ranking.forEach((r, rank) => {
      fused.set(r.idx, (fused.get(r.idx) ?? 0) + 1 / (rrfK + rank))
    })
  }
  return [...fused.entries()]
    .map(([idx, score]) => ({ idx, score }))
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
}
