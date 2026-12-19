// Offline router-evaluation harness — internal record contract + shared types.
//
// Routing confidence is a pure function of prompt + pipeline, so a corpus of
// labelled prompts run through our own router offline yields the
// (confidence, predicted-route, true-route) distribution the confidence-floor
// question and the cross-cluster mechanism question both need, without any
// telemetry or user data.
//
// Why `Route`/`ROUTES` are handled the way they are: `src/router/config/
// routes.ts` reads `import.meta.env` at module-init, which is Vite-specific
// and crashes under bare `tsx` (the precompute script hit the same wall and
// duplicated the route list). A `import type` is fully elided by esbuild, so
// the *type* is safe to import; the runtime `ROUTES` array is duplicated here
// and the manifest-sanity check in `leakage.ts` asserts it matches the
// shipped order.

import type { Route } from '../../src/router/config/routes.ts'
import type { ConversationState } from '../../src/router/types.ts'

export type { Route, ConversationState }

/** Mirror of `src/router/config/routes.ts` ROUTES, in shipped order. Kept in
 *  lockstep via the assertion in `assertRouteListMatches` (leakage.ts). */
export const ROUTES: readonly Route[] = [
  'text-general',
  'text-code',
  'text-reasoning',
  'image-generation-new',
  'image-generation-edit',
] as const

/** Image-prompt provenance. Where to set the confidence floor depends on the *natural-language*
 *  correct-image band, which embeds differently from engineered SD strings
 *  ("8k, trending on artstation, by …"). Tagging keeps the two separable in
 *  the histogram so the bands don't get conflated. */
export type PromptStyle = 'natural' | 'engineered'

/** The harness's normalised internal record — every adapter maps raw dataset
 *  rows to this shape. `prompt` is USER-AUTHORED text only; model outputs are
 *  never ingested (licence + provenance discipline, see README). */
export interface EvalRecord {
  /** User-authored prompt / instruction text only. */
  prompt: string
  /** The intended route label for this prompt (its speech-act / intent). */
  expectedRoute: Route
  /** Dataset id, e.g. 'gsm8k', 'mbpp', 'magicbrush', 'synthetic', 'wildchat'. */
  source: string
  /** For image prompts: engineered SD-style vs natural request. */
  style?: PromptStyle
  /** Conversation state to pass when routing (defaults to {}). */
  conversationState?: ConversationState
}

/** Mirror of `src/router/types.ts` RoutingPath. */
export type RoutingPath = 'heuristic' | 'embedding' | 'fallback'

/** A single routed record: the input EvalRecord plus the real router's
 *  decision and the runtime that produced it. Written per-record to the
 *  gitignored data dir; never committed (carries raw prompts). */
export interface RoutedRecord extends EvalRecord {
  decision: {
    route: Route
    confidence: number
    path: RoutingPath
    matched: string | null
    durationMs?: number
  }
  correct: boolean
  /** e.g. 'ort-web-wasm' — authoritative for floor placement. */
  runtime: string
}

/** Runtime descriptor, recorded on every output. ORT-Node reads ~+0.016
 *  hotter than ORT-Web; web is authoritative for floor-relevant numbers. */
export interface RuntimeLabel {
  id: string
  backend: string | null
  modelId: string | null
  authoritative: boolean
  note: string
}
