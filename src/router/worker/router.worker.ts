// Dedicated Web Worker that owns the embedding-router inference path.
//
// Spawned by `EmbeddingRouter` (main thread) via Vite's `?worker` import
// (see `../embedding-router.ts`). Once spawned, the worker:
//
//   1. On `init`: lazy-loads Transformers.js + ONNX Runtime, fetches the
//      precomputed exemplar binary, maps it into per-route Float32Array
//      views, and signals readiness via `init:ready`.
//   2. On `route`: runs feature extraction + cosine-similarity nearest-
//      exemplar selection, returns the decision via `route:result`.
//   3. On `metrics`: returns a snapshot of internal counters via
//      `metrics:result`.
//
// All inference state lives inside this worker — the main thread never
// imports `@huggingface/transformers` after this change, so the library
// is tree-shaken out of the main chunk into the worker's own bundle.

import { createWorkerEmbeddingRouter, type LoadProgressCallback } from './inference.ts'
import type { WorkerInboundMessage, WorkerOutboundMessage } from './protocol.ts'

function post(msg: WorkerOutboundMessage, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(msg, transfer ?? [])
}

// Dev-only model-download observability. The fp32 model is a ~90 MB first-load;
// under `import.meta.env.DEV` we wire the embedder's `progress_callback` to
// console-log per-file byte progress and broadcast a `load:progress` message so
// /dev/router can render a download readout. The literal `import.meta.env.DEV`
// guard makes this whole block dead-code-eliminate from production builds.
const onLoadProgress: LoadProgressCallback | undefined = import.meta.env.DEV
  ? (ev) => {
      if (ev.status === 'progress' && typeof ev.loaded === 'number') {
        const total = ev.total ?? 0
        const pct = total > 0 ? ` (${((ev.loaded / total) * 100).toFixed(1)}%)` : ''
        console.log(`[embedder] downloading ${ev.file ?? '?'}: ${ev.loaded}/${total} bytes${pct}`)
      } else if (ev.status === 'done') {
        console.log(`[embedder] downloaded ${ev.file ?? '?'}`)
      }
      post({
        type: 'load:progress',
        status: ev.status === 'done' ? 'done' : 'progress',
        file: ev.file,
        loaded: ev.loaded,
        total: ev.total,
      })
    }
  : undefined

const router = createWorkerEmbeddingRouter(undefined, { onLoadProgress })

function toErrorPayload(err: unknown): { name: string; message: string } {
  if (err instanceof Error) {
    return { name: err.name, message: err.message }
  }
  return { name: 'UnknownError', message: String(err) }
}

self.addEventListener('message', (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data
  switch (msg.type) {
    case 'init': {
      router
        .load(msg.device ?? null, msg.dtype ?? null)
        .then(() => {
          post({
            type: 'init:ready',
            requestId: msg.requestId,
            metrics: router.getMetrics(),
          })
        })
        .catch((err: unknown) => {
          post({
            type: 'init:error',
            requestId: msg.requestId,
            error: toErrorPayload(err),
          })
        })
      return
    }
    case 'route': {
      // The load() promise is idempotent; routing before init completes
      // queues behind it transparently.
      const eligibleRoutes = msg.eligibleRoutes ?? undefined
      router
        .load()
        .then(() => router.route(msg.prompt, eligibleRoutes))
        .then((decision) => {
          post({
            type: 'route:result',
            requestId: msg.requestId,
            decision,
            metrics: router.getMetrics(),
          })
        })
        .catch((err: unknown) => {
          post({
            type: 'route:error',
            requestId: msg.requestId,
            error: toErrorPayload(err),
          })
        })
      return
    }
    case 'upgrade': {
      // Document RAG asks for fp32 on the first qualifying document. upgrade()
      // is idempotent and resolves even when it can't upgrade (no WebGPU / fp32
      // load failed) — the reply's metrics report the resulting precision so
      // the proxy keys the RAG index on what actually loaded.
      router
        .upgrade()
        .then(() => {
          post({
            type: 'upgrade:ready',
            requestId: msg.requestId,
            metrics: router.getMetrics(),
          })
        })
        .catch((err: unknown) => {
          post({
            type: 'upgrade:error',
            requestId: msg.requestId,
            error: toErrorPayload(err),
          })
        })
      return
    }
    case 'embed': {
      // Shared embedder path for document RAG (src/rag). load() is
      // idempotent; embedding before init completes queues behind it.
      router
        .load()
        .then(() => router.embed(msg.texts))
        .then(({ vectors, dim, count }) => {
          post(
            {
              type: 'embed:result',
              requestId: msg.requestId,
              vectors,
              dim,
              count,
            },
            [vectors.buffer],
          )
        })
        .catch((err: unknown) => {
          post({
            type: 'embed:error',
            requestId: msg.requestId,
            error: toErrorPayload(err),
          })
        })
      return
    }
    case 'metrics': {
      post({
        type: 'metrics:result',
        requestId: msg.requestId,
        metrics: router.getMetrics(),
      })
      return
    }
  }
})
