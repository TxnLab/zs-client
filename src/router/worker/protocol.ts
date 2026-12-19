// Message protocol shared between the main-thread embedding-router proxy
// and the dedicated Web Worker that owns Transformers.js + ONNX Runtime
// + the precomputed exemplar binary.
//
// Every request carries a `requestId` so concurrent `route()` calls from
// parallel in-flight conversations can correlate responses without collision. The
// payload is intentionally minimal — `prompt` is a small string, no
// transferables — and `route()` skips conversation state because the
// embedding layer doesn't read it (heuristics stay main-thread).

import type { Route } from '../config/routes.ts'
import type { RoutingPath } from '../types.ts'

/** Decision shape the worker returns. The composite router on the main
 *  thread adds the heuristic-or-embedding `path` discriminator and the
 *  outer `durationMs`. */
export interface WorkerRouteDecision {
  route: Route
  confidence: number
  path: RoutingPath
  matched: string | null
  /** Wall-clock inference ms inside the worker — pure model invocation
   *  time, excludes postMessage overhead. */
  inferenceMs: number
}

/** Snapshot of worker-side measurements the main thread mirrors into
 *  `EmbeddingRouterMetrics`. Sent alongside every response so the proxy
 *  doesn't have to issue a separate metrics-fetch round trip. */
export interface WorkerMetricsSnapshot {
  modelLoadMs: number | null
  /** The **actual** ONNX execution provider the loaded session reports
   *  (read back from `session.config.device`), not an advisory guess. When
   *  the real EP can't be read it falls back to a navigator-based label
   *  suffixed `(api detected)`. Floor-relevant numbers must come from a
   *  run whose `backend` is a known, asserted value (`wasm`). */
  backend: string | null
  /** The **resolved** embedding dtype the loaded session actually used (read
   *  back from `session.config.dtype`) — e.g. `q8` (WASM default) or `fp32`
   *  (WebGPU). `null` when unreadable. The RAG L2 index keys on this so a dtype
   *  change is a clean cache miss rather than a mixed-precision read. */
  dtype: string | null
  /** The device the worker was *asked* to use (the forwarded config pin),
   *  or `null` when none was pinned. Lets a caller assert requested ===
   *  actual and fail loudly on a silent fallback. */
  requestedDevice?: string | null
  /** The dtype the worker was *asked* to load (the forwarded config pin),
   *  or `null` when none was pinned. Sibling of `requestedDevice`: together
   *  they make a WebGPU→WASM fallback observable end-to-end (requested
   *  `webgpu`+`fp32`, got `wasm`+`q8` → visible in metrics, not mislabelled). */
  requestedDtype?: string | null
  inferenceCount: number
  cumulativeInferenceMs: number
  recentSamplesMs: number[]
  exemplarCount: number
  exemplarsPerRoute: Partial<Record<Route, number>>
  modelId: string
  precomputedModelId: string
  precomputedGeneratedAt: string
}

export type WorkerInboundMessage =
  | {
      type: 'init'
      requestId: string
      /** Optional ONNX execution-provider pin forwarded from the
       *  main-thread config (`EmbeddingModelConfig.device`). `null`/omitted
       *  leaves the Transformers.js default (`['wasm']` in browsers). The
       *  router-eval harness sets this to pin the authoritative backend. */
      device?: 'wasm' | 'webgpu' | 'cpu' | 'auto' | 'gpu' | null
      /** Optional embedding-weight precision pin forwarded from the
       *  main-thread config (`EmbeddingModelConfig.dtype`). `null`/omitted
       *  defers to the Transformers.js device→dtype default. Production
       *  forwards `'q8'` alongside `device: 'wasm'`; fp32 is loaded later via
       *  the `upgrade` message, not at init. */
      dtype?: 'fp32' | 'fp16' | 'q8' | null
    }
  /** Upgrade the shared embedder from its initial wasm+q8 load to webgpu+fp32
   *  in the background (document RAG needs fp32 precision; the router does
   *  not). The worker loads the fp32 session while q8 keeps serving in-flight
   *  and router embeds, then atomically swaps and disposes q8. No-op on a
   *  no-WebGPU device or if the fp32 load fails — the embedder stays on q8 and
   *  the response still reports `upgrade:ready` (with q8 metrics), so RAG
   *  degrades to keying its index `…:q8` rather than erroring. */
  | { type: 'upgrade'; requestId: string }
  | {
      type: 'route'
      requestId: string
      prompt: string
      /** When set, the worker restricts nearest-neighbour search to
       *  exemplars from these routes. `null` (or omitted) means all
       *  routes are eligible. */
      eligibleRoutes?: Route[] | null
    }
  /** Generic feature-extraction request. Reuses the loaded embedder for a
   *  consumer other than the router — currently document RAG retrieval
   *  (src/rag), which shares this one worker rather than loading a second
   *  ~25 MB model. `texts` is one batch; the main-thread proxy sub-batches
   *  large arrays so a big chunk-embed can't monopolise the single worker
   *  thread and starve in-flight `route` calls. */
  | { type: 'embed'; requestId: string; texts: string[] }
  | { type: 'metrics'; requestId: string }

export type WorkerOutboundMessage =
  | {
      type: 'init:ready'
      requestId: string
      metrics: WorkerMetricsSnapshot
    }
  | {
      type: 'init:error'
      requestId: string
      error: { name: string; message: string }
    }
  | {
      type: 'route:result'
      requestId: string
      decision: WorkerRouteDecision
      metrics: WorkerMetricsSnapshot
    }
  | {
      type: 'route:error'
      requestId: string
      error: { name: string; message: string }
    }
  | {
      /** Upgrade settled. `metrics` reflects the resulting session — webgpu+fp32
       *  on success, or the unchanged wasm+q8 when the device couldn't upgrade
       *  (no WebGPU / fp32 load failed). The proxy folds it in so `resolvedDtype`
       *  reports the precision RAG should key on. */
      type: 'upgrade:ready'
      requestId: string
      metrics: WorkerMetricsSnapshot
    }
  | {
      type: 'upgrade:error'
      requestId: string
      error: { name: string; message: string }
    }
  | {
      /** Flat row-major embeddings: `vectors` holds `count * dim` floats,
       *  row `i` is `vectors.subarray(i * dim, (i + 1) * dim)`. The buffer
       *  is transferred (zero-copy) back to the main thread. */
      type: 'embed:result'
      requestId: string
      vectors: Float32Array
      dim: number
      count: number
    }
  | {
      type: 'embed:error'
      requestId: string
      error: { name: string; message: string }
    }
  | {
      type: 'metrics:result'
      requestId: string
      metrics: WorkerMetricsSnapshot
    }
  /** Dev-only, fire-and-forget model-download progress. Unlike every other
   *  message this carries **no** `requestId` — it is a broadcast the worker
   *  emits from the embedder's `progress_callback` during the (one-time,
   *  ~90 MB on fp32) model fetch, so the proxy can surface a download readout
   *  on /dev/router. Only posted under `import.meta.env.DEV`; the proxy
   *  ignores it in production builds (the handler is DCE-guarded). `loaded`
   *  and `total` are bytes for the file currently transferring; `done`
   *  marks that file finished. */
  | {
      type: 'load:progress'
      status: 'progress' | 'done'
      file?: string
      loaded?: number
      total?: number
    }
