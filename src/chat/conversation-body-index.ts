// In-memory BM25 index over conversation message bodies.
//
// The Cmd/Ctrl+K search modal is title-substring only; message bodies live
// AGE-encrypted in IDB and are invisible to search. This module builds a
// lexical index over the decrypted bodies — reusing src/rag/bm25.ts's BM25 and
// tokenizer — so users can find conversations by what they wrote or read.
//
// Posture (deliberate):
//  - ZERO new at-rest surface. Nothing here is persisted or newly encrypted;
//    the index is rebuildable derived data that lives only in memory.
//  - Built LAZILY on the first non-empty body search of a session (one decrypt
//    pass over the whole archive via `loadAllMessages`), then kept warm.
//  - Session-scoped: dropped on logout/lock via `clear()` (wired to
//    `sessionCleared` in conversation-body-index-listeners.ts), alongside the
//    slice's own in-memory cleartext teardown.
//  - Full local archive: compacted-out messages ARE indexed (and marked in the
//    results) — body search is "find me a message I wrote", not "what the next
//    turn sees" (mirrors the automatic-compaction full-retention posture).
//
// A plain module singleton (mirroring src/rag/index-store.ts) rather than Redux
// state or a React context: it holds a non-serializable BM25 plus a copy of
// cleartext bodies (both would poison the serializable-state invariant), and
// the build is imperative + async (triggered by a search, not by render).

import { BM25, tokenize } from '../rag/bm25.ts'
import { loadAllMessages, type EncryptionCodec } from '../persistence/index.ts'
import { extractTextContent, type ResponseItem } from '../state/conversation/response-item.ts'
import { buildSnippet, type Segment } from './conversation-snippet.ts'

// The minimal message shape the index needs. Both the persistence `Message` and
// the slice `ChatMessage` satisfy it, so the build pass (persistence) and the
// incremental `syncConversation` (Redux cleartext) share one code path.
export interface IndexableMessage {
  id: string
  conversationId: string
  role: 'user' | 'assistant' | 'developer'
  createdAt: string
  items: ResponseItem[]
  compactedOut: boolean
}

export type MessageLoader = (codec: EncryptionCodec) => Promise<IndexableMessage[]>

interface BodyDoc {
  conversationId: string
  messageId: string
  role: 'user' | 'assistant'
  createdAt: string
  compactedOut: boolean
  text: string
}

export interface BodySearchHit {
  conversationId: string
  title: string | null
  messageId: string
  role: 'user' | 'assistant'
  createdAt: string
  compactedOut: boolean
  score: number
  segments: Segment[]
}

// --- Ranking knobs -----------------------------------------------------------
// Recency is a gentle MULTIPLICATIVE boost (and deterministic tiebreak), never
// a filter — conversation recall skews recent, but a strong old relevance match
// must still be able to win. Title matches get an additive boost so the old
// title-substring behaviour degrades gracefully into the ranked view: a title
// substring hit ranks like today's title search.
const RECENCY_ALPHA = 0.5 // max +50% at age 0
const RECENCY_HALFLIFE_DAYS = 30
const TITLE_BOOST_STRONG = 10 // title substring-contains the query (parity with old filter)
const TITLE_BOOST_WEAK = 3 // graded per-token overlap, scaled by this
const DAY_MS = 86_400_000

// --- Module state ------------------------------------------------------------
let docs: BodyDoc[] = []
let bm25: BM25 | null = null
let built = false
// `dirty` marks that `docs` changed since the last BM25 build. We defer the
// (rebuild-only) BM25 construction to query time so a burst of streaming
// turn-commits coalesces into ONE rebuild when the user actually searches.
let dirty = false
let buildPromise: Promise<void> | null = null

function toDoc(m: IndexableMessage): BodyDoc | null {
  // Developer-role rows are compaction-anchor rollups, not user/assistant
  // content — skip them. Skip empty-text turns (image-only, tool-only) so they
  // don't dilute avgLen or show up as contentless hits.
  if (m.role === 'developer') return null
  const text = extractTextContent(m.items)
  if (text.trim().length === 0) return null
  return {
    conversationId: m.conversationId,
    messageId: m.id,
    role: m.role,
    createdAt: m.createdAt,
    compactedOut: m.compactedOut,
    text,
  }
}

export function isBuilt(): boolean {
  return built
}

// Build the index once per session. Idempotent: concurrent callers (rapid
// keystrokes) share the in-flight promise, so the decrypt pass runs once.
export async function ensureBuilt(
  codec: EncryptionCodec,
  loader: MessageLoader = loadAllMessages,
): Promise<void> {
  if (built) return
  if (buildPromise) return buildPromise
  buildPromise = (async () => {
    const messages = await loader(codec)
    docs = messages.map(toDoc).filter((d): d is BodyDoc => d !== null)
    built = true
    dirty = true // force a BM25 build on first search
  })()
  try {
    await buildPromise
  } finally {
    buildPromise = null
  }
}

// Replace all docs for one conversation with its current cleartext messages
// (called from the store listener on turn-commit / edit / compaction). No-op
// until the index has been built — the eventual build reads fresh IDB, so
// there's nothing to maintain before then.
export function syncConversation(conversationId: string, messages: IndexableMessage[]): void {
  if (!built) return
  const next = docs.filter((d) => d.conversationId !== conversationId)
  for (const m of messages) {
    const doc = toDoc(m)
    if (doc) next.push(doc)
  }
  docs = next
  dirty = true
}

export function removeConversation(conversationId: string): void {
  if (!built) return
  const next = docs.filter((d) => d.conversationId !== conversationId)
  if (next.length !== docs.length) {
    docs = next
    dirty = true
  }
}

export function clear(): void {
  docs = []
  bm25 = null
  built = false
  dirty = false
  buildPromise = null
}

function rebuildIfDirty(): void {
  if (dirty || bm25 === null) {
    bm25 = new BM25(docs.map((d) => d.text))
    dirty = false
  }
}

function recencyFactor(createdAt: string, now: number): number {
  const ageDays = Math.max(0, (now - Date.parse(createdAt)) / DAY_MS)
  return Math.exp(-ageDays / RECENCY_HALFLIFE_DAYS)
}

// Additive title boost: STRONG when the title substring-contains the raw query
// (parity with the old title filter), else a graded per-token overlap. Returns
// 0 when there's no title or no overlap. `queryTokens` is the tokenized query
// (shared with the body path), hoisted by the caller.
function titleBoost(title: string | null, lowerQuery: string, queryTokens: string[]): number {
  if (!title) return 0
  const lowerTitle = title.toLowerCase()
  if (lowerTitle.includes(lowerQuery)) return TITLE_BOOST_STRONG
  if (queryTokens.length === 0) return 0
  const titleTokens = new Set(tokenize(lowerTitle))
  let overlap = 0
  for (const t of queryTokens) if (titleTokens.has(t)) overlap++
  return (overlap / queryTokens.length) * TITLE_BOOST_WEAK
}

// Rank the body index for `query`. `titles` maps conversationId → title (the
// modal already holds these plaintext). Returns at most one hit per
// conversation — the best-scoring message — with a matched-span snippet.
export function search(
  query: string,
  titles: Map<string, string | null>,
  now: number = Date.now(),
): BodySearchHit[] {
  const trimmed = query.trim()
  if (trimmed.length === 0) return []
  rebuildIfDirty()
  if (!bm25 || docs.length === 0) return []

  // BM25 rank() returns { idx, score } for every doc; project to score-by-idx.
  const scoreByIdx = new Map<number, number>()
  for (const r of bm25.rank(trimmed)) scoreByIdx.set(r.idx, r.score)

  // Tokenize the query once (same tokenizer BM25 used) for the title-boost
  // overlap check, and lowercase once for the strong substring check.
  const queryTokens = tokenize(trimmed)
  const lowerQuery = trimmed.toLowerCase()

  const best = new Map<string, { doc: BodyDoc; final: number }>()
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]
    const bm = scoreByIdx.get(i) ?? 0
    const tBoost = titleBoost(titles.get(doc.conversationId) ?? null, lowerQuery, queryTokens)
    // Keep a doc only if it matched the body OR its conversation's title
    // matched — otherwise every query would dump the whole corpus.
    if (bm <= 0 && tBoost <= 0) continue
    const final = (bm + tBoost) * (1 + RECENCY_ALPHA * recencyFactor(doc.createdAt, now))
    const prior = best.get(doc.conversationId)
    if (!prior || final > prior.final) best.set(doc.conversationId, { doc, final })
  }

  const hits: BodySearchHit[] = []
  for (const { doc, final } of best.values()) {
    hits.push({
      conversationId: doc.conversationId,
      title: titles.get(doc.conversationId) ?? null,
      messageId: doc.messageId,
      role: doc.role,
      createdAt: doc.createdAt,
      compactedOut: doc.compactedOut,
      score: final,
      segments: buildSnippet(doc.text, trimmed),
    })
  }
  // Relevance desc; ties → newest first, then conversationId for determinism.
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0) ||
      (a.conversationId < b.conversationId ? -1 : 1),
  )
  return hits
}

// Test-only reset so suites don't leak module state between cases (mirrors
// src/rag/index-cache.ts's `__clearIndexCache`).
export function __resetBodyIndexForTests(): void {
  clear()
}
