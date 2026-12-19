import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChunkParams } from './config'
import { __clearIndexCache } from './index-cache'
import { __clearQueryVecCache, NO_EXCERPT, retrieveForTurn, type RagDocument } from './retrieve'

// charsPerToken=1 + chunkTokens=40 → maxChars=40, so each ~31-char paragraph
// below lands in its own chunk (two won't co-pack: 31+2+31 > 40).
const params: ChunkParams = { chunkTokens: 40, overlapTokens: 0, charsPerToken: 1 }

const BOOK = [
  'Dracula lived in Transylvania.', // p0
  'Harker travelled to the castle.', // p1
  'Transylvania borders Romania ok.', // p2
  'Renfield ate flies in the cell.', // p3
].join('\n\n')

const doc = (text = BOOK): RagDocument => ({ id: 'book-1', name: 'dracula.txt', text })

beforeEach(() => {
  __clearIndexCache()
  __clearQueryVecCache()
})

describe('retrieveForTurn (BM25-only, no embedder)', () => {
  it('retrieves the passage containing a name-based query term', async () => {
    const [res] = await retrieveForTurn([doc()], 'Dracula', { params, topK: 1 })
    expect(res.usedEmbeddings).toBe(false)
    expect(res.chunkCount).toBe(1)
    expect(res.passages).toContain('Dracula lived in Transylvania')
    expect(res.passages).not.toContain('Renfield')
  })

  it('returns multiple distinct passages from one document (not best-per-parent)', async () => {
    // "Transylvania" appears in p0 and the non-adjacent p2.
    const [res] = await retrieveForTurn([doc()], 'Transylvania', { params, topK: 4 })
    expect(res.chunkCount).toBe(2)
    expect(res.passages).toContain('Dracula lived in Transylvania')
    expect(res.passages).toContain('Transylvania borders Romania')
    // The two passages are separated by the excerpt marker.
    expect(res.passages).toContain('[...]')
  })

  it('returns a placeholder when nothing matches the query', async () => {
    const [res] = await retrieveForTurn([doc()], 'xylophone', { params, topK: 1 })
    // BM25 all-zero → the top-by-index chunk is still returned as best-effort;
    // the point is it never throws and always yields injectable text.
    expect(res.passages.length).toBeGreaterThan(0)
  })

  it('calls a document matched when any kept chunk matched, even alongside filler', async () => {
    // p0 matches "Dracula"; the other kept chunks are round-robin filler.
    const [res] = await retrieveForTurn([doc()], 'Dracula', { params, topK: 3 })
    expect(res.chunkCount).toBeGreaterThan(1)
    expect(res.matched).toBe(true)
  })

  it('respects the injection token budget', async () => {
    const [res] = await retrieveForTurn([doc()], 'Transylvania', {
      params,
      topK: 4,
      injectionBudgetTokens: 31, // ~one chunk's worth
    })
    expect(res.chunkCount).toBe(1)
  })
})

describe('retrieveForTurn (hybrid with embedder)', () => {
  // Fake embedder: a 2-d vector pointing "insect-ward" for any text mentioning
  // flies/insects, else orthogonal. So a vocabulary-free query about insects
  // ranks the lexically-unmatched p3 ("flies") highly via the semantic half.
  // Built fresh per test — a shared vi.fn(impl) + beforeEach(mockClear) drops
  // the implementation in this vitest version.
  const makeEmbed = () =>
    vi.fn(async (texts: string[]) =>
      texts.map((t) =>
        /flies|insect/i.test(t) ? new Float32Array([1, 0]) : new Float32Array([0, 1]),
      ),
    )

  it('pulls in a lexically-unmatched chunk the embedder ranks high', async () => {
    const embed = makeEmbed()
    const [res] = await retrieveForTurn([doc()], 'what about insects', {
      params,
      topK: 2,
      embed,
    })
    expect(res.usedEmbeddings).toBe(true)
    expect(res.passages).toContain('Renfield ate flies')
    expect(embed).toHaveBeenCalled()
  })

  it('lets BM25 decide when the embedder cannot tell chunks apart', async () => {
    // Every vector identical: the semantic half ties everywhere, so only the
    // lexical hit on "Renfield" (p3) can lift it above index order.
    const flat = vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1, 0])))
    const [res] = await retrieveForTurn([doc()], 'Renfield', { params, topK: 1, embed: flat })
    expect(res.usedEmbeddings).toBe(true)
    expect(res.passages).toContain('Renfield ate flies')
  })

  it('BM25-only would NOT surface that chunk (contrast)', async () => {
    const [res] = await retrieveForTurn([doc()], 'what about insects', { params, topK: 2 })
    expect(res.usedEmbeddings).toBe(false)
    expect(res.passages).not.toContain('Renfield')
  })

  it('falls back to BM25-only when the embedder throws', async () => {
    const failing = vi.fn(async () => {
      throw new Error('worker unavailable')
    })
    const [res] = await retrieveForTurn([doc()], 'Dracula', { params, topK: 1, embed: failing })
    expect(res.usedEmbeddings).toBe(false)
    expect(res.passages).toContain('Dracula')
  })

  it('falls back to BM25-only when only the query embed throws', async () => {
    // Chunk batches embed fine; the one-element query call fails.
    const embed = vi.fn(async (texts: string[]) => {
      if (texts.length === 1) throw new Error('query embed failed')
      return texts.map(() => new Float32Array([1, 0]))
    })
    const [withFailure] = await retrieveForTurn([doc()], 'Transylvania', { params, topK: 4, embed })
    const [bm25Only] = await retrieveForTurn([doc()], 'Transylvania', { params, topK: 4 })
    expect(withFailure.usedEmbeddings).toBe(false)
    expect(withFailure.passages).toBe(bm25Only.passages)
  })

  it('round-robins across docs when the query embed throws on a no-overlap query', async () => {
    const embed = vi.fn(async (texts: string[]) => {
      if (texts.length === 1) throw new Error('query embed failed')
      return texts.map(() => new Float32Array([1, 0]))
    })
    const docs: RagDocument[] = [
      { id: 'a', name: 'a.txt', text: BOOK },
      { id: 'b', name: 'b.txt', text: BOOK.replace(/Transylvania/g, 'Wallachia') },
    ]
    const results = await retrieveForTurn(docs, 'xylophone', { params, topK: 2, embed })
    expect(results.map((r) => [r.chunkCount, r.usedEmbeddings])).toEqual([
      [1, false],
      [1, false],
    ])
  })

  it('caches chunk embeddings across turns (embeds chunks once)', async () => {
    const embed = makeEmbed()
    await retrieveForTurn([doc()], 'first query', { params, topK: 2, embed })
    const callsAfterFirst = embed.mock.calls.length
    await retrieveForTurn([doc()], 'second query', { params, topK: 2, embed })
    // Second turn re-embeds only the query (1 call), not the chunks again.
    expect(embed.mock.calls.length).toBe(callsAfterFirst + 1)
  })
})

describe('retrieveForTurn (empty documents)', () => {
  it('returns the placeholder when no document has any chunk', async () => {
    const [res] = await retrieveForTurn([{ id: 'e', name: 'e.txt', text: '' }], 'q', { params })
    expect(res).toMatchObject({ passages: NO_EXCERPT, chunkCount: 0, totalChunks: 0 })
  })
})

describe('retrieveForTurn (multi-document)', () => {
  it("reports each document's total chunk count alongside the kept count", async () => {
    const results = await retrieveForTurn(
      [doc(), { id: 'note', name: 'note.txt', text: 'Dracula note.' }],
      'Dracula',
      { params, topK: 4 },
    )
    const byId = new Map(results.map((r) => [r.id, r]))
    expect(byId.get('book-1')!.totalChunks).toBe(4)
    expect(byId.get('note')!).toMatchObject({ chunkCount: 1, totalChunks: 1 })
  })

  it('ranks across documents and labels each result', async () => {
    const docs: RagDocument[] = [
      { id: 'a', name: 'a.txt', text: 'Apples grow on tall apple trees.' },
      { id: 'b', name: 'b.txt', text: 'Bananas ripen in warm climates.' },
    ]
    const results = await retrieveForTurn(docs, 'apple', { params, topK: 2 })
    expect(results.map((r) => r.id)).toEqual(['a', 'b'])
    const a = results.find((r) => r.id === 'a')!
    expect(a.passages).toContain('Apples')
    // Only one slot, and it went to `a`: `b` is told it was attached but
    // didn't match, not handed an empty or truncated-looking block.
    const oneSlot = await retrieveForTurn(docs, 'apple', { params, topK: 1 })
    expect(oneSlot.find((r) => r.id === 'b')).toMatchObject({
      passages: NO_EXCERPT,
      chunkCount: 0,
      totalChunks: 1,
    })
  })

  // Six ~31-char paragraphs per doc → six chunks each; no shared vocabulary
  // with the queries below.
  const sixParas = (label: string) =>
    Array.from({ length: 6 }, (_, i) => `${label} paragraph ${i} filler text.`).join('\n\n')
  const twoDocs = (): RagDocument[] => [
    { id: 'a', name: 'a.txt', text: sixParas('Alpha') },
    { id: 'b', name: 'b.txt', text: sixParas('Bravo') },
  ]

  it('BM25-only with no lexical overlap takes opening chunks round-robin across docs', async () => {
    const results = await retrieveForTurn(twoDocs(), 'xylophone', { params, topK: 4 })
    // a0, b0, a2, b2 — not a0, a2, a4 then b0 (plain index order).
    expect(results.map((r) => r.chunkCount)).toEqual([2, 2])
    // Nothing matched: all of it is filler, and it is reported as such.
    expect(results.map((r) => r.matched)).toEqual([false, false])
    expect(results[0].passages).toContain('Alpha paragraph 0')
    expect(results[1].passages).toContain('Bravo paragraph 0')
    // An odd slot goes to the earlier document (a0, b0, a2), not the later.
    const odd = await retrieveForTurn(twoDocs(), 'xylophone', { params, topK: 3 })
    expect(odd.map((r) => r.chunkCount)).toEqual([2, 1])
  })

  it('does not re-offer a lexical hit as filler (it would crowd out another doc)', async () => {
    const docs: RagDocument[] = [
      { id: 'a', name: 'a.txt', text: `Zebra crossing notes.\n\n${sixParas('Alpha')}` },
      { id: 'b', name: 'b.txt', text: sixParas('Bravo') },
    ]
    // Only a0 matches; with a 2-candidate window the second slot must be b0.
    const results = await retrieveForTurn(docs, 'zebra', {
      params,
      topK: 2,
      overretrieveFactor: 1,
    })
    expect(results.map((r) => r.chunkCount)).toEqual([1, 1])
    // a's chunk matched; b's is filler.
    expect(results.map((r) => r.matched)).toEqual([true, false])
  })

  it('zero-score BM25 entries do not vote: the embedder alone ranks a no-overlap query', async () => {
    // The embedder prefers every Bravo chunk to every Alpha chunk. Before, the
    // all-zero BM25 list still gave Alpha (first, lower indices) the larger
    // RRF votes, enough to split the slots between the two.
    const embed = vi.fn(async (texts: string[]) =>
      texts.map((t) =>
        /Bravo|xylophone/.test(t) ? new Float32Array([1, 0]) : new Float32Array([0.6, 0.8]),
      ),
    )
    const results = await retrieveForTurn(twoDocs(), 'xylophone', { params, topK: 3, embed })
    const byId = new Map(results.map((r) => [r.id, r]))
    expect(byId.get('b')!.chunkCount).toBe(3)
    // Ranked by the embedder: a selection, even with no lexical hit.
    expect(byId.get('b')!.matched).toBe(true)
    expect(byId.get('a')!.passages).toBe(NO_EXCERPT)
  })
})
