import { describe, expect, it } from 'vitest'

import { BM25 } from './bm25'
import { bm25Rank, cosine, embeddingRank, lexicalHits, rrfFuse } from './retrievers'

describe('cosine', () => {
  it('returns the dot product for normalised vectors', () => {
    const a = new Float32Array([1, 0])
    const b = new Float32Array([1, 0])
    expect(cosine(a, b)).toBeCloseTo(1)
    expect(cosine(a, new Float32Array([0, 1]))).toBeCloseTo(0)
  })

  it('returns -1 on dimension mismatch', () => {
    expect(cosine(new Float32Array([1]), new Float32Array([1, 0]))).toBe(-1)
  })
})

describe('bm25Rank', () => {
  it('delegates to the BM25 index', () => {
    const bm25 = new BM25(['dracula castle', 'mina lucy'])
    expect(bm25Rank(bm25, 'dracula')[0].idx).toBe(0)
  })
})

describe('lexicalHits', () => {
  it('keeps only chunks that share a term with the query', () => {
    const bm25 = new BM25(['dracula castle', 'mina lucy', 'dracula again'])
    const hits = lexicalHits(bm25Rank(bm25, 'dracula'))
    expect(hits.map((h) => h.idx).sort()).toEqual([0, 2])
    expect(lexicalHits(bm25Rank(bm25, 'xylophone'))).toEqual([])
  })
})

describe('embeddingRank', () => {
  it('ranks chunk vectors by cosine to the query vector', () => {
    const query = new Float32Array([1, 0, 0])
    const chunks = [
      new Float32Array([0, 1, 0]), // orthogonal
      new Float32Array([1, 0, 0]), // identical → best
      new Float32Array([0.5, 0.5, 0]),
    ]
    const ranked = embeddingRank(query, chunks)
    expect(ranked[0].idx).toBe(1)
    expect(ranked[ranked.length - 1].idx).toBe(0)
  })
})

describe('rrfFuse', () => {
  it('sums 1/(K+rank) across rankings using 0-based rank', () => {
    const rankingA = [
      { idx: 0, score: 9 },
      { idx: 1, score: 8 },
    ]
    const rankingB = [
      { idx: 1, score: 9 },
      { idx: 0, score: 8 },
    ]
    const fused = rrfFuse([rankingA, rankingB], 60)
    // idx 0: 1/60 + 1/61 ; idx 1: 1/61 + 1/60 → equal, tie broken by idx.
    const byIdx = new Map(fused.map((r) => [r.idx, r.score]))
    expect(byIdx.get(0)).toBeCloseTo(1 / 60 + 1 / 61)
    expect(byIdx.get(1)).toBeCloseTo(1 / 61 + 1 / 60)
    expect(fused[0].idx).toBe(0)
  })

  it('promotes a chunk ranked highly by both scorers over one ranked highly by one', () => {
    // idx 2 is rank-0 in both; idx 0 is rank-0 in one and absent in the other.
    const lexical = [
      { idx: 2, score: 5 },
      { idx: 0, score: 4 },
    ]
    const semantic = [
      { idx: 2, score: 5 },
      { idx: 9, score: 4 },
    ]
    const fused = rrfFuse([lexical, semantic])
    expect(fused[0].idx).toBe(2)
  })

  it('handles a single ranking (degenerate fusion)', () => {
    const only = [
      { idx: 3, score: 1 },
      { idx: 1, score: 0.5 },
    ]
    const fused = rrfFuse([only])
    expect(fused.map((r) => r.idx)).toEqual([3, 1])
  })
})
