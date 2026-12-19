// Production document-RAG retrieval knobs (rung 2). These are the
// config-tunable constants the BM25-hybrid decision mandates:
// the retrieval trigger and
// the chunk/K/budget sizes are isolated here so they can be tuned from real
// use (Increment C) without touching the retrieval core.
//
// Defaults are set by the Dracula book-scale eval:
// chunk
// toward the embedder's ~750-token sweet spot, inject a top-K of small chunks
// (≈ a few K tokens) in relevance order, and over-retrieve before deduping.

/** Char-per-token estimate. Mirrors `src/chat/context-window.ts` so this
 *  module's token math matches the gate the shipped pipeline enforces. */
export const CHARS_PER_TOKEN = 4

/** Semantic-chunk size in estimated tokens. Defaults toward the embedder's
 *  ~750-token sweet spot (the eval's best paraphrase recall) while staying in
 *  the small-chunk injection regime. */
export const RAG_CHUNK_TOKENS = 750
/** Chunk overlap in estimated tokens (~13% of chunk) so an answer split across
 *  a chunk boundary still lands whole in at least one chunk. */
export const RAG_OVERLAP_TOKENS = 100

/** Retrieval trigger: when the combined estimated tokens of a turn's DISTINCT
 *  attached documents exceed this, hybrid retrieval engages and only the top-K
 *  chunks are injected. At/below it documents go out whole (rung-1); only a
 *  byte-identical re-attach is reduced to a pointer. */
export const RAG_RETRIEVAL_TRIGGER_TOKENS = 8000

/** How many top chunks to inject, subject to the token budget below. */
export const RAG_TOP_K = 8
/** Cap on total estimated tokens of injected retrieved chunks. Bounds K so a
 *  large chunk size can't blow the injection regime. */
export const RAG_INJECTION_BUDGET_TOKENS = 6000
/** Over-retrieve this multiple of K from the fused ranking before deduping
 *  overlapping/adjacent chunks, so dedupe doesn't starve the final top-K. */
export const RAG_OVERRETRIEVE_FACTOR = 3

/** Retrieval query window: the current user message plus up to this many
 *  user messages in total, so a follow-up like "are you sure?" (or a bare
 *  re-attach) is still ranked against the question it follows. */
export const RAG_QUERY_USER_TURNS = 3
/** Cap on the chars each EARLIER message adds to the query, so a long paste two
 *  turns back can't take over the BM25 terms. The current message is whole. */
export const RAG_QUERY_PRIOR_CHARS = 300

/** Per-turn excerpt window (N): the latest N user turns each carry the
 *  excerpts selected for that turn, rebuilt from its own query window (the
 *  selection is deterministic, so nothing is persisted). Older turns keep only
 *  the attachment stub. Each rebuilt turn adds up to the injection budget of
 *  input tokens to EVERY request, and users pay per input token — this is the
 *  knob to lower if the browser test shows the older turn isn't earning it.
 *  N = 2 keeps the previous answer next to the rows it was written from, which
 *  is what an "are you sure?" follow-up checks against. */
export const RAG_EXCERPT_TURNS = 2
/** Largest share of the model's context window the rebuilt excerpt blocks may
 *  take. Below it N shrinks (to 1 under ~60K windows) so a small-window model
 *  isn't pushed into auto-compaction — a paid summarizer call — on every turn. */
export const RAG_EXCERPT_WINDOW_SHARE = 0.2

/** The excerpt window for a model: `RAG_EXCERPT_TURNS`, scaled down so the
 *  blocks stay within `RAG_EXCERPT_WINDOW_SHARE` of the window, never below 1
 *  (the latest turn always gets its excerpts). An unknown window keeps N — the
 *  gate is skipped then too, so there's nothing to size against. */
export function excerptTurnsForWindow(
  contextWindow: number | null | undefined,
  turns = RAG_EXCERPT_TURNS,
): number {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return turns
  }
  const fit = Math.floor((contextWindow * RAG_EXCERPT_WINDOW_SHARE) / RAG_INJECTION_BUDGET_TOKENS)
  return Math.min(turns, Math.max(1, fit))
}

/** A model without tool calling gets routed tables WHOLE when together they
 *  take at most this share of its window, else only their table cards.
 * Half leaves room
 *  for the conversation and the answer. */
export const TABLE_WHOLE_WINDOW_SHARE = 0.5

/** A table sent whole also gets `query_table` once any of its tables (a
 *  workbook: any sheet) has at least this many data rows. Below it the model's
 *  in-context arithmetic is cheap and reliable enough that the tool's
 *  definition on every request and its extra paid round aren't worth it. 20 is
 *  about break-even for one aggregate question with ~5K tokens of other history,
 *  from one measurement (30 rows cost 3.2K reasoning tokens); the tool wins
 *  clearly from ~50 rows and in-context sums get unreliable beyond that. */
export const WHOLE_TABLE_TOOL_MIN_ROWS = 20

/** BM25 term-frequency saturation (Lumo-validated). */
export const BM25_K1 = 1.5
/** BM25 length normalisation (Lumo-validated). */
export const BM25_B = 0.75

/** Reciprocal-rank-fusion constant. 60 is the canonical value from the
 *  original RRF paper (Cormack et al.). */
export const RRF_K = 60

export interface ChunkParams {
  chunkTokens: number
  overlapTokens: number
  charsPerToken: number
}

export const DEFAULT_CHUNK_PARAMS: ChunkParams = {
  chunkTokens: RAG_CHUNK_TOKENS,
  overlapTokens: RAG_OVERLAP_TOKENS,
  charsPerToken: CHARS_PER_TOKEN,
}
