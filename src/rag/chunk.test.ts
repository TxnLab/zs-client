import { describe, expect, it } from 'vitest'

import { CHUNKER_VERSION, chunkText } from './chunk'
import {
  DEFAULT_CHUNK_PARAMS,
  RAG_INJECTION_BUDGET_TOKENS,
  RAG_TOP_K,
  type ChunkParams,
} from './config'

// Small chunk sizes so fixtures stay readable. charsPerToken=1 makes
// chunkTokens == maxChars, so the math is easy to reason about in tests.
const params = (chunkTokens: number, overlapTokens = 0): ChunkParams => ({
  chunkTokens,
  overlapTokens,
  charsPerToken: 1,
})

describe('chunkText', () => {
  it('keeps a small document as a single chunk', () => {
    const chunks = chunkText('A short paragraph.', params(100))
    expect(chunks).toHaveLength(1)
    expect(chunks[0].text).toBe('A short paragraph.')
    expect(chunks[0].chunkIndex).toBe(0)
  })

  it('splits on paragraph boundaries when over budget', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    const chunks = chunkText(`${a}\n\n${b}`, params(50))
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks[0].text).toContain('a')
    expect(chunks.some((c) => c.text.includes('b'))).toBe(true)
  })

  it('titles chunks from the nearest preceding markdown heading', () => {
    const text = '# Chapter One\n\nSome body text here.'
    const chunks = chunkText(text, params(100))
    expect(chunks[0].title).toBe('Chapter One')
  })

  it('carries an overlap tail across a chunk break', () => {
    // Two sentences that together exceed the budget so they land in separate
    // chunks; the overlap tail of chunk 0 should prefix chunk 1.
    const s1 = 'alpha bravo charlie delta echo foxtrot.'
    const s2 = 'golf hotel india juliet kilo lima.'
    const chunks = chunkText(`${s1} ${s2}`, params(40, 12))
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    // The second chunk begins with words carried from the end of the first.
    const firstWords = chunks[0].text.split(/\s+/)
    const lastWordOfFirst = firstWords[firstWords.length - 1].replace(/[.!?]$/, '')
    expect(chunks[1].text).toContain(lastWordOfFirst)
  })

  it('hard-splits a single sentence longer than the budget', () => {
    const giant = 'x'.repeat(250)
    const chunks = chunkText(giant, params(100))
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const c of chunks) expect(c.charCount).toBeLessThanOrEqual(100)
  })

  it('keeps every chunk within the budget once the overlap tail is carried', () => {
    // One block with no sentence ends (a CSV): every piece is a hard split, and
    // each chunk after the first starts with the previous chunk's overlap tail.
    const csv = Array.from(
      { length: 400 },
      (_, i) => `2021-08-${i % 28},plug_${i % 5},${i}.5`,
    ).join('\n')
    const chunks = chunkText(csv, params(100, 20))
    expect(chunks.length).toBeGreaterThan(3)
    for (const c of chunks) expect(c.charCount).toBeLessThanOrEqual(100)
    // Prose too: a paragraph just under the budget, after an overlap tail.
    const prose = [`${'a '.repeat(30)}end.`, `${'b '.repeat(47)}end.`].join('\n\n')
    for (const c of chunkText(prose, params(100, 20))) expect(c.charCount).toBeLessThanOrEqual(100)
  })

  it('fits the full top-K of CSV chunks in the injection budget at default params', () => {
    const csv = Array.from(
      { length: 2000 },
      (_, i) => `2021-08-${String((i % 28) + 1).padStart(2, '0')},plug_${i % 5},${i}.25,120,ok`,
    ).join('\n')
    const chunks = chunkText(csv, DEFAULT_CHUNK_PARAMS)
    const topK = chunks.slice(1, 1 + RAG_TOP_K)
    expect(topK).toHaveLength(RAG_TOP_K)
    expect(topK.reduce((sum, c) => sum + c.estTokens, 0)).toBeLessThanOrEqual(
      RAG_INJECTION_BUDGET_TOKENS,
    )
  })

  it('splits a heading line from the body that follows it without a blank line', () => {
    const body = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} here.`).join(' ')
    const chunks = chunkText(`## Results\n${body}`, params(100, 20))
    expect(chunks.length).toBeGreaterThan(2)
    for (const c of chunks) expect(c.charCount).toBeLessThanOrEqual(100)
    expect(chunks.every((c) => c.title === 'Results')).toBe(true)
  })

  it('chunks a CSV whose first line is a "# " comment instead of keeping it whole', () => {
    const rows = Array.from({ length: 50 }, (_, i) => `2021-08-${i % 28},plug_${i % 5},${i}.5`)
    const chunks = chunkText(`# exported by meter-tool\n${rows.join('\n')}`, params(100, 20))
    expect(chunks.length).toBeGreaterThan(5)
    for (const c of chunks) expect(c.charCount).toBeLessThanOrEqual(100)
  })

  it('clamps an overlap at or above the chunk size instead of shredding the text', () => {
    const chunks = chunkText('The quick brown fox jumps over the lazy dog.', params(20, 20))
    expect(chunks.length).toBeLessThanOrEqual(5)
    for (const c of chunks) expect(c.text).toMatch(/[a-z]{3}/)
  })

  it('pins the chunk boundaries that CHUNKER_VERSION stands for', () => {
    // If this fails, chunkText now cuts the same text differently: bump
    // CHUNKER_VERSION (so persisted indices rebuild) and update both values.
    const prose = Array.from(
      { length: 60 },
      (_, i) => `Paragraph ${i} ${'describes the harbour at length. '.repeat((i % 7) + 1)}`,
    ).join('\n\n')
    const csv = Array.from({ length: 300 }, (_, i) => `2021-08-${i % 28},plug_${i % 5},${i}.25`)
    const text = `# Report\n${prose}\n\n## Data\n${csv.join('\n')}`
    const counts = chunkText(text, DEFAULT_CHUNK_PARAMS).map((c) => c.charCount)
    expect({ version: CHUNKER_VERSION, counts }).toEqual({
      version: 2,
      counts: [2819, 2927, 2975, 1038, 2983, 3000, 2485],
    })
  })

  it('reports estTokens consistent with charsPerToken', () => {
    const chunks = chunkText('hello world', {
      chunkTokens: 100,
      overlapTokens: 0,
      charsPerToken: 4,
    })
    expect(chunks[0].estTokens).toBe(Math.round('hello world'.length / 4))
  })

  it('assigns sequential chunk indices', () => {
    const text = Array.from({ length: 5 }, (_, i) => `${'z'.repeat(30)}${i}`).join('\n\n')
    const chunks = chunkText(text, params(40))
    chunks.forEach((c, i) => expect(c.chunkIndex).toBe(i))
  })
})
