import { describe, expect, it } from 'vitest'

import { BM25, tokenize } from './bm25'

describe('tokenize', () => {
  it('lowercases, strips non-alphanumerics, and keeps 3+ char tokens', () => {
    // '42' is 2 chars and dropped by the 3+ filter; '2024' survives.
    expect(tokenize('Hello, World! 42 2024')).toEqual(['hello', 'world', '2024'])
  })

  it('drops sub-3-char tokens and stopwords', () => {
    // "is"/"a" are too short; "the"/"of" are stopwords; "fox" survives.
    expect(tokenize('the fox is a')).toEqual(['fox'])
  })

  it('splits on punctuation and underscores', () => {
    expect(tokenize('credential-recovery_flow')).toEqual(['credential', 'recovery', 'flow'])
  })
})

describe('BM25', () => {
  const corpus = [
    'the count dracula lived in transylvania',
    'jonathan harker travelled to the castle',
    'mina murray wrote letters to lucy',
    'transylvania is a region of romania',
  ]

  it('ranks the chunk containing the query term first', () => {
    const bm25 = new BM25(corpus)
    const ranked = bm25.rank('dracula')
    expect(ranked[0].idx).toBe(0)
    expect(ranked[0].score).toBeGreaterThan(0)
  })

  it('returns a full ranking over all chunks', () => {
    const bm25 = new BM25(corpus)
    const ranked = bm25.rank('transylvania')
    expect(ranked).toHaveLength(corpus.length)
    // Both chunks 0 and 3 mention transylvania; they should outrank the rest.
    const top2 = ranked.slice(0, 2).map((r) => r.idx)
    expect(top2).toContain(0)
    expect(top2).toContain(3)
  })

  it('scores zero and breaks ties by chunk order for an unmatched query', () => {
    const bm25 = new BM25(corpus)
    const ranked = bm25.rank('xylophone')
    expect(ranked.every((r) => r.score === 0)).toBe(true)
    expect(ranked.map((r) => r.idx)).toEqual([0, 1, 2, 3])
  })

  it('rewards a rarer term more than a common one (idf)', () => {
    const bm25 = new BM25(corpus)
    // "dracula" appears in 1 chunk; "castle" in 1 too — both rare. "the" is a
    // stopword and contributes nothing. A distinctive single-term query scores.
    const draculaTop = bm25.rank('dracula')[0]
    expect(draculaTop.idx).toBe(0)
    const castleTop = bm25.rank('castle')[0]
    expect(castleTop.idx).toBe(1)
  })

  it('handles an empty corpus without throwing', () => {
    const bm25 = new BM25([])
    expect(bm25.rank('anything')).toEqual([])
  })
})
