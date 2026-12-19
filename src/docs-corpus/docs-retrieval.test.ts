import { afterEach, describe, expect, it, vi } from 'vitest'

import corpus from './corpus.json'
import {
  __resetDocsRetrievalForTests,
  formatDocsResult,
  renderInjectedDocsContext,
  retrieveDocs,
  type CorpusLoader,
  type DocChunk,
  type DocsHit,
} from './docs-retrieval.ts'

// Seed retrieval from the committed corpus directly — no fetch. This is also the
// proof that execution is purely local: retrieveDocs never touches the network
// when a loader is supplied, and the default loader is the only fetch path.
const corpusLoader: CorpusLoader = async () => corpus.chunks as DocChunk[]

afterEach(() => {
  __resetDocsRetrievalForTests()
  vi.restoreAllMocks()
})

describe('retrieveDocs — golden queries hit the right pages', () => {
  // Queries are phrased the way a tool-calling model issues them — keyword-rich
  // and comprehensive, as the tool description instructs. (Bare "what is an
  // operator" underperforms because after stopword removal it reduces to the
  // single ubiquitous token "operator"; content words disambiguate it. This is
  // the documented BM25-only rung-1 characteristic.) The right page must appear
  // in the top-k, not necessarily at rank 0.
  const cases: Array<{ query: string; expectPath: string }> = [
    { query: 'how do I fund my account with a debit card', expectPath: '/for-users/funding' },
    {
      query: 'I lost my passkey how do I recover my account',
      expectPath: '/for-users/recovery',
    },
    {
      query: 'what is an operator who runs models and serves inference on a node',
      expectPath: '/for-operators/what-is-an-operator',
    },
  ]

  for (const { query, expectPath } of cases) {
    it(`"${query}" → ${expectPath}`, async () => {
      const hits = await retrieveDocs(query, { loader: corpusLoader })
      expect(hits.length).toBeGreaterThan(0)
      expect(hits.length).toBeLessThanOrEqual(3)
      expect(hits.map((h) => h.url).join('\n')).toContain(expectPath)
    })
  }
})

describe('retrieveDocs — behaviour', () => {
  it('returns [] for a query with no lexical overlap', async () => {
    const hits = await retrieveDocs('zxqwv qpzzt mmbbn wgxkv', { loader: corpusLoader })
    expect(hits).toEqual([])
  })

  it('does not fetch when a loader is provided (purely local)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await retrieveDocs('funding a card', { loader: corpusLoader })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('memoizes the index across calls (loader runs once)', async () => {
    const loader = vi.fn(corpusLoader)
    await retrieveDocs('funding', { loader })
    await retrieveDocs('passkey', { loader })
    expect(loader).toHaveBeenCalledTimes(1)
  })
})

describe('formatDocsResult', () => {
  it('renders numbered excerpts with a citable source URL', () => {
    const out = formatDocsResult('fund with a card', [
      {
        page: 'Funding',
        heading: 'Funding › Buy with card',
        url: 'https://docs.zerosignal.ai/for-users/funding#buy-with-card',
        text: 'Buy with a debit card via Coinbase Onramp.',
      },
    ])
    expect(out).toContain('[1] Funding › Buy with card')
    expect(out).toContain('Buy with a debit card')
    expect(out).toContain('Source: https://docs.zerosignal.ai/for-users/funding#buy-with-card')
  })

  it('tells the model to admit ignorance when nothing matched', () => {
    const out = formatDocsResult('quantum teleportation', [])
    expect(out.toLowerCase()).toContain("couldn't find")
  })

  it('omits the source line when no URL is available', () => {
    const out = formatDocsResult('q', [{ page: 'P', heading: 'P › H', url: null, text: 'body' }])
    expect(out).not.toContain('Source:')
  })
})

describe('renderInjectedDocsContext — tier-3 non-tool injection', () => {
  const hits: DocsHit[] = [
    {
      page: 'Recovery',
      heading: 'Recovery › Restore access',
      url: 'https://docs.zerosignal.ai/for-users/recovery#restore',
      text: 'Restore access with your recovery passkey.',
    },
    {
      page: 'Funding',
      heading: 'Funding › Overview',
      url: null,
      text: 'Add funds to your balance.',
    },
  ]

  it('wraps the hits in a delimited context block with a two-branch grounding instruction', () => {
    const out = renderInjectedDocsContext(hits)!
    expect(out.startsWith('<zerosignal_docs_context>\n')).toBe(true)
    expect(out.endsWith('\n</zerosignal_docs_context>')).toBe(true)
    // Framed as retrieved ZeroSignal documentation.
    expect(out).toContain('ZeroSignal product documentation')
    // True-positive branch: answer from the docs, keep the anti-hallucination clause.
    expect(out.toLowerCase()).toContain('rather than guessing')
    // False-positive branch: the model is the disambiguator — ignore + answer normally.
    expect(out.toLowerCase()).toContain('not actually about zerosignal')
    expect(out.toLowerCase()).toContain('ignore these excerpts')
    expect(out.toLowerCase()).toContain('answer the question normally')
  })

  it('reuses the tool result’s numbered [n] heading / text / Source block shape', () => {
    const out = renderInjectedDocsContext(hits)!
    // Every hit block from formatDocsResult appears verbatim inside the injection,
    // so both surfaces present retrieved docs identically.
    const toolBlocks = formatDocsResult('q', hits)
    expect(toolBlocks).toContain('[1] Recovery › Restore access')
    expect(out).toContain('[1] Recovery › Restore access')
    expect(out).toContain('Source: https://docs.zerosignal.ai/for-users/recovery#restore')
    expect(out).toContain('[2] Funding › Overview')
    // No spurious source line for the URL-less hit.
    expect(out).not.toContain('Source: null')
  })

  it('returns null on empty hits so the caller injects nothing', () => {
    expect(renderInjectedDocsContext([])).toBeNull()
  })
})
