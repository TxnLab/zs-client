// BM25 lexical retriever — the rung-2 retrieval baseline. Standard Okapi BM25
// with the Lumo-validated params (k1=1.5, b=0.75 — see config.ts).
// Tokenisation: lowercase,
// strip non-alphanumerics, keep tokens of 3+ chars, drop stopwords.
//
// Pure JS — no Node or DOM deps, runs on the main thread. BM25 needs no model, so the hybrid degrades to BM25-only when the
// embedder is unavailable.

import { BM25_B, BM25_K1 } from './config.ts'

// A compact English stopword list — enough to strip the highest-frequency
// function words without needing a dependency.
const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'are',
  'but',
  'not',
  'you',
  'all',
  'any',
  'can',
  'her',
  'was',
  'one',
  'our',
  'out',
  'has',
  'have',
  'had',
  'his',
  'how',
  'its',
  'may',
  'new',
  'now',
  'old',
  'see',
  'two',
  'way',
  'who',
  'did',
  'get',
  'use',
  'this',
  'that',
  'with',
  'from',
  'they',
  'will',
  'would',
  'there',
  'their',
  'what',
  'about',
  'which',
  'when',
  'were',
  'been',
  'than',
  'them',
  'then',
  'into',
  'some',
  'more',
  'such',
  'only',
  'over',
  'also',
  'most',
  'other',
  'these',
  'because',
  'could',
  'should',
  'where',
  'while',
  'does',
  'each',
])

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
}

export interface Ranking {
  idx: number
  score: number
}

export class BM25 {
  private readonly docs: string[][]
  private readonly docLen: number[]
  private readonly avgLen: number
  private readonly idf: Map<string, number>
  private readonly k1: number
  private readonly b: number

  constructor(corpus: string[], k1 = BM25_K1, b = BM25_B) {
    this.k1 = k1
    this.b = b
    this.docs = corpus.map(tokenize)
    this.docLen = this.docs.map((d) => d.length)
    const n = this.docs.length
    this.avgLen = n === 0 ? 0 : this.docLen.reduce((a, c) => a + c, 0) / n

    // Document frequency → idf, using the BM25+ form
    // ln(1 + (N - df + 0.5) / (df + 0.5)), which stays positive for all df.
    const df = new Map<string, number>()
    for (const doc of this.docs) {
      for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1)
    }
    this.idf = new Map()
    for (const [term, freq] of df) {
      this.idf.set(term, Math.log(1 + (n - freq + 0.5) / (freq + 0.5)))
    }
  }

  private score(queryTerms: string[], docIdx: number): number {
    const doc = this.docs[docIdx]
    if (doc.length === 0) return 0
    const tf = new Map<string, number>()
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1)
    const lenNorm = 1 - this.b + this.b * (this.docLen[docIdx] / (this.avgLen || 1))
    let s = 0
    for (const term of queryTerms) {
      const f = tf.get(term)
      if (!f) continue
      const idf = this.idf.get(term) ?? 0
      s += idf * ((f * (this.k1 + 1)) / (f + this.k1 * lenNorm))
    }
    return s
  }

  /** Rank all chunks against the query, descending by score. Ties keep the
   *  earlier chunk first (stable), so chunk order breaks ties deterministically. */
  rank(query: string): Ranking[] {
    const terms = tokenize(query)
    return this.docs
      .map((_, idx) => ({ idx, score: this.score(terms, idx) }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
  }
}
