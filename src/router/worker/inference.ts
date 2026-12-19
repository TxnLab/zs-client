// Worker-side embedding inference core.
//
// This module loads Transformers.js + ONNX Runtime + the precomputed
// exemplar binary inside the worker context and exposes a small,
// unit-testable surface:
//
//   - `createWorkerEmbeddingRouter(config?)` constructs a stateful router
//   - `router.load()` lazy-loads the model + maps exemplar vectors
//   - `router.route(prompt)` runs inference and picks the nearest exemplar
//   - `router.getMetrics()` returns a `WorkerMetricsSnapshot` for telemetry
//
// The worker's message handler in `router.worker.ts` is a thin marshal-
// and-forward layer over these methods. The split exists so tests can
// exercise the inference contract without instantiating a real Worker.

import type { Route } from '../config/routes.ts'
import {
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_UPGRADE_DEVICE,
  EMBEDDING_UPGRADE_DTYPE,
  type EmbeddingModelConfig,
} from '../config/model.config.ts'
import { getExemplarSets, type ExemplarSet } from '../exemplars/index.ts'
import precomputedManifest from '../exemplars/precomputed.json' with { type: 'json' }
import precomputedBinUrl from '../exemplars/precomputed.bin?url'
import type { WorkerMetricsSnapshot, WorkerRouteDecision } from './protocol.ts'

type FeatureExtractor = (
  text: string | string[],
  options: { pooling: 'mean' | 'cls' | 'none'; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>

/** Transformers.js `progress_callback` event shape (a subset — the fields we
 *  read). Emitted repeatedly during the model fetch (`status: 'progress'` with
 *  `loaded`/`total` bytes per file) and once per file on completion
 *  (`status: 'done'`). Dev-only; see `onLoadProgress`. */
export interface LoadProgressEvent {
  status: string
  file?: string
  loaded?: number
  total?: number
  progress?: number
}

export type LoadProgressCallback = (event: LoadProgressEvent) => void

export interface WorkerEmbeddingRouterOptions {
  /** Dev-only hook wired to the embedder `pipeline()`'s `progress_callback`
   *  so the worker can report model-download progress. Undefined in
   *  production and in unit tests (the inference core never posts itself —
   *  `router.worker.ts` injects a callback that broadcasts to the proxy). */
  onLoadProgress?: LoadProgressCallback
}

/** Minimal structural view of `navigator.gpu` — the WebGPU `GPU` type is not in
 *  the default TS lib, and we only need adapter acquisition for the fallback
 *  pre-check. */
interface MinimalGpu {
  requestAdapter(): Promise<unknown | null>
}

/** True when WebGPU cannot be used in this worker — `navigator.gpu` absent, or
 *  present but `requestAdapter()` yields no adapter (or throws). The mandatory
 *  pre-check before attempting a WebGPU pipeline: when it returns true we load
 *  WASM+q8 directly rather than constructing a doomed pipeline. */
async function webgpuUnavailable(): Promise<boolean> {
  const gpu =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { gpu?: MinimalGpu }).gpu
      : undefined
  if (!gpu) return true
  try {
    const adapter = await gpu.requestAdapter()
    return adapter == null
  } catch {
    return true
  }
}

/** Shape of the bits of the Transformers.js pipeline object we read after
 *  load: the underlying model's ONNX sessions, each of which carries the
 *  resolved `{ device }` it was created with (set by Transformers.js'
 *  `createInferenceSession`). We only read it, never mutate it. */
interface PipelineLike {
  model?: {
    sessions?: Record<string, { config?: { device?: string; dtype?: string } } | undefined>
  }
}

/** Read the *actual* execution provider from a loaded pipeline. Transformers.js
 *  stamps the resolved device onto every ONNX session as `session.config.device`
 *  — this is ground truth (what ORT actually ran), unlike `navigator.gpu`
 *  presence which only says WebGPU *could* be used. Returns null if the
 *  internal shape isn't readable (defensive against library-internal churn). */
function readActualDevice(pipe: unknown): string | null {
  const sessions = (pipe as PipelineLike)?.model?.sessions
  if (!sessions) return null
  for (const key of Object.keys(sessions)) {
    const device = sessions[key]?.config?.device
    if (typeof device === 'string') return device
  }
  return null
}

/** Read the *resolved* embedding dtype the loaded session actually used.
 *  Transformers.js' `selectDtype` stamps it onto each ONNX session as
 *  `session.config.dtype` (sibling of `.device`) — e.g. `q8` for the WASM
 *  default, `fp32` for WebGPU — so this is ground truth for the precision the
 *  vectors were produced under, not a config default. The RAG L2 index keys on
 *  it so a dtype change is a clean cache miss → rebuild (no mixed-precision
 *  read). Returns null if the internal shape isn't readable. */
function readActualDtype(pipe: unknown): string | null {
  const sessions = (pipe as PipelineLike)?.model?.sessions
  if (!sessions) return null
  for (const key of Object.keys(sessions)) {
    const dtype = sessions[key]?.config?.dtype
    if (typeof dtype === 'string') return dtype
  }
  return null
}

interface ExemplarEmbedding {
  route: Route
  prompt: string
  vector: Float32Array
}

interface PrecomputedManifestEntry {
  routeId: Route
  offset: number
  count: number
}

interface PrecomputedManifest {
  modelId: string
  pooling: 'mean' | 'cls' | 'none'
  normalize: boolean
  embeddingDim: number
  totalExemplars: number
  routes: PrecomputedManifestEntry[]
  generatedAt: string
}

const RECENT_SAMPLE_CAP = 50

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

function clampUnit(x: number): number {
  if (x < 0) return 0
  if (x > 1) return 1
  return x
}

function detectBackendLabel(): string {
  // Worker context has its own `navigator`. We're advisory rather than
  // authoritative — calling `requestAdapter()` here would cost an
  // async hop on every metrics fetch.
  if (typeof navigator !== 'undefined') {
    const n = navigator as Navigator & { gpu?: unknown }
    if (n.gpu) return 'webgpu (api detected)'
  }
  return 'wasm'
}

export interface WorkerEmbeddingRouter {
  /** @param deviceOverride forwarded from the `init` message — pins the
   *  ONNX execution provider (router-eval harness). Falls back to the
   *  config's `device` and then to the Transformers.js default.
   *  @param dtypeOverride forwarded from the `init` message — pins the
   *  embedding-weight precision. Falls back to the config's `dtype` and
   *  then to the Transformers.js device→dtype default. When the requested
   *  device is `webgpu` but WebGPU is unavailable, the worker loads WASM+q8
   *  regardless of this pin (mandatory fallback). */
  load(deviceOverride?: string | null, dtypeOverride?: string | null): Promise<void>
  /** Upgrade the loaded session from wasm+q8 to webgpu+fp32 in the background,
   *  swapping atomically once the fp32 session is ready (q8 keeps serving until
   *  then). Idempotent. Resolves — never rejects — even when it can't upgrade
   *  (no WebGPU / fp32 load failed): the embedder stays on q8 so callers
   *  degrade rather than break. */
  upgrade(): Promise<void>
  route(prompt: string, eligibleRoutes?: Route[]): Promise<WorkerRouteDecision>
  /** Embed a batch of texts with the loaded model, returning the vectors
   *  flattened row-major (`count * dim` floats). Reuses the same extractor
   *  the router uses; shared by document RAG (src/rag) so a second model
   *  copy isn't loaded. The model truncates input to ~256 tokens — chunks
   *  at/under that are embedded whole. */
  embed(texts: string[]): Promise<{ vectors: Float32Array; dim: number; count: number }>
  getMetrics(): WorkerMetricsSnapshot
}

export function createWorkerEmbeddingRouter(
  config: EmbeddingModelConfig = DEFAULT_EMBEDDING_MODEL,
  options: WorkerEmbeddingRouterOptions = {},
): WorkerEmbeddingRouter {
  const { onLoadProgress } = options
  const manifest = precomputedManifest as PrecomputedManifest
  let extractor: FeatureExtractor | null = null
  let exemplars: ExemplarEmbedding[] = []
  let loadPromise: Promise<void> | null = null
  let upgradePromise: Promise<void> | null = null
  // In-flight feature-extraction calls against the *current* `extractor`. The
  // hot-swap snapshots this set so it can wait for q8 calls to drain before
  // disposing the old session (a single-threaded swap is atomic, but disposing
  // a session mid-inference would crash an in-flight call).
  const liveCalls = new Set<Promise<unknown>>()

  // Dynamic Transformers.js import, loaded once and shared by the initial load
  // and the fp32 upgrade. Keeps the library out of the worker's static graph
  // until a pipeline is actually built.
  let txPromise: Promise<typeof import('@huggingface/transformers')> | null = null
  function loadTx(): Promise<typeof import('@huggingface/transformers')> {
    if (!txPromise) txPromise = import('@huggingface/transformers')
    return txPromise
  }

  // Build a feature-extraction pipeline for an explicit device/dtype. The
  // values are validated upstream (config union / dev-route allow-list); the
  // casts narrow the forwarded `string | undefined` to the pipeline's union.
  // Shared by `doLoad` and `doUpgrade`, so the fp32 download surfaces the same
  // dev-only `onLoadProgress` readout as the initial load.
  async function buildPipe(
    pipeDevice: string | undefined,
    pipeDtype: string | undefined,
  ): Promise<unknown> {
    const tx = await loadTx()
    return tx.pipeline('feature-extraction', config.embeddingModelId, {
      ...(pipeDevice ? { device: pipeDevice as EmbeddingModelConfig['device'] } : {}),
      ...(pipeDtype ? { dtype: pipeDtype as EmbeddingModelConfig['dtype'] } : {}),
      // Dev-only: `onLoadProgress` is undefined in production and tests.
      ...(onLoadProgress ? { progress_callback: onLoadProgress } : {}),
    })
  }

  const metrics: WorkerMetricsSnapshot = {
    modelLoadMs: null,
    backend: null,
    dtype: null,
    requestedDevice: null,
    requestedDtype: null,
    inferenceCount: 0,
    cumulativeInferenceMs: 0,
    recentSamplesMs: [],
    exemplarCount: 0,
    exemplarsPerRoute: {},
    modelId: config.embeddingModelId,
    precomputedModelId: manifest.modelId,
    precomputedGeneratedAt: manifest.generatedAt,
  }

  async function loadPrecomputedExemplars(): Promise<ExemplarEmbedding[]> {
    if (manifest.modelId !== config.embeddingModelId) {
      throw new Error(
        `Precomputed exemplars were generated for "${manifest.modelId}" but ` +
          `the runtime is configured for "${config.embeddingModelId}". ` +
          `Regenerate via \`pnpm gen:exemplars\`.`,
      )
    }
    if (manifest.pooling !== config.pooling || manifest.normalize !== config.normalize) {
      throw new Error(
        `Precomputed exemplars were generated with pooling=${manifest.pooling} ` +
          `normalize=${manifest.normalize} but the runtime is configured for ` +
          `pooling=${config.pooling} normalize=${config.normalize}. ` +
          `Regenerate via \`pnpm gen:exemplars\`.`,
      )
    }

    const resp = await fetch(precomputedBinUrl)
    if (!resp.ok) {
      throw new Error(`Failed to fetch precomputed exemplars (${resp.status} ${resp.statusText})`)
    }
    const buf = await resp.arrayBuffer()
    const expectedBytes = manifest.totalExemplars * manifest.embeddingDim * 4
    if (buf.byteLength !== expectedBytes) {
      throw new Error(
        `Precomputed binary length ${buf.byteLength} does not match manifest ` +
          `(${manifest.totalExemplars}×${manifest.embeddingDim}×4 = ${expectedBytes}). ` +
          `Regenerate via \`pnpm gen:exemplars\`.`,
      )
    }

    const sourceSets: readonly ExemplarSet[] = getExemplarSets()
    const sourceByRoute = new Map<Route, ExemplarSet>()
    for (const set of sourceSets) sourceByRoute.set(set.route, set)

    const out: ExemplarEmbedding[] = []
    const D = manifest.embeddingDim
    for (const entry of manifest.routes) {
      const source = sourceByRoute.get(entry.routeId)
      if (!source) {
        throw new Error(
          `Precomputed manifest names route "${entry.routeId}" but no source ` +
            `JSON for it exists. Regenerate via \`pnpm gen:exemplars\`.`,
        )
      }
      if (source.prompts.length !== entry.count) {
        throw new Error(
          `Source JSON for "${entry.routeId}" has ${source.prompts.length} ` +
            `prompts but the manifest expects ${entry.count}. Exemplar JSONs ` +
            `changed without regenerating — run \`pnpm gen:exemplars\`.`,
        )
      }
      for (let i = 0; i < entry.count; i++) {
        const byteOffset = (entry.offset + i * D) * 4
        const vector = new Float32Array(buf, byteOffset, D)
        out.push({
          route: entry.routeId,
          prompt: source.prompts[i],
          vector,
        })
      }
    }
    if (out.length !== manifest.totalExemplars) {
      throw new Error(
        `Loaded ${out.length} exemplars but manifest declares ` + `${manifest.totalExemplars}.`,
      )
    }
    return out
  }

  async function doLoad(
    deviceOverride?: string | null,
    dtypeOverride?: string | null,
  ): Promise<void> {
    const t0 = performance.now()
    const exemplarsPromise = loadPrecomputedExemplars()

    // `init` message override wins, then the config pin, then undefined
    // (Transformers.js default). Production pins `webgpu`+`fp32`; the
    // router-eval harness pins `wasm`+`q8` for its authoritative floor pass.
    const device = deviceOverride ?? config.device ?? undefined
    const dtype = dtypeOverride ?? config.dtype ?? undefined
    // `requested*` record the *intent* — they stay `webgpu`/`fp32` even when
    // the WASM fallback fires below, so a silent fallback is observable
    // (requested ≠ resolved `backend`/`dtype`).
    metrics.requestedDevice = device ?? null
    metrics.requestedDtype = dtype ?? null

    // Mandatory WASM+q8 fallback: WebGPU+fp32 is the production prize but is
    // only available where `navigator.gpu` resolves an adapter. When `webgpu`
    // is requested but unavailable, or the WebGPU pipeline throws, load
    // `wasm`+`q8` — exactly today's production behaviour, so a no-WebGPU
    // device is byte-for-byte unchanged. `extractor` is assigned only after a
    // pipeline resolves, so a fallback never leaves the embedder half-loaded;
    // if BOTH attempts throw, doLoad rejects (terminal init:error, as today).
    let pipe: unknown
    if (device === 'webgpu') {
      if (await webgpuUnavailable()) {
        pipe = await buildPipe('wasm', 'q8')
      } else {
        try {
          pipe = await buildPipe('webgpu', dtype)
        } catch {
          pipe = await buildPipe('wasm', 'q8')
        }
      }
    } else {
      pipe = await buildPipe(device, dtype)
    }
    const ext = pipe as unknown as FeatureExtractor

    extractor = ext
    // Prefer the *actual* execution provider stamped on the loaded ONNX
    // session (ground truth) over the advisory navigator label. If a device
    // was pinned but the session reports a different one, that is a silent
    // fallback — surface it verbatim so the caller's assertion fails loudly.
    metrics.backend = readActualDevice(pipe) ?? detectBackendLabel()
    metrics.dtype = readActualDtype(pipe)
    exemplars = await exemplarsPromise

    const perRoute: Partial<Record<Route, number>> = {}
    for (const ex of exemplars) {
      perRoute[ex.route] = (perRoute[ex.route] ?? 0) + 1
    }
    metrics.exemplarsPerRoute = perRoute
    metrics.exemplarCount = exemplars.length
    metrics.modelLoadMs = performance.now() - t0
  }

  function recordInference(ms: number): void {
    metrics.inferenceCount += 1
    metrics.cumulativeInferenceMs += ms
    metrics.recentSamplesMs.push(ms)
    if (metrics.recentSamplesMs.length > RECENT_SAMPLE_CAP) {
      metrics.recentSamplesMs.splice(0, metrics.recentSamplesMs.length - RECENT_SAMPLE_CAP)
    }
  }

  /** Run the current `extractor`, registering the call in `liveCalls` for the
   *  duration so the hot-swap can wait for q8 calls to drain before disposing
   *  the old session. Captures `extractor` locally: a swap that lands while
   *  this is in flight reassigns the module variable but never touches the pipe
   *  this call already holds. */
  async function runExtraction(
    input: string | string[],
  ): Promise<{ data: Float32Array; dims: number[] }> {
    const pipe = extractor as FeatureExtractor
    const call = pipe(input, { pooling: config.pooling, normalize: config.normalize })
    liveCalls.add(call)
    try {
      return await call
    } finally {
      liveCalls.delete(call)
    }
  }

  /** Load the webgpu+fp32 session in the background and atomically swap it in
   *  for the initial wasm+q8 one. q8 keeps serving routing + in-flight embeds
   *  throughout; only after the fp32 session is ready (and the snapshotted q8
   *  calls drain) is q8 disposed. Degrades to a no-op — keeping q8 — when
   *  WebGPU is unavailable or the fp32 load throws, so callers never break. */
  async function doUpgrade(): Promise<void> {
    if (!loadPromise) loadPromise = doLoad()
    await loadPromise

    // Already on the upgrade target (webgpu) — nothing to do.
    if (readActualDevice(extractor) === EMBEDDING_UPGRADE_DEVICE) return

    // No WebGPU here → there is no fp32 session to upgrade to. Stay on q8.
    if (await webgpuUnavailable()) return

    let fp32pipe: unknown
    try {
      fp32pipe = await buildPipe(EMBEDDING_UPGRADE_DEVICE, EMBEDDING_UPGRADE_DTYPE)
    } catch {
      // fp32 build failed (OOM, adapter loss, …). Keep serving on q8.
      return
    }

    // Atomic swap on the single-threaded loop: snapshot the q8 calls in flight
    // *now*, repoint `extractor` (new calls use fp32), then drain the snapshot
    // before disposing q8 so no in-flight call is torn down mid-inference.
    const oldPipe = extractor
    const draining = Promise.allSettled([...liveCalls])
    extractor = fp32pipe as unknown as FeatureExtractor
    metrics.backend = readActualDevice(fp32pipe) ?? detectBackendLabel()
    metrics.dtype = readActualDtype(fp32pipe)
    metrics.requestedDevice = EMBEDDING_UPGRADE_DEVICE
    metrics.requestedDtype = EMBEDDING_UPGRADE_DTYPE
    await draining
    try {
      await (oldPipe as unknown as { dispose?: () => unknown }).dispose?.()
    } catch {
      // Best-effort: a failed dispose just leaves the old session for GC.
    }
  }

  return {
    load(deviceOverride?: string | null, dtypeOverride?: string | null): Promise<void> {
      if (!loadPromise) loadPromise = doLoad(deviceOverride, dtypeOverride)
      return loadPromise
    },

    upgrade(): Promise<void> {
      if (!upgradePromise) upgradePromise = doUpgrade()
      return upgradePromise
    },

    async route(prompt: string, eligibleRoutes?: Route[]): Promise<WorkerRouteDecision> {
      if (!extractor || exemplars.length === 0) {
        throw new Error('WorkerEmbeddingRouter.route called before load() resolved')
      }
      const t0 = performance.now()
      const out = await runExtraction(prompt)
      const inferenceMs = performance.now() - t0
      recordInference(inferenceMs)

      const eligibleSet =
        eligibleRoutes && eligibleRoutes.length > 0 ? new Set(eligibleRoutes) : null

      const vec = out.data
      let bestIdx = -1
      let bestSim = -Infinity
      for (let i = 0; i < exemplars.length; i++) {
        if (eligibleSet && !eligibleSet.has(exemplars[i].route)) continue
        const sim = cosineSimilarity(vec, exemplars[i].vector)
        if (sim > bestSim) {
          bestSim = sim
          bestIdx = i
        }
      }

      if (bestIdx < 0 || bestSim < config.minSimilarity) {
        return {
          route: 'text-general',
          confidence: clampUnit(bestSim),
          path: 'fallback',
          matched: bestIdx >= 0 ? exemplars[bestIdx].prompt : null,
          inferenceMs,
        }
      }
      const winner = exemplars[bestIdx]
      return {
        route: winner.route,
        confidence: clampUnit(bestSim),
        path: 'embedding',
        matched: winner.prompt,
        inferenceMs,
      }
    },

    async embed(texts: string[]): Promise<{ vectors: Float32Array; dim: number; count: number }> {
      if (!extractor) {
        throw new Error('WorkerEmbeddingRouter.embed called before load() resolved')
      }
      if (texts.length === 0) {
        return { vectors: new Float32Array(0), dim: 0, count: 0 }
      }
      const t0 = performance.now()
      const out = await runExtraction(texts)
      recordInference(performance.now() - t0)
      const [count, dim] = out.dims as [number, number]
      // Copy into a standalone buffer so it can be transferred to the main
      // thread without detaching any buffer Transformers.js still references.
      const vectors = out.data.slice()
      return { vectors, dim, count }
    },

    getMetrics(): WorkerMetricsSnapshot {
      return {
        ...metrics,
        recentSamplesMs: metrics.recentSamplesMs.slice(),
        exemplarsPerRoute: { ...metrics.exemplarsPerRoute },
      }
    },
  }
}
