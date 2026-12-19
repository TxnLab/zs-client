// Unit tests for the worker-side inference core's load path — specifically the
// WebGPU+fp32 → WASM+q8 fallback ladder and the device/dtype plumbing added for
// the production WebGPU switch. The exemplar-loading machinery and the
// Transformers.js `pipeline()` are mocked so the tests isolate `doLoad`'s
// device-negotiation decision (which `@huggingface/transformers` import args it
// passes, and how it reads the resolved provider back).
//
// The real end-to-end load (real ORT, real model fetch, real navigator.gpu) is
// exercised in the browser via /dev/router — see the proxy test's header note.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Shared mock state. Hoisted (alongside the `vi.mock` factories) so the
// factories can close over it without tripping Vitest's "no top-level variables
// in a hoisted factory" rule.
//
// Tiny self-consistent exemplar fixture: 1 route, 1 prompt, dim 4 → a 16-byte
// precomputed binary. Keeps `loadPrecomputedExemplars`'s manifest/size guards
// satisfied without touching the real artefacts.
const h = vi.hoisted(() => {
  const DIM = 4
  return {
    DIM,
    MANIFEST: {
      modelId: 'Xenova/all-MiniLM-L6-v2',
      pooling: 'mean',
      normalize: true,
      embeddingDim: DIM,
      totalExemplars: 1,
      routes: [{ routeId: 'text-general', offset: 0, count: 1 }],
      generatedAt: '2026-06-24T00:00:00Z',
    },
    // Records every `pipeline()` invocation so a test can assert which
    // device/dtype the load negotiated.
    pipelineCalls: [] as Array<{ device?: string; dtype?: string }>,
    state: { failWebgpuOnce: false },
  }
})

vi.mock('../exemplars/precomputed.json', () => ({ default: h.MANIFEST }))
vi.mock('../exemplars/precomputed.bin?url', () => ({ default: 'blob:precomputed' }))
vi.mock('../exemplars/index.ts', () => ({
  getExemplarSets: () => [{ route: 'text-general', prompts: ['hello'] }],
  getExemplarSetHash: () => 'test-hash',
}))

// Fabricate a pipeline whose ONNX session reports back the device/dtype it was
// asked for — so `readActualDevice` / `readActualDtype` resolve to the
// requested values (happy path), and a silent fallback is visible as
// resolved ≠ requested.
vi.mock('@huggingface/transformers', () => {
  const makePipe = (device: string, dtype: string) => {
    const fn = ((_text: unknown, _opts: unknown) =>
      Promise.resolve({ data: new Float32Array(h.DIM), dims: [1, h.DIM] })) as unknown as {
      model: { sessions: Record<string, { config: { device: string; dtype: string } }> }
    }
    fn.model = { sessions: { model: { config: { device, dtype } } } }
    return fn
  }
  return {
    pipeline: vi.fn((_task: string, _model: string, opts: { device?: string; dtype?: string }) => {
      h.pipelineCalls.push({ device: opts.device, dtype: opts.dtype })
      if (h.state.failWebgpuOnce && opts.device === 'webgpu') {
        h.state.failWebgpuOnce = false
        return Promise.reject(new Error('WebGPU adapter lost'))
      }
      // Mirror what ORT resolves to: the requested device/dtype, defaulting
      // to the browser default (wasm→q8) when unpinned.
      return Promise.resolve(makePipe(opts.device ?? 'wasm', opts.dtype ?? 'q8'))
    }),
  }
})

import { createWorkerEmbeddingRouter } from './inference.ts'
import { DEFAULT_EMBEDDING_MODEL, type EmbeddingModelConfig } from '../config/model.config.ts'

function setGpu(value: { requestAdapter: () => Promise<unknown> } | undefined): void {
  Object.defineProperty(navigator, 'gpu', { value, configurable: true, writable: true })
}

function configWith(over: Partial<EmbeddingModelConfig>): EmbeddingModelConfig {
  return { ...DEFAULT_EMBEDDING_MODEL, ...over }
}

beforeEach(() => {
  h.pipelineCalls.length = 0
  h.state.failWebgpuOnce = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => new ArrayBuffer(h.MANIFEST.totalExemplars * h.DIM * 4),
    })),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  setGpu(undefined)
})

describe('worker inference — WebGPU+fp32 load with WASM-q8 fallback', () => {
  it('loads WebGPU+fp32 when an adapter is available', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter(configWith({ device: 'webgpu', dtype: 'fp32' }))
    await router.load()
    const m = router.getMetrics()

    expect(h.pipelineCalls).toEqual([{ device: 'webgpu', dtype: 'fp32' }])
    expect(m.backend).toBe('webgpu')
    expect(m.dtype).toBe('fp32')
    expect(m.requestedDevice).toBe('webgpu')
    expect(m.requestedDtype).toBe('fp32')
  })

  it('falls back to WASM+q8 when navigator.gpu is absent', async () => {
    setGpu(undefined)
    const router = createWorkerEmbeddingRouter(configWith({ device: 'webgpu', dtype: 'fp32' }))
    await router.load()
    const m = router.getMetrics()

    // No doomed WebGPU pipeline is constructed — straight to the fallback.
    expect(h.pipelineCalls).toEqual([{ device: 'wasm', dtype: 'q8' }])
    expect(m.backend).toBe('wasm')
    expect(m.dtype).toBe('q8')
    // Intent is preserved so the silent fallback stays observable.
    expect(m.requestedDevice).toBe('webgpu')
    expect(m.requestedDtype).toBe('fp32')
  })

  it('falls back to WASM+q8 when the adapter is null', async () => {
    setGpu({ requestAdapter: async () => null })
    const router = createWorkerEmbeddingRouter(configWith({ device: 'webgpu', dtype: 'fp32' }))
    await router.load()

    expect(h.pipelineCalls).toEqual([{ device: 'wasm', dtype: 'q8' }])
    expect(router.getMetrics().backend).toBe('wasm')
  })

  it('falls back to WASM+q8 when the WebGPU pipeline throws', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    h.state.failWebgpuOnce = true
    const router = createWorkerEmbeddingRouter(configWith({ device: 'webgpu', dtype: 'fp32' }))
    await router.load()
    const m = router.getMetrics()

    // First the WebGPU attempt (throws), then the WASM+q8 fallback.
    expect(h.pipelineCalls).toEqual([
      { device: 'webgpu', dtype: 'fp32' },
      { device: 'wasm', dtype: 'q8' },
    ])
    expect(m.backend).toBe('wasm')
    expect(m.dtype).toBe('q8')
    expect(m.requestedDevice).toBe('webgpu')
  })

  it('honours an explicit WASM pin without attempting a fallback (eval floor pass)', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter(configWith({ device: 'wasm', dtype: 'q8' }))
    await router.load()
    const m = router.getMetrics()

    expect(h.pipelineCalls).toEqual([{ device: 'wasm', dtype: 'q8' }])
    expect(m.backend).toBe('wasm')
    expect(m.dtype).toBe('q8')
    expect(m.requestedDevice).toBe('wasm')
    expect(m.requestedDtype).toBe('q8')
  })

  it('forwards the init-message override ahead of the config pin', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter(configWith({ device: 'webgpu', dtype: 'fp32' }))
    // Override pins WASM+q8 (mirrors the router-eval harness path).
    await router.load('wasm', 'q8')

    expect(h.pipelineCalls).toEqual([{ device: 'wasm', dtype: 'q8' }])
    expect(router.getMetrics().requestedDevice).toBe('wasm')
  })
})

// The lazy q8→fp32 upgrade: production starts the shared embedder on the cheap
// wasm+q8 default (see DEFAULT_EMBEDDING_MODEL) and only moves to webgpu+fp32
// when document RAG needs the precision. These cover the hot-swap, its
// idempotency, and the degrade-to-q8 paths. The default config is wasm+q8, so
// `createWorkerEmbeddingRouter()` with no override mirrors production.
describe('worker inference — lazy q8→fp32 upgrade hot-swap', () => {
  it('upgrades the default wasm+q8 session to webgpu+fp32 when an adapter is available', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter()
    await router.load()
    expect(router.getMetrics().dtype).toBe('q8')

    await router.upgrade()
    const m = router.getMetrics()
    expect(h.pipelineCalls).toEqual([
      { device: 'wasm', dtype: 'q8' },
      { device: 'webgpu', dtype: 'fp32' },
    ])
    expect(m.backend).toBe('webgpu')
    expect(m.dtype).toBe('fp32')
    expect(m.requestedDevice).toBe('webgpu')
    expect(m.requestedDtype).toBe('fp32')
  })

  it('serves fp32 embeds after the swap', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter()
    await router.load()
    await router.upgrade()

    const { count, dim } = await router.embed(['hello'])
    expect(count).toBe(1)
    expect(dim).toBe(h.DIM)
    expect(router.getMetrics().dtype).toBe('fp32')
  })

  it('is a no-op (stays wasm+q8) when WebGPU is unavailable', async () => {
    setGpu(undefined)
    const router = createWorkerEmbeddingRouter()
    await router.load()
    await router.upgrade()
    const m = router.getMetrics()

    // No webgpu pipeline is constructed — there is nothing to upgrade to.
    expect(h.pipelineCalls).toEqual([{ device: 'wasm', dtype: 'q8' }])
    expect(m.backend).toBe('wasm')
    expect(m.dtype).toBe('q8')
  })

  it('degrades to wasm+q8 when the fp32 load throws', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter()
    await router.load()
    h.state.failWebgpuOnce = true

    await router.upgrade()
    const m = router.getMetrics()
    // The webgpu+fp32 attempt is made and throws; the session stays on q8.
    expect(h.pipelineCalls).toEqual([
      { device: 'wasm', dtype: 'q8' },
      { device: 'webgpu', dtype: 'fp32' },
    ])
    expect(m.backend).toBe('wasm')
    expect(m.dtype).toBe('q8')
  })

  it('is idempotent — a second upgrade() does not rebuild the fp32 session', async () => {
    setGpu({ requestAdapter: async () => ({}) })
    const router = createWorkerEmbeddingRouter()
    await router.load()
    await router.upgrade()
    await router.upgrade()

    const webgpuCalls = h.pipelineCalls.filter((c) => c.device === 'webgpu')
    expect(webgpuCalls).toHaveLength(1)
  })
})
