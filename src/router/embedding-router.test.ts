// Unit tests for the main-thread EmbeddingRouter proxy. These exercise
// the message-protocol routing, init-failure fallback, ensureWarm
// idempotency, concurrent-requestId correctness, and termination
// semantics — all without spawning a real Web Worker. A `FakeWorker`
// simulates message exchanges synchronously via queueMicrotask so the
// proxy's pending-map and metrics machinery can be observed in
// isolation.
//
// The real Web-Worker integration is exercised in the browser via
// /dev/router; the round-trip math (Node-vs-browser ORT drift) is
// covered by `src/router/exemplars/precomputed-roundtrip.test.ts`.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { CompositeRouter } from './router'
import { EmbeddingRouter } from './embedding-router'
import type { WorkerInboundMessage, WorkerOutboundMessage } from './worker/protocol'

// `?worker` import in the proxy module resolves to a Worker constructor
// at runtime; under Vitest+jsdom the import resolves but instantiating
// the worker would fail. Tests always supply `createWorker`, so the
// default constructor is never reached. Stub the module just in case
// Vitest's resolver doesn't short-circuit.
vi.mock('./worker/router.worker.ts?worker', () => ({
  default: class FailIfInstantiatedWorker {
    constructor() {
      throw new Error('default ?worker constructor should not run in tests')
    }
  },
}))

class FakeWorker implements Partial<Worker> {
  private listeners: Record<string, EventListener[]> = {}
  /** Hook tests inject to script worker responses. Called for every
   *  inbound message; the implementation calls `respond` synchronously
   *  or via queueMicrotask. */
  public onInbound:
    | ((msg: WorkerInboundMessage, respond: (out: WorkerOutboundMessage) => void) => void)
    | null = null
  public terminated = false
  public received: WorkerInboundMessage[] = []

  postMessage(msg: WorkerInboundMessage): void {
    this.received.push(msg)
    if (this.onInbound) {
      const respond = (out: WorkerOutboundMessage) => {
        queueMicrotask(() => this.emit('message', { data: out } as MessageEvent))
      }
      this.onInbound(msg, respond)
    }
  }

  addEventListener(type: string, listener: EventListener): void {
    if (!this.listeners[type]) this.listeners[type] = []
    this.listeners[type].push(listener)
  }

  removeEventListener(type: string, listener: EventListener): void {
    const arr = this.listeners[type]
    if (!arr) return
    this.listeners[type] = arr.filter((l) => l !== listener)
  }

  terminate(): void {
    this.terminated = true
  }

  /** Dispatch an event to all listeners — used to simulate worker
   *  errors that arrive outside the message-response loop. */
  emit(type: string, event: Event | MessageEvent): void {
    for (const l of this.listeners[type] ?? []) l(event as Event)
  }
}

function readyMetrics(
  overrides: Partial<{
    modelLoadMs: number
    backend: string
    dtype: string
    inferenceCount: number
    exemplarCount: number
  }> = {},
) {
  return {
    modelLoadMs: overrides.modelLoadMs ?? 100,
    backend: overrides.backend ?? 'webgpu (api detected)',
    dtype: overrides.dtype ?? 'fp32',
    inferenceCount: overrides.inferenceCount ?? 0,
    cumulativeInferenceMs: 0,
    recentSamplesMs: [],
    exemplarCount: overrides.exemplarCount ?? 165,
    exemplarsPerRoute: { 'text-general': 30 } as Record<string, number>,
    modelId: 'Xenova/all-MiniLM-L6-v2',
    precomputedModelId: 'Xenova/all-MiniLM-L6-v2',
    precomputedGeneratedAt: '2026-05-20T00:00:00Z',
  }
}

function newProxy() {
  const worker = new FakeWorker()
  const onWorkerInitFailed = vi.fn()
  const router = new EmbeddingRouter({
    createWorker: () => worker as unknown as Worker,
    onWorkerInitFailed,
  })
  return { worker, router, onWorkerInitFailed }
}

describe('EmbeddingRouter (proxy) — worker protocol', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  it('ensureWarm() is idempotent — concurrent callers share one init promise', async () => {
    const { worker, router } = newProxy()
    let initRequests = 0
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        initRequests += 1
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics(),
        })
      }
    }
    const a = router.ensureWarm()
    const b = router.ensureWarm()
    expect(a).toBe(b)
    await a
    await router.ensureWarm() // After ready
    expect(initRequests).toBe(1)
    expect(router.getMetrics().workerReady).toBe(true)
  })

  it('route() returns a decision keyed to its own requestId — concurrent calls do not collide', async () => {
    const { worker, router } = newProxy()
    // Deferred respond queue: capture route messages as they arrive and
    // flush them in REVERSE order to maximise the chance of a
    // cross-resolve if the pending map were misindexed.
    const deferredRoutes: Array<() => void> = []
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics(),
        })
        return
      }
      if (msg.type === 'route') {
        const prompt = msg.prompt
        const route =
          prompt === 'A' ? 'text-code' : prompt === 'B' ? 'text-reasoning' : 'text-general'
        const reqId = msg.requestId
        deferredRoutes.push(() =>
          respond({
            type: 'route:result',
            requestId: reqId,
            decision: {
              route: route as 'text-code' | 'text-reasoning' | 'text-general',
              confidence: 0.8,
              path: 'embedding',
              matched: `match-for-${prompt}`,
              inferenceMs: 5,
            },
            metrics: readyMetrics(),
          }),
        )
      }
    }
    // Pre-warm so the route calls don't wait on init.
    await router.ensureWarm()
    const pA = router.route('A', {})
    const pB = router.route('B', {})
    const pC = router.route('C', {})
    // Yield once so the proxy actually posts the route messages
    // (route() awaits ensureWarm() before postMessage; that await is
    // already-resolved but still defers to a microtask).
    await Promise.resolve()
    expect(deferredRoutes).toHaveLength(3)
    while (deferredRoutes.length > 0) {
      const fn = deferredRoutes.pop()!
      fn()
    }
    const [a, b, c] = await Promise.all([pA, pB, pC])
    expect(a.route).toBe('text-code')
    expect(a.matched).toBe('match-for-A')
    expect(b.route).toBe('text-reasoning')
    expect(b.matched).toBe('match-for-B')
    expect(c.route).toBe('text-general')
    expect(c.matched).toBe('match-for-C')
  })

  it('falls back to manual-mode dispatch on init failure and fires the journal event once', async () => {
    const { worker, router, onWorkerInitFailed } = newProxy()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:error',
          requestId: msg.requestId,
          error: { name: 'OnnxLoadError', message: 'WASM bind failed' },
        })
      }
    }
    // ensureWarm() rejects so callers can observe the failure …
    await expect(router.ensureWarm()).rejects.toThrow(/WASM bind failed/)
    // … and the journal hook fired exactly once.
    expect(onWorkerInitFailed).toHaveBeenCalledTimes(1)
    expect(onWorkerInitFailed.mock.calls[0][0]).toBeInstanceOf(Error)

    // Subsequent route() calls degrade to the fallback decision —
    // listener seam falls back to the persisted-pair binding.
    const decision = await router.route('whatever', {})
    expect(decision.path).toBe('fallback')
    expect(decision.route).toBe('text-general')
    expect(router.getMetrics().workerInitError).toMatch(/WASM bind failed/)
    // No further onWorkerInitFailed calls on subsequent routes.
    expect(onWorkerInitFailed).toHaveBeenCalledTimes(1)
  })

  it('terminate() stops the worker and a fresh init succeeds afterwards', async () => {
    const { worker, router } = newProxy()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics(),
        })
      }
    }
    await router.ensureWarm()
    expect(router.getMetrics().workerReady).toBe(true)
    router.terminate()
    expect(worker.terminated).toBe(true)
    expect(router.getMetrics().workerReady).toBe(false)

    // After termination the proxy can be re-initialised with a fresh
    // worker — simulate the singleton-replacement path
    // (terminateCompositeRouter() drops the singleton; the next
    // getCompositeRouter() creates a new EmbeddingRouter, which is what
    // we model here by constructing a second proxy).
    const { worker: w2, router: r2 } = newProxy()
    w2.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics({ modelLoadMs: 50 }),
        })
      }
    }
    await r2.ensureWarm()
    expect(r2.getMetrics().workerReady).toBe(true)
    expect(r2.getMetrics().modelLoadMs).toBe(50)
  })

  it('records postMessage RTT samples on route() but not on init', async () => {
    const { worker, router } = newProxy()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics(),
        })
        return
      }
      if (msg.type === 'route') {
        respond({
          type: 'route:result',
          requestId: msg.requestId,
          decision: {
            route: 'text-general',
            confidence: 0.7,
            path: 'embedding',
            matched: 'hi',
            inferenceMs: 4,
          },
          metrics: readyMetrics({ inferenceCount: 1 }),
        })
      }
    }
    await router.ensureWarm()
    expect(router.getMetrics().postMessageRttCount).toBe(0)
    await router.route('hi', {})
    await router.route('there', {})
    const m = router.getMetrics()
    expect(m.postMessageRttCount).toBe(2)
    expect(m.postMessageRttRecentMs).toHaveLength(2)
    for (const sample of m.postMessageRttRecentMs) {
      expect(sample).toBeGreaterThanOrEqual(0)
    }
  })

  it('resolvedDtype() warms the worker and returns the session dtype', async () => {
    const { worker, router } = newProxy()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics({ dtype: 'q8' }),
        })
      }
    }
    // Pre-warm the metric is null; resolvedDtype() warms then reads it back.
    expect(router.getMetrics().dtype).toBeNull()
    expect(await router.resolvedDtype()).toBe('q8')
    expect(router.getMetrics().dtype).toBe('q8')
  })

  it('upgrade() warms, sends one upgrade message, and folds in the fp32 metrics', async () => {
    const { worker, router } = newProxy()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics({ dtype: 'q8', backend: 'wasm' }),
        })
      } else if (msg.type === 'upgrade') {
        respond({
          type: 'upgrade:ready',
          requestId: msg.requestId,
          metrics: readyMetrics({ dtype: 'fp32', backend: 'webgpu' }),
        })
      }
    }
    await router.ensureWarm()
    expect(router.getMetrics().dtype).toBe('q8')

    await router.upgrade()
    expect(router.getMetrics().dtype).toBe('fp32')
    expect(router.getMetrics().backend).toBe('webgpu')

    // Idempotent: a second call sends no further upgrade message.
    await router.upgrade()
    expect(worker.received.filter((m) => m.type === 'upgrade')).toHaveLength(1)
  })

  it('upgrade() stays on q8 (resolves, never rejects) when the worker reports an error', async () => {
    const { worker, router } = newProxy()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics({ dtype: 'q8', backend: 'wasm' }),
        })
      } else if (msg.type === 'upgrade') {
        respond({
          type: 'upgrade:error',
          requestId: msg.requestId,
          error: { name: 'X', message: 'fp32 load failed' },
        })
      }
    }
    await router.ensureWarm()
    await expect(router.upgrade()).resolves.toBeUndefined()
    // Degraded — the embedder stays on q8 so RAG keys its index `…:q8`.
    expect(router.getMetrics().dtype).toBe('q8')
  })
})

describe('EmbeddingRouter (proxy) — sticky fp32 boot', () => {
  // Transformers.js caches the fp32 weights at `…/onnx/model.onnx` (q8 is
  // `…/onnx/model_quantized.onnx`). Stub Cache Storage to report the fp32 file
  // present or absent.
  function stubFp32Cached(present: boolean): ReturnType<typeof vi.fn> {
    const open = vi.fn(async () => ({
      keys: async () =>
        present
          ? [
              {
                url: 'https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model.onnx',
              } as Request,
            ]
          : [],
    }))
    vi.stubGlobal('caches', { open })
    return open
  }

  function stickyProxy(metrics: { dtype: string; backend: string }) {
    const worker = new FakeWorker()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({ type: 'init:ready', requestId: msg.requestId, metrics: readyMetrics(metrics) })
      }
    }
    const router = new EmbeddingRouter({
      createWorker: () => worker as unknown as Worker,
      onWorkerInitFailed: vi.fn(),
      stickyFp32: true,
    })
    return { worker, router }
  }

  beforeEach(() => vi.useRealTimers())
  afterEach(() => vi.unstubAllGlobals())

  it('boots straight onto webgpu+fp32 when the device already has fp32 cached', async () => {
    stubFp32Cached(true)
    const { worker, router } = stickyProxy({ dtype: 'fp32', backend: 'webgpu' })
    await router.ensureWarm()

    const init = worker.received.find((m) => m.type === 'init')
    expect(init).toMatchObject({ device: 'webgpu', dtype: 'fp32' })
    expect(router.getMetrics().dtype).toBe('fp32')
  })

  it('boots q8-first when fp32 is not cached', async () => {
    stubFp32Cached(false)
    const { worker, router } = stickyProxy({ dtype: 'q8', backend: 'wasm' })
    await router.ensureWarm()

    const init = worker.received.find((m) => m.type === 'init')
    expect(init).toMatchObject({ device: 'wasm', dtype: 'q8' })
  })

  it('does not probe the cache at all when stickyFp32 is off (eval/test default)', async () => {
    const open = stubFp32Cached(true)
    const worker = new FakeWorker()
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:ready',
          requestId: msg.requestId,
          metrics: readyMetrics({ dtype: 'q8', backend: 'wasm' }),
        })
      }
    }
    // No stickyFp32 → honours the config pin (wasm+q8) and never touches caches.
    const router = new EmbeddingRouter({
      createWorker: () => worker as unknown as Worker,
      onWorkerInitFailed: vi.fn(),
    })
    await router.ensureWarm()

    expect(open).not.toHaveBeenCalled()
    const init = worker.received.find((m) => m.type === 'init')
    expect(init).toMatchObject({ device: 'wasm', dtype: 'q8' })
  })

  it('degrades to q8-first when the cache probe throws', async () => {
    vi.stubGlobal('caches', {
      open: vi.fn(async () => {
        throw new Error('Cache Storage unavailable')
      }),
    })
    const { worker, router } = stickyProxy({ dtype: 'q8', backend: 'wasm' })
    await router.ensureWarm()

    const init = worker.received.find((m) => m.type === 'init')
    expect(init).toMatchObject({ device: 'wasm', dtype: 'q8' })
  })
})

describe('CompositeRouter — heuristic short-circuit avoids the worker', () => {
  it('heuristic hits never cross the postMessage boundary', async () => {
    const worker = new FakeWorker()
    const onWorkerInitFailed = vi.fn()
    // Worker fails any init attempt — proves the test path didn't go
    // anywhere near it.
    worker.onInbound = (msg, respond) => {
      if (msg.type === 'init') {
        respond({
          type: 'init:error',
          requestId: msg.requestId,
          error: { name: 'X', message: 'must not init' },
        })
      }
    }
    const embedding = new EmbeddingRouter({
      createWorker: () => worker as unknown as Worker,
      onWorkerInitFailed,
    })
    const composite = new CompositeRouter({ embedding })
    // "Draw me a sunset" hits the heuristic standalone-image-gen rule.
    const d = await composite.route('Draw me a sunset over the ocean.', {})
    expect(d.path).toBe('heuristic')
    expect(d.route).toBe('image-generation-new')
    expect(worker.received).toHaveLength(0)
    expect(onWorkerInitFailed).not.toHaveBeenCalled()
    expect(embedding.getMetrics().workerReady).toBe(false)
  })
})
