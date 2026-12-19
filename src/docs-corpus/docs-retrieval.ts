// Local BM25 retrieval over the bundled ZeroSignal docs corpus — the on-device
// execution behind the `zerosignal_docs` tool. Fully local: the corpus is a
// committed artifact (built by scripts/build-docs-corpus.ts), code-split out of
// the main bundle and fetched from the same origin on first use, then indexed
// in-memory. No embedder, no network dispatch, nothing leaves the device.
//
// Mirrors the build-on-first-use shape of src/chat/conversation-body-index.ts:
// a module singleton, the corpus loaded once behind a shared in-flight promise,
// the BM25 index built once and memoized.

import { DOCS_BASE_URL } from '../lib/docs.ts'
import { BM25 } from '../rag/bm25.ts'

// `?url` keeps the corpus OUT of the main bundle, since it grows with every docs
// page and most sessions never search it. Vite emits it as a separate static
// asset and this import is just its URL string; the fetch below pulls it on
// first use only.
import corpusUrl from './corpus.json?url'

export interface DocChunk {
  page: string
  heading: string
  urlPath: string | null
  text: string
}

interface Corpus {
  docsCommit: string
  pageCount: number
  chunkCount: number
  chunks: DocChunk[]
}

export interface DocsHit {
  page: string
  heading: string
  /** Full docs-site URL (DOCS_BASE_URL + path), or null when the site is
   *  unavailable / the chunk had no resolved path. */
  url: string | null
  text: string
}

/** Number of chunks returned per query. Top-3 per the platform-context decision. */
export const DOCS_TOP_K = 3

/** The tool name the model calls and the client branches on in the round loop. */
export const ZEROSIGNAL_DOCS_TOOL_NAME = 'zerosignal_docs'

// Full-schema `function` tool descriptor spliced into the request `tools[]` when
// the docs tool is offered. Unlike the operator's bare `{ type }` builtins, a
// client-executed function tool must carry name + description + parameters so the
// model knows when and how to call it. The description tells it (a) this is for
// questions about ZeroSignal itself and (b) to ask for everything in ONE query —
// the client caps retrieval at a single round per turn, and each round re-bills
// the whole conversation, so a comprehensive query is cheaper than chaining.
export const zerosignalDocsToolDefinition = {
  type: 'function' as const,
  name: ZEROSIGNAL_DOCS_TOOL_NAME,
  description:
    'Search the ZeroSignal product documentation for authoritative answers to questions about ZeroSignal itself — accounts, passkeys, recovery, funding and payments, pricing, models and operators, privacy, the proxy, building apps with the TypeScript and Go SDKs, and running a node. Call this whenever the user asks how ZeroSignal works rather than answering from memory. Ask for everything you need in a single, comprehensive query (include all relevant keywords); only one search runs per turn.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'A keyword-rich natural-language query covering everything you need to know for this turn.',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
}

/** Extract the `query` string from a function_call's JSON `arguments`. Tolerates
 *  malformed/empty arguments by returning '' (retrieval then returns []). */
export function parseDocsQuery(argumentsJson: string | undefined): string {
  if (!argumentsJson) return ''
  try {
    const parsed = JSON.parse(argumentsJson) as { query?: unknown }
    return typeof parsed.query === 'string' ? parsed.query : ''
  } catch {
    return ''
  }
}

/** How the corpus is loaded. Injectable so tests seed chunks without a fetch. */
export type CorpusLoader = () => Promise<DocChunk[]>

const defaultLoader: CorpusLoader = async () => {
  const res = await fetch(corpusUrl)
  if (!res.ok) {
    throw new Error(`docs corpus fetch failed: ${res.status}`)
  }
  const corpus = (await res.json()) as Corpus
  return corpus.chunks
}

let chunks: DocChunk[] | null = null
let bm25: BM25 | null = null
let loadPromise: Promise<void> | null = null

/** Load + index the corpus once. Concurrent callers share the in-flight fetch. */
async function ensureIndex(loader: CorpusLoader): Promise<void> {
  if (chunks && bm25) return
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    const loaded = await loader()
    chunks = loaded
    bm25 = new BM25(loaded.map((c) => c.text))
  })()
  try {
    await loadPromise
  } finally {
    loadPromise = null
  }
}

function composeUrl(urlPath: string | null): string | null {
  if (urlPath === null || DOCS_BASE_URL === null) return null
  return `${DOCS_BASE_URL}${urlPath}`
}

/** Retrieve the top-k docs chunks for a query. Returns [] when the query has no
 *  lexical overlap with the corpus (so the caller can tell the model "no docs
 *  matched" rather than surfacing zero-score noise). */
export async function retrieveDocs(
  query: string,
  opts: { k?: number; loader?: CorpusLoader } = {},
): Promise<DocsHit[]> {
  const k = opts.k ?? DOCS_TOP_K
  await ensureIndex(opts.loader ?? defaultLoader)
  if (!chunks || !bm25) return []
  const ranked = bm25.rank(query)
  const hits: DocsHit[] = []
  for (const r of ranked) {
    if (hits.length >= k) break
    if (r.score <= 0) break // ranked is score-desc; the rest are all zero
    const c = chunks[r.idx]
    hits.push({ page: c.page, heading: c.heading, url: composeUrl(c.urlPath), text: c.text })
  }
  return hits
}

/** Render a set of hits into the numbered `[n] heading / text / Source` blocks
 *  shared by the tool result and the tier-3 injected context, so both surfaces
 *  present retrieved docs identically. */
function formatHitBlocks(hits: DocsHit[]): string {
  return hits
    .map((h, i) => {
      const lines = [`[${i + 1}] ${h.heading}`, h.text]
      if (h.url) lines.push(`Source: ${h.url}`)
      return lines.join('\n')
    })
    .join('\n\n')
}

/** Render hits into the compact structured block appended as the tool result.
 *  The model quotes the text and cites the URL. Empty hits get an explicit
 *  "nothing matched" so the model says so rather than inventing docs. */
export function formatDocsResult(query: string, hits: DocsHit[]): string {
  if (hits.length === 0) {
    return `No ZeroSignal documentation matched "${query}". Tell the user you couldn't find this in the docs rather than guessing.`
  }
  return `ZeroSignal documentation excerpts for "${query}":\n\n${formatHitBlocks(hits)}`
}

/** Render the tier-3 injected system section for non-tool models: a delimited
 *  `<zerosignal_docs_context>` block with a two-branch grounding instruction and
 *  the same numbered hit blocks the tool result uses. Returns `null` when there are
 *  no hits — the caller then injects nothing and falls back to the base platform
 *  section rather than telling the model "no docs matched" on what may be a
 *  heuristic false positive.
 *
 *  The instruction is deliberately CONDITIONAL: the heuristic that triggers
 *  injection is permissive (it commits nothing — it only makes docs available), so
 *  the model is the final arbiter of whether the question is actually about
 *  ZeroSignal. Both branches are stated: on a true positive it answers from and
 *  cites the docs (with the anti-hallucination clause — say the docs don't cover it
 *  rather than guessing); on a false positive it ignores them and answers normally.
 *  This converts a false positive from a confident "not in our docs" apology into a
 *  few ignored tokens.
 *  (tier 3) and the committal-vs-non-committal framing principle recorded there. */
export function renderInjectedDocsContext(hits: DocsHit[]): string | null {
  if (hits.length === 0) return null
  return (
    '<zerosignal_docs_context>\n' +
    'The following excerpts were retrieved from the ZeroSignal product documentation ' +
    "because the user's message may be about ZeroSignal itself. If the user's question " +
    'is about ZeroSignal, answer from these excerpts and cite them; if the excerpts do ' +
    "not cover the answer, say the documentation doesn't cover it rather than guessing. " +
    "If the user's question is not actually about ZeroSignal, ignore these excerpts " +
    'entirely and answer the question normally.\n' +
    '\n' +
    formatHitBlocks(hits) +
    '\n</zerosignal_docs_context>'
  )
}

/** Test seam — drop the memoized index so a fresh loader takes effect. */
export function __resetDocsRetrievalForTests(): void {
  chunks = null
  bm25 = null
  loadPromise = null
}
