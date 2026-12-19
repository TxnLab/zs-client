// Composite auto-mode router: heuristic pre-filter → embedding (worker)
// fallback.
//
// Heuristic rules run main-thread (regex + conversation state, ~zero
// cost, no postMessage worth paying) and short-circuit on high-confidence
// matches; only uncertain prompts cross the postMessage boundary into
// the embedding worker. The two layers share the `RouteDecision` shape
// so /dev/router can render either uniformly.

import type { ConversationState, RouteDecision, Router, HeuristicLayer } from './types.ts'
import { heuristicRouter } from './heuristic-router.ts'
import { EmbeddingRouter, type EmbeddingRouterMetrics } from './embedding-router.ts'
import { candidateRoutesFor, embeddingCandidateRoutes } from './eligibility.ts'

export interface CompositeRouterOptions {
  /** Override the heuristic layer (test injection). */
  heuristic?: HeuristicLayer
  /** Override the embedding layer (test injection or alternative
   *  model / worker factory). */
  embedding?: EmbeddingRouter
}

export class CompositeRouter implements Router {
  private readonly heuristic: HeuristicLayer
  readonly embedding: EmbeddingRouter

  constructor(opts: CompositeRouterOptions = {}) {
    this.heuristic = opts.heuristic ?? heuristicRouter
    // The production embedder boots sticky: a device that already downloaded
    // fp32 (via a prior RAG document) comes straight up on webgpu+fp32 so the
    // router gets fp32's accuracy from the first prompt. An injected embedding
    // (router-eval harness, tests) opts out and honours its own device/dtype.
    this.embedding = opts.embedding ?? new EmbeddingRouter({ stickyFp32: true })
  }

  /** Pre-warm the embedding worker. Idempotent. Triggers: warm-record
   *  hydration when the persisted SessionRecord has `autoMode === true`,
   *  and Auto-row picker select. Both fire-and-forget; the listener
   *  seam covers cold submits via the lazy-queue fallback. */
  ensureWarm(): Promise<void> {
    return this.embedding.ensureWarm()
  }

  /** Back-compat alias retained while /dev/router migrates. */
  preload(): Promise<void> {
    return this.ensureWarm()
  }

  /** Terminate the embedding worker. Called by session clear. */
  terminate(): void {
    this.embedding.terminate()
  }

  getMetrics(): Readonly<EmbeddingRouterMetrics> {
    return this.embedding.getMetrics()
  }

  /** Embed texts with the shared worker model. Used by document RAG
   *  (src/rag) to reuse the already-bundled embedder for the hybrid
   *  retriever's semantic half. Rejects on failure so the caller can
   *  degrade to BM25-only. */
  embed(texts: string[]): Promise<Float32Array[]> {
    return this.embedding.embed(texts)
  }

  /** Resolved embedding dtype (`q8`, `fp32`, …) the shared worker loaded,
   *  warming it first. Document RAG keys its persisted index on this so a
   *  dtype change (e.g. a WebGPU→fp32 switch) is a clean cache miss rather
   *  than a mixed-precision read. */
  embedDtype(): Promise<string | null> {
    return this.embedding.resolvedDtype()
  }

  /** Upgrade the shared embedder to webgpu+fp32 in the background. Called by
   *  document RAG on the first turn whose attachments exceed the retrieval
   *  trigger — fp32 is RAG's precision/latency requirement, the router runs
   *  fine on the cheaper q8 first-load. Idempotent; resolves (never rejects)
   *  even when the device can't upgrade, leaving the embedder on q8. */
  upgradeEmbedder(): Promise<void> {
    return this.embedding.upgrade()
  }

  async route(prompt: string, context: ConversationState): Promise<RouteDecision> {
    const start = performance.now()
    const eligibleRoutes = candidateRoutesFor(context)
    const hit = this.heuristic.classify(prompt, context)
    // The heuristic is the affirmative-evidence image gate: an image route
    // commits ONLY when a heuristic rule fires AND that route is
    // structurally eligible (image-generation-edit needs an image to edit).
    // This is the sole path to an image commit.
    if (hit && eligibleRoutes.has(hit.route)) {
      return { ...hit, durationMs: performance.now() - start }
    }
    // No affirmative image evidence (no heuristic match, or the match
    // landed on an ineligible route — e.g. edit phrasing with no image in
    // the conversation). The cross-cluster call is already made: this turn
    // is text. The embedding routes only *within* the text cluster — it is
    // barred from image routes by construction (see embeddingCandidateRoutes). A weak
    // within-text decision falls through the embedding's minSimilarity floor
    // to text-general, the default sink.
    const textRoutes = embeddingCandidateRoutes(context)
    const decision = await this.embedding.route(prompt, context, { eligibleRoutes: textRoutes })
    return { ...decision, durationMs: performance.now() - start }
  }
}

let singleton: CompositeRouter | null = null

/** Process-singleton accessor. The model is heavy enough that re-loading
 *  per consumer would be wasteful; /dev/router (and dispatch) share one
 *  instance. */
export function getCompositeRouter(): CompositeRouter {
  if (!singleton) singleton = new CompositeRouter()
  return singleton
}

/** Terminate the singleton's worker and drop the reference. The next
 *  `getCompositeRouter()` call returns a fresh instance — the worker
 *  re-spawns transparently on its first `ensureWarm()` / `route()`. */
export function terminateCompositeRouter(): void {
  if (singleton) {
    singleton.terminate()
    singleton = null
  }
}
