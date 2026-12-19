// Manifest sanity for the precomputed exemplar binary.
//
// Verifies that:
//   1. `precomputed.json` is well-formed and pins the runtime's configured
//      embedding model id.
//   2. `precomputed.bin` is exactly `totalExemplars × embeddingDim × 4` bytes.
//   3. Per-route counts in the manifest match the source JSON files'
//      `prompts.length`.
//   4. The manifest's route order matches the runtime's `ROUTES` order.
//   5. Each per-route vector slice has the configured embedding dim and the
//      vectors are L2-normalised (consistent with `normalize: true`).
//
// This is the durable check that build-time and runtime aren't silently
// disagreeing on shape or count. The round-trip-shape test in
// `precomputed-roundtrip.test.ts` covers vector identity (slower, runs the
// model).

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { DEFAULT_EMBEDDING_MODEL } from '../config/model.config.ts'
import { ROUTES, type Route } from '../config/routes.ts'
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

const __dirname = dirname(fileURLToPath(import.meta.url))
const BIN_PATH = join(__dirname, 'precomputed.bin')

describe('precomputed exemplars manifest + binary', () => {
  const manifest = precomputedManifest as Manifest

  it('pins the runtime-configured embedding model id', () => {
    expect(manifest.modelId).toBe(DEFAULT_EMBEDDING_MODEL.embeddingModelId)
    expect(manifest.pooling).toBe(DEFAULT_EMBEDDING_MODEL.pooling)
    expect(manifest.normalize).toBe(DEFAULT_EMBEDDING_MODEL.normalize)
  })

  it('lists routes in the same order as the runtime ROUTES constant', () => {
    expect(manifest.routes.map((r) => r.routeId)).toEqual([...ROUTES])
  })

  it('per-route counts match the source JSON files', () => {
    const sources = getExemplarSets()
    const sourceByRoute = new Map<Route, number>()
    for (const s of sources) sourceByRoute.set(s.route, s.prompts.length)

    for (const entry of manifest.routes) {
      expect(sourceByRoute.get(entry.routeId)).toBe(entry.count)
    }
    const total = manifest.routes.reduce((n, e) => n + e.count, 0)
    expect(total).toBe(manifest.totalExemplars)
  })

  it('manifest offsets are contiguous in route order', () => {
    let cursor = 0
    for (const entry of manifest.routes) {
      expect(entry.offset).toBe(cursor)
      cursor += entry.count * manifest.embeddingDim
    }
    expect(cursor).toBe(manifest.totalExemplars * manifest.embeddingDim)
  })

  it('binary length matches totalExemplars × embeddingDim × 4', async () => {
    const bytes = await readFile(BIN_PATH)
    const expected = manifest.totalExemplars * manifest.embeddingDim * 4
    expect(bytes.byteLength).toBe(expected)
  })

  it('per-route slices have the configured embedding dim and L2-normalised vectors', async () => {
    const bytes = await readFile(BIN_PATH)
    // Defensive copy into a fresh ArrayBuffer so the Float32Array view
    // doesn't straddle Node's Buffer pool boundaries.
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    const packed = new Float32Array(ab)

    for (const entry of manifest.routes) {
      // Sample the first vector in each route slice.
      const slice = packed.subarray(entry.offset, entry.offset + manifest.embeddingDim)
      expect(slice.length).toBe(manifest.embeddingDim)

      let sumSq = 0
      for (let i = 0; i < slice.length; i++) sumSq += slice[i] * slice[i]
      // L2-normalised → ‖v‖₂ ≈ 1. Allow a tiny tolerance for float32 noise.
      expect(Math.abs(Math.sqrt(sumSq) - 1)).toBeLessThan(1e-3)
    }
  })
})
