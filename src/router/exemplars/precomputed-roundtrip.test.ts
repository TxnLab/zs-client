// @vitest-environment node
//
// Round-trip vector identity for the precomputed exemplar binary.
//
// Re-embeds a sample of exemplars via the same Transformers.js model the
// precompute script uses, and asserts cosine similarity to the precomputed
// vectors exceeds a tight threshold. We can't bit-compare because ORT-Node
// and ORT-Web both target float32 and the precompute script's execution
// provider differs subtly between runs on different hardware (and from the
// browser's WASM/WebGPU path) — sub-epsilon drift is expected. A cosine of
// > 0.999 is what the precompute is meant to guarantee: vectors generated
// at build time are functionally identical to vectors the live model would
// produce, so nearest-exemplar decisions don't drift either.
//
// Slow: loads the embedding model at test time. We sample a few prompts
// per route rather than all 165 to keep the test under ~30 s on dev
// hardware while still covering every route slice.

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_EMBEDDING_MODEL } from '../config/model.config.ts'
import type { Route } from '../config/routes.ts'
import precomputedManifest from './precomputed.json' with { type: 'json' }
import { getExemplarSets } from './index.ts'

interface ManifestEntry {
  routeId: Route
  offset: number
  count: number
}

interface Manifest {
  modelId: string
  pooling: 'mean' | 'cls' | 'none'
  normalize: boolean
  embeddingDim: number
  totalExemplars: number
  routes: ManifestEntry[]
  generatedAt: string
}

type FeatureExtractor = (
  text: string | string[],
  options: { pooling: 'mean' | 'cls' | 'none'; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>

const __dirname = dirname(fileURLToPath(import.meta.url))
const BIN_PATH = join(__dirname, 'precomputed.bin')

const COSINE_THRESHOLD = 0.999

function cosine(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

// The model is fetched from HuggingFace's CDN at test time. When the runner
// has no network (CI sandboxes, offline dev) the download fails with a
// connectivity error — that must skip the test, not fail the suite, since the
// round-trip guarantee can't be gated on a third-party CDN being reachable.
// Any other failure (a real model/pooling regression) must still throw.
function isNetworkError(err: unknown): boolean {
  const codes = ['UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN']
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    const code = (e as { code?: string }).code
    if ((code && codes.includes(code)) || /fetch failed|getaddrinfo|network/i.test(e.message)) {
      return true
    }
  }
  return false
}

describe('precomputed exemplar vector identity (round-trip)', () => {
  let extractor: FeatureExtractor | null = null
  let packed: Float32Array | null = null
  let skipReason: string | null = null
  const manifest = precomputedManifest as Manifest

  beforeAll(async () => {
    const bytes = await readFile(BIN_PATH)
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    packed = new Float32Array(ab)

    try {
      const tx = await import('@huggingface/transformers')
      extractor = (await tx.pipeline(
        'feature-extraction',
        DEFAULT_EMBEDDING_MODEL.embeddingModelId,
      )) as unknown as FeatureExtractor
    } catch (err) {
      if (isNetworkError(err)) {
        skipReason = `embedding model unavailable (offline): ${(err as Error).message}`
        return
      }
      throw err
    }
  }, 120_000)

  it('cosine(precomputed, live-embedded) > 0.999 for a sample per route', async (ctx) => {
    if (skipReason) ctx.skip(skipReason)
    if (!extractor || !packed) throw new Error('beforeAll failed to init')
    const D = manifest.embeddingDim

    const sources = getExemplarSets()
    const sourceByRoute = new Map<Route, string[]>()
    for (const s of sources) sourceByRoute.set(s.route, s.prompts)

    for (const entry of manifest.routes) {
      const prompts = sourceByRoute.get(entry.routeId)
      if (!prompts) throw new Error(`no source for ${entry.routeId}`)
      // Sample: first prompt, middle prompt, last prompt. Three checks
      // per route × 5 routes = 15 inferences, ~1-2 s total after warm-up.
      const sampleIdx = [0, Math.floor(prompts.length / 2), prompts.length - 1]
      for (const i of sampleIdx) {
        const promptText = prompts[i]
        const out = await extractor(promptText, {
          pooling: manifest.pooling,
          normalize: manifest.normalize,
        })
        const liveVec = out.data
        const byteOffset = entry.offset + i * D
        const preVec = packed.subarray(byteOffset, byteOffset + D)
        const sim = cosine(liveVec, preVec)
        expect(sim).toBeGreaterThan(COSINE_THRESHOLD)
      }
    }
  }, 60_000)
})
