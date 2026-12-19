// Node-side embedding helper for the harness's offline bookkeeping (leakage
// near-dup detection, synthetic-set dedup). Loads the SAME model the browser
// uses via @huggingface/transformers (ONNX Runtime Node under the hood), the
// same way `scripts/precompute-exemplars.ts` does.
//
// IMPORTANT: these Node-side embeddings are used ONLY for dedup / near-dup
// bookkeeping, where the sub-epsilon ORT-Node vs ORT-Web drift is irrelevant
// (we threshold at cosine > 0.9). They are NOT used to produce any routing
// confidence number — that comes exclusively from the authoritative
// Playwright/ORT-Web pass (see run.ts). Floor-relevant numbers never touch
// this file.

import { pipeline } from '@huggingface/transformers'

import { DEFAULT_EMBEDDING_MODEL } from '../../src/router/config/model.config.ts'

type Extractor = (
  text: string | string[],
  options: { pooling: 'mean' | 'cls' | 'none'; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>

export interface Embedder {
  dim: number
  /** Embed a batch of strings, returning one normalised Float32Array per row. */
  embed(texts: string[]): Promise<Float32Array[]>
}

export async function createEmbedder(): Promise<Embedder> {
  const config = DEFAULT_EMBEDDING_MODEL
  const extractor = (await pipeline(
    'feature-extraction',
    config.embeddingModelId,
  )) as unknown as Extractor

  let dim = 0
  return {
    get dim() {
      return dim
    },
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return []
      const out = await extractor(texts, {
        pooling: config.pooling,
        normalize: config.normalize,
      })
      const [n, d] = out.dims as [number, number]
      dim = d
      const rows: Float32Array[] = []
      for (let i = 0; i < n; i++) {
        rows.push(out.data.slice(i * d, (i + 1) * d))
      }
      return rows
    },
  }
}

/** Cosine similarity for L2-normalised vectors (dot product). Mirrors the
 *  router's own `cosineSimilarity` (src/router/worker/inference.ts). */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

/** Max cosine of `vec` against any row in `refs`. */
export function maxCosine(vec: Float32Array, refs: Float32Array[]): number {
  let best = -Infinity
  for (const r of refs) {
    const s = cosine(vec, r)
    if (s > best) best = s
  }
  return best
}
