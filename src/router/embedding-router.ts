// Embedding-router main-thread proxy.
//
// The inference path (Transformers.js + ONNX Runtime + precomputed
// exemplars) lives in a dedicated Web Worker spawned via Vite's `?worker`
// import — see `./worker/router.worker.ts`. This file is the thin
// postMessage facade the main thread sees: it implements the same
// `Router` interface the heuristic layer composes against, holds the
// worker handle, and resolves `route()` promises by request id.
//
// Why a worker:
//   - The WASM/WebGPU init for sentence-transformers used to saturate
//     the main thread for ~469 ms on a recent laptop (proportionally
//     longer on lower-end mobile + thermally-throttled laptops).
//   - With inference off-thread, pre-warming on warm-record hydration
//     no longer competes with PRF unlock, so that trigger, once rejected
//     for saturating the unlock window, is safe.
//   - A future multilingual model swap (3–4× the current ~25 MB) stays
//     shippable without a UX regression on first-submit feel.

import type { ConversationState, RouteDecision, Router } from './types.ts'
import type { Route } from './config/routes.ts'
import {
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_UPGRADE_DEVICE,
  EMBEDDING_UPGRADE_DTYPE,
  type EmbeddingModelConfig,
} from './config/model.config.ts'
import { getExemplarSetHash } from './exemplars/index.ts'
import precomputedManifest from './exemplars/precomputed.json' with { type: 'json' }
import type {
  WorkerInboundMessage,
  WorkerMetricsSnapshot,
  WorkerOutboundMessage,
  WorkerRouteDecision,
} from './worker/protocol.ts'
import RouterWorker from './worker/router.worker.ts?worker'
import { recordJournalEvent } from '../diagnostics/journal.ts'

interface PrecomputedManifest {
  modelId: string
  generatedAt: string
}

export type ExemplarSource = 'precomputed' | 'runtime'

export interface EmbeddingRouteOptions {
  /** When set, restrict nearest-neighbour search to exemplars from
   *  these routes. Used by the composite-router's eligibility filter
   *  to skip structurally-ineligible routes (e.g. `image-generation-edit`
   *  when no image exists in the conversation). When absent, all
   *  routes are candidates. */
  eligibleRoutes?: Set<Route>
}

export interface EmbeddingRouterMetrics {
  modelLoadMs: number | null
  /** Actual ONNX execution provider read back from the loaded session
   *  (ground truth), or a navigator-based advisory label if unreadable. */
  backend: string | null
  /** Resolved embedding dtype the loaded session actually used (read back
   *  from `session.config.dtype`), e.g. `q8` (WASM) or `fp32` (WebGPU), or
   *  `null` before warm / when unreadable. The RAG L2 index keys on this. */
  dtype: string | null
  /** Execution provider the worker was *asked* to use (config pin), or
   *  `null` when unpinned. `backend !== requestedDevice` signals a silent
   *  fallback — the router-eval harness asserts on this. */
  requestedDevice: string | null
  /** Embedding dtype the worker was *asked* to load (config pin), or `null`
   *  when unpinned. With `requestedDevice`, makes a WebGPU→WASM fallback fully
   *  observable: requested `webgpu`+`fp32`, resolved `backend`+`dtype`
   *  `wasm`+`q8`. */
  requestedDtype: string | null
  /** Dev-only model-download telemetry, populated from the worker's
   *  `load:progress` broadcast (DCE'd out of production builds). Bytes
   *  transferred / total for the file currently downloading, and elapsed ms
   *  since the first progress event — used by /dev/router to record the
   *  ~90 MB fp32 first-load. `null` until the first progress event. */
  modelDownloadLoadedBytes: number | null
  modelDownloadTotalBytes: number | null
  modelDownloadMs: number | null
  inferenceCount: number
  cumulativeInferenceMs: number
  recentSamplesMs: number[]
  exemplarCount: number
  exemplarsPerRoute: Readonly<Partial<Record<Route, number>>>
  exemplarSetHash: string
  modelId: string
  exemplarSource: ExemplarSource
  precomputedModelId: string
  precomputedGeneratedAt: string
  /** True after `ensureWarm()` has resolved successfully. */
  workerReady: boolean
  /** Populated if worker init has failed terminally — the proxy will
   *  return `path: 'fallback'` decisions until the session-clear
   *  primitive terminates and re-instantiates the worker. */
  workerInitError: string | null
  /** Per-call postMessage round-trip ms, capped at the most recent 50
   *  samples. Separate from the worker's `recentSamplesMs` (pure
   *  inference time) so /dev/router can show both. */
  postMessageRttRecentMs: number[]
  /** Cumulative postMessage RTT in ms since the proxy was constructed. */
  postMessageRttCumulativeMs: number
  /** Number of postMessage round-trips measured. */
  postMessageRttCount: number
}

const RECENT_SAMPLE_CAP = 50

/** Cache Storage bucket Transformers.js stores downloaded model files in
 *  (its `env.cacheKey` default). Probed at warm to detect whether this device
 *  already downloaded the fp32 weights — see `fp32IsCached`. */
const TRANSFORMERS_CACHE_NAME = 'transformers-cache'

/** Max texts per `embed` postMessage. Keeps a large chunk-embed (a whole
 *  book's worth of chunks) split into several worker messages so in-flight
 *  `route` calls can interleave between batches rather than waiting behind
 *  one monolithic feature-extraction call on the single worker thread. */
const EMBED_BATCH_SIZE = 32

interface PendingRequest {
  resolve: (msg: WorkerOutboundMessage) => void
  reject: (err: Error) => void
  /** performance.now() at message dispatch — used to compute RTT. */
  t0: number
  /** Whether to record this request's RTT into the metrics window.
   *  `init` and `metrics` calls are excluded so the metric reflects
   *  steady-state routing only. */
  trackRtt: boolean
}

export interface EmbeddingRouterOptions {
  config?: EmbeddingModelConfig
  /** Test seam — defaults to the Vite-bundled `?worker` import. */
  createWorker?: () => Worker
  /** Test seam — silences the journal event so unit tests don't
   *  pollute the global journal store. */
  onWorkerInitFailed?: (error: Error) => void
  /** When true, the proxy boots straight onto webgpu+fp32 at warm if this
   *  device already downloaded the fp32 weights (a prior RAG document unlocked
   *  them). Set only by the production singleton (see CompositeRouter): the
   *  router-eval harness pins its own device/dtype and must NOT auto-upgrade,
   *  so it leaves this `false`. */
  stickyFp32?: boolean
}

function defaultCreateWorker(): Worker {
  return new RouterWorker()
}

function defaultOnWorkerInitFailed(error: Error): void {
  recordJournalEvent({
    category: 'router',
    type: 'router:worker-init-failed',
    conversationId: null,
    payload: { message: error.message, name: error.name },
  })
}

export class EmbeddingRouter implements Router {
  private readonly config: EmbeddingModelConfig
  private readonly createWorker: () => Worker
  private readonly onWorkerInitFailed: (error: Error) => void
  private readonly stickyFp32: boolean
  private worker: Worker | null = null
  private warmPromise: Promise<void> | null = null
  /** Cached single-shot q8→fp32 upgrade (see `upgrade()`). Reset on
   *  `terminate()` so a fresh worker can be re-upgraded. */
  private upgradePromise: Promise<void> | null = null
  private workerInitError: Error | null = null
  private pending = new Map<string, PendingRequest>()
  private metrics: EmbeddingRouterMetrics
  /** performance.now() at the first `load:progress` event of the current load,
   *  so download elapsed-ms can be computed proxy-side. Dev-only. */
  private modelDownloadStartedAt: number | null = null

  constructor(opts: EmbeddingRouterOptions = {}) {
    this.config = opts.config ?? DEFAULT_EMBEDDING_MODEL
    this.createWorker = opts.createWorker ?? defaultCreateWorker
    this.onWorkerInitFailed = opts.onWorkerInitFailed ?? defaultOnWorkerInitFailed
    this.stickyFp32 = opts.stickyFp32 ?? false
    const manifest = precomputedManifest as PrecomputedManifest
    this.metrics = {
      modelLoadMs: null,
      backend: null,
      dtype: null,
      requestedDevice: this.config.device ?? null,
      requestedDtype: this.config.dtype ?? null,
      modelDownloadLoadedBytes: null,
      modelDownloadTotalBytes: null,
      modelDownloadMs: null,
      inferenceCount: 0,
      cumulativeInferenceMs: 0,
      recentSamplesMs: [],
      exemplarCount: 0,
      exemplarsPerRoute: {},
      exemplarSetHash: getExemplarSetHash(),
      modelId: this.config.embeddingModelId,
      exemplarSource: 'precomputed',
      precomputedModelId: manifest.modelId,
      precomputedGeneratedAt: manifest.generatedAt,
      workerReady: false,
      workerInitError: null,
      postMessageRttRecentMs: [],
      postMessageRttCumulativeMs: 0,
      postMessageRttCount: 0,
    }
  }

  getMetrics(): Readonly<EmbeddingRouterMetrics> {
    return {
      ...this.metrics,
      recentSamplesMs: this.metrics.recentSamplesMs.slice(),
      exemplarsPerRoute: { ...this.metrics.exemplarsPerRoute },
      postMessageRttRecentMs: this.metrics.postMessageRttRecentMs.slice(),
    }
  }

  /** Spawn the worker (if not already spawned) and resolve once the
   *  worker has finished its init handshake. Idempotent: concurrent
   *  callers share one init promise; calls after init has resolved
   *  return immediately.
   *
   *  Pre-warm triggers (warm-record hydration when `autoMode === true`,
   *  Auto-row picker select) call this in the background to hide the
   *  cold load behind otherwise-blocked time. */
  ensureWarm(): Promise<void> {
    if (this.workerInitError) {
      return Promise.reject(this.workerInitError)
    }
    if (this.warmPromise) return this.warmPromise
    this.warmPromise = this.doInit()
    return this.warmPromise
  }

  /** Back-compat alias retained while /dev/router migrates. */
  preload(): Promise<void> {
    return this.ensureWarm()
  }

  async route(
    prompt: string,
    _context: ConversationState,
    opts?: EmbeddingRouteOptions,
  ): Promise<RouteDecision> {
    void _context

    // If worker init has already failed, fall back without retrying —
    // the listener falls through to the persisted-pair binding and
    // session-clear is what restores worker availability.
    if (this.workerInitError) {
      return {
        route: 'text-general',
        confidence: 0,
        path: 'fallback',
        matched: null,
      }
    }

    try {
      await this.ensureWarm()
    } catch {
      return {
        route: 'text-general',
        confidence: 0,
        path: 'fallback',
        matched: null,
      }
    }

    let resp: WorkerOutboundMessage
    try {
      resp = await this.dispatch<'route'>({
        type: 'route',
        requestId: crypto.randomUUID(),
        prompt,
        eligibleRoutes: opts?.eligibleRoutes ? Array.from(opts.eligibleRoutes) : null,
      })
    } catch {
      return {
        route: 'text-general',
        confidence: 0,
        path: 'fallback',
        matched: null,
      }
    }

    if (resp.type !== 'route:result') {
      // route:error or unexpected — fall back rather than throw.
      return {
        route: 'text-general',
        confidence: 0,
        path: 'fallback',
        matched: null,
      }
    }
    this.applyMetricsSnapshot(resp.metrics)
    const d: WorkerRouteDecision = resp.decision
    return {
      route: d.route,
      confidence: d.confidence,
      path: d.path,
      matched: d.matched,
    }
  }

  /** The resolved embedding dtype (`q8`, `fp32`, …) the worker's session
   *  actually loaded, warming the worker first so it reflects ground truth
   *  rather than the pre-warm `null`. Returns `null` only if warm fails or the
   *  session shape is unreadable. Used by document RAG to key its persisted L2
   *  index by precision (see src/rag/index-store.ts). */
  async resolvedDtype(): Promise<string | null> {
    await this.ensureWarm()
    return this.metrics.dtype
  }

  /** Upgrade the shared embedder from its initial wasm+q8 load to webgpu+fp32
   *  in the background. Triggered by document RAG when a turn's attachments
   *  exceed the retrieval trigger — fp32 is RAG's precision requirement; the
   *  router (which paid the cheap q8 first-load) doesn't need it. Idempotent.
   *
   *  Resolves — never rejects — when the upgrade completes OR degrades: on a
   *  no-WebGPU device, or if the fp32 load fails, the embedder stays on q8 and
   *  RAG keys its persisted index `…:q8` rather than the turn erroring. After it
   *  resolves, `resolvedDtype()` reflects the precision actually loaded. */
  upgrade(): Promise<void> {
    if (!this.upgradePromise) this.upgradePromise = this.doUpgrade()
    return this.upgradePromise
  }

  /** Whether the fp32 model file is already in Transformers.js' browser cache —
   *  i.e. this device previously unlocked the webgpu+fp32 embedder via a RAG
   *  document. The cache is the single source of truth: if the browser evicted
   *  the file this reports false, the embedder boots q8, and RAG re-upgrades on
   *  the next qualifying document. fp32's dtype suffix is empty, so its file is
   *  the unsuffixed `onnx/model.onnx` (q8 is `onnx/model_quantized.onnx`).
   *  Defensive — any failure (no Cache Storage, SSR, a library cache-name
   *  change) reports false, degrading to the cheap q8-first default. */
  private async fp32IsCached(): Promise<boolean> {
    try {
      if (typeof caches === 'undefined') return false
      const cache = await caches.open(TRANSFORMERS_CACHE_NAME)
      const reqs = await cache.keys()
      const modelId = this.config.embeddingModelId
      return reqs.some((r) => r.url.includes(modelId) && r.url.endsWith('/onnx/model.onnx'))
    } catch {
      return false
    }
  }

  private async doUpgrade(): Promise<void> {
    try {
      await this.ensureWarm()
    } catch {
      // Worker init failed terminally — nothing to upgrade; RAG degrades to
      // BM25-only (its embed calls reject) and this resolves quietly.
      return
    }
    let resp: WorkerOutboundMessage
    try {
      resp = await this.dispatch<'upgrade'>(
        { type: 'upgrade', requestId: crypto.randomUUID() },
        { trackRtt: false },
      )
    } catch {
      // postMessage / worker error — stay on the current session.
      return
    }
    // `upgrade:ready` carries the resulting metrics (fp32 on success, unchanged
    // q8 on a degrade). `upgrade:error` (or anything unexpected) → stay on q8.
    if (resp.type === 'upgrade:ready') {
      this.applyMetricsSnapshot(resp.metrics)
    }
  }

  /** Embed a batch of texts with the bundled model, returning one
   *  L2-normalised `Float32Array` per text. Shared by document RAG
   *  (src/rag) so the hybrid retriever's semantic half reuses this one
   *  worker rather than loading a second copy of the ~25 MB model.
   *
   *  Unlike `route()`, this REJECTS on failure (worker init failure, embed
   *  error) rather than returning a fallback — the caller (retrieval
   *  orchestration) catches and degrades to BM25-only ranking, which needs
   *  no model. Large arrays are sub-batched so a big chunk-embed doesn't
   *  starve in-flight routing on the single worker thread. */
  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    await this.ensureWarm()

    const out: Float32Array[] = []
    for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
      const batch = texts.slice(start, start + EMBED_BATCH_SIZE)
      const resp = await this.dispatch<'embed'>(
        { type: 'embed', requestId: crypto.randomUUID(), texts: batch },
        { trackRtt: false },
      )
      if (resp.type === 'embed:error') {
        throw new Error(`${resp.error.name}: ${resp.error.message}`)
      }
      if (resp.type !== 'embed:result') {
        throw new Error(`Unexpected worker embed response: ${resp.type}`)
      }
      const { vectors, dim, count } = resp
      for (let i = 0; i < count; i++) {
        out.push(vectors.subarray(i * dim, (i + 1) * dim))
      }
    }
    return out
  }

  /** Terminate the worker and reset internal state. The next `route()`
   *  or `ensureWarm()` call transparently spawns a fresh worker. Called
   *  on session clear:
   *  the worker holds no secrets, but it does hold ~25 MB of model +
   *  ONNX runtime state and a stable boundary at session end keeps the
   *  lifecycle visible to /debug. */
  terminate(): void {
    if (this.worker) {
      try {
        this.worker.terminate()
      } catch {
        // Termination is best-effort. The worker may already be in an
        // error state, in which case terminate() is a no-op anyway.
      }
      this.worker = null
    }
    for (const req of this.pending.values()) {
      req.reject(new Error('Worker terminated'))
    }
    this.pending.clear()
    this.warmPromise = null
    this.upgradePromise = null
    this.workerInitError = null
    this.modelDownloadStartedAt = null
    this.metrics = {
      ...this.metrics,
      modelLoadMs: null,
      backend: null,
      dtype: null,
      // `requestedDevice` / `requestedDtype` survive a terminate — they're a
      // config property, not load state (mirrors the pre-existing posture).
      modelDownloadLoadedBytes: null,
      modelDownloadTotalBytes: null,
      modelDownloadMs: null,
      inferenceCount: 0,
      cumulativeInferenceMs: 0,
      recentSamplesMs: [],
      exemplarCount: 0,
      exemplarsPerRoute: {},
      workerReady: false,
      workerInitError: null,
      postMessageRttRecentMs: [],
      postMessageRttCumulativeMs: 0,
      postMessageRttCount: 0,
    }
  }

  private async doInit(): Promise<void> {
    if (!this.worker) {
      try {
        this.worker = this.createWorker()
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        this.workerInitError = error
        this.metrics.workerInitError = error.message
        this.onWorkerInitFailed(error)
        throw error
      }
      this.worker.addEventListener('message', this.onMessage as EventListener)
      this.worker.addEventListener('error', this.onWorkerError as EventListener)
      this.worker.addEventListener('messageerror', this.onWorkerError as EventListener)
    }

    // Resolve the boot device/dtype. Default is the config pin (production:
    // cheap wasm+q8). Sticky upgrade: a production device that already
    // downloaded fp32 (via a prior RAG document) boots straight onto
    // webgpu+fp32 — a cache read, no download — so the router gets fp32's
    // accuracy edge from the very first prompt. The worker's webgpu→wasm+q8
    // fallback still covers a device that has since lost WebGPU; a device that
    // never upgraded (no cached fp32) keeps the q8-first boot. The router-eval
    // harness leaves `stickyFp32` false so its pinned floor pass is untouched.
    let device: EmbeddingModelConfig['device'] | null = this.config.device ?? null
    let dtype: EmbeddingModelConfig['dtype'] | null = this.config.dtype ?? null
    if (this.stickyFp32 && (await this.fp32IsCached())) {
      device = EMBEDDING_UPGRADE_DEVICE
      dtype = EMBEDDING_UPGRADE_DTYPE
    }

    let resp: WorkerOutboundMessage
    try {
      resp = await this.dispatch<'init'>(
        {
          type: 'init',
          requestId: crypto.randomUUID(),
          device,
          dtype,
        },
        { trackRtt: false },
      )
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.workerInitError = error
      this.metrics.workerInitError = error.message
      this.onWorkerInitFailed(error)
      throw error
    }

    if (resp.type !== 'init:ready') {
      const message =
        resp.type === 'init:error'
          ? `${resp.error.name}: ${resp.error.message}`
          : `Unexpected worker init response: ${resp.type}`
      const error = new Error(message)
      this.workerInitError = error
      this.metrics.workerInitError = error.message
      this.onWorkerInitFailed(error)
      throw error
    }
    this.applyMetricsSnapshot(resp.metrics)
    this.metrics.workerReady = true
  }

  private dispatch<T extends WorkerInboundMessage['type']>(
    msg: Extract<WorkerInboundMessage, { type: T }>,
    opts: { trackRtt?: boolean } = {},
  ): Promise<WorkerOutboundMessage> {
    const trackRtt = opts.trackRtt ?? true
    if (!this.worker) {
      return Promise.reject(new Error('Worker not constructed'))
    }
    return new Promise((resolve, reject) => {
      this.pending.set(msg.requestId, {
        resolve,
        reject,
        t0: performance.now(),
        trackRtt,
      })
      try {
        this.worker!.postMessage(msg)
      } catch (err) {
        this.pending.delete(msg.requestId)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private onMessage = (event: MessageEvent<WorkerOutboundMessage>): void => {
    const data = event.data
    // Dev-only broadcast: model-download progress carries no `requestId`, so
    // it must be handled before the request-correlation guard. The literal
    // `import.meta.env.DEV` check DCEs this branch out of production builds.
    if (
      import.meta.env.DEV &&
      data &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === 'load:progress'
    ) {
      this.handleLoadProgress(data as Extract<WorkerOutboundMessage, { type: 'load:progress' }>)
      return
    }
    if (
      !data ||
      typeof data !== 'object' ||
      typeof (data as { requestId?: unknown }).requestId !== 'string'
    ) {
      return
    }
    // Narrow away the requestId-less broadcast member (`load:progress`) handled
    // above — everything reaching here is a request/response correlated message.
    const correlated = data as Extract<WorkerOutboundMessage, { requestId: string }>
    const req = this.pending.get(correlated.requestId)
    if (!req) return
    this.pending.delete(correlated.requestId)
    if (req.trackRtt) {
      const rtt = performance.now() - req.t0
      this.recordRtt(rtt)
    }
    req.resolve(correlated)
  }

  private onWorkerError = (event: Event): void => {
    // A worker-level error (uncaught throw in the worker, syntax error
    // during module load) takes the worker offline. Reject all pending
    // requests and mark init failed so subsequent calls degrade.
    const message = event instanceof ErrorEvent && event.message ? event.message : 'Worker error'
    const error = new Error(message)
    const wasInitialised = this.metrics.workerReady
    this.workerInitError = error
    this.metrics.workerInitError = error.message
    this.metrics.workerReady = false
    for (const req of this.pending.values()) {
      req.reject(error)
    }
    this.pending.clear()
    if (!wasInitialised) {
      this.onWorkerInitFailed(error)
    }
  }

  /** Fold a dev-only `load:progress` broadcast into the download telemetry.
   *  Tracks the latest file's loaded/total bytes and elapsed ms since the
   *  first progress event of this load. */
  private handleLoadProgress(msg: Extract<WorkerOutboundMessage, { type: 'load:progress' }>): void {
    if (this.modelDownloadStartedAt == null) {
      this.modelDownloadStartedAt = performance.now()
    }
    if (typeof msg.loaded === 'number') this.metrics.modelDownloadLoadedBytes = msg.loaded
    if (typeof msg.total === 'number') this.metrics.modelDownloadTotalBytes = msg.total
    this.metrics.modelDownloadMs = performance.now() - this.modelDownloadStartedAt
  }

  private recordRtt(ms: number): void {
    this.metrics.postMessageRttCount += 1
    this.metrics.postMessageRttCumulativeMs += ms
    const samples = this.metrics.postMessageRttRecentMs
    samples.push(ms)
    if (samples.length > RECENT_SAMPLE_CAP) {
      samples.splice(0, samples.length - RECENT_SAMPLE_CAP)
    }
  }

  private applyMetricsSnapshot(snap: WorkerMetricsSnapshot): void {
    this.metrics.modelLoadMs = snap.modelLoadMs
    this.metrics.backend = snap.backend
    this.metrics.dtype = snap.dtype
    if (snap.requestedDevice !== undefined) this.metrics.requestedDevice = snap.requestedDevice
    if (snap.requestedDtype !== undefined) this.metrics.requestedDtype = snap.requestedDtype
    this.metrics.inferenceCount = snap.inferenceCount
    this.metrics.cumulativeInferenceMs = snap.cumulativeInferenceMs
    this.metrics.recentSamplesMs = snap.recentSamplesMs.slice()
    this.metrics.exemplarCount = snap.exemplarCount
    this.metrics.exemplarsPerRoute = { ...snap.exemplarsPerRoute }
    this.metrics.modelId = snap.modelId
    this.metrics.precomputedModelId = snap.precomputedModelId
    this.metrics.precomputedGeneratedAt = snap.precomputedGeneratedAt
  }
}
