// Embedding-model configuration. Single source of truth for what the
// EmbeddingRouter loads and how it tunes the nearest-exemplar decision.
//
// Swapping `all-MiniLM-L6-v2` for `bge-small-en-v1.5` or `gte-small` is
// intended to be a config change plus an artefact regeneration: bump
// `embeddingModelId`, run `pnpm gen:exemplars` to regenerate
// `src/router/exemplars/precomputed.{bin,json}` against the new model,
// and re-run /dev/router's accuracy sweep. The runtime asserts the
// manifest's `modelId` matches this config at load time and refuses to
// start on a mismatch, so a missed regeneration fails loudly.

export interface EmbeddingModelConfig {
  /** HuggingFace model id, in the form Transformers.js's `pipeline()`
   *  accepts (e.g. `Xenova/all-MiniLM-L6-v2`). The repo must publish
   *  an ONNX export under `/onnx/`. */
  embeddingModelId: string
  /** Pooling strategy passed to the feature-extraction pipeline. Most
   *  sentence-embedding models on HF use `mean` pooling. */
  pooling: 'mean' | 'cls' | 'none'
  /** Whether to L2-normalise the output embedding. Required for
   *  cosine-similarity to be equivalent to a dot product. */
  normalize: boolean
  /** Minimum cosine similarity to the nearest exemplar below which the
   *  router returns `path: 'fallback'` (i.e. "uncertain"). Tuned by the
   *  curated accuracy sweep. */
  minSimilarity: number
  /** Historical cap on exemplars-per-route at runtime embedding time.
   *  Now unused: the build-time precompute step in
   *  `scripts/precompute-exemplars.ts` embeds every prompt in every
   *  source JSON, and the runtime loads the full precomputed binary.
   *  Kept in the config shape so a future change to subset the
   *  precomputed binary (e.g. for bundle-weight reasons) has somewhere
   *  natural to land. */
  exemplarsPerRoute: number
  /** ONNX Runtime execution-provider pin passed to Transformers.js
   *  `pipeline({ device })`. Production pins `'wasm'` for the initial
   *  router-first load (cheap, cold-start-free) and acquires `'webgpu'`
   *  only when document RAG upgrades to fp32 (see `EMBEDDING_UPGRADE_DEVICE`
   *  + `inference.ts` `upgrade`). Leaving it **undefined** lets
   *  Transformers.js pick its browser default (`['wasm']`); the offline
   *  router-eval harness pins `'wasm'` to make the authoritative
   *  floor-measurement pass run on a known backend (and `'webgpu'` for the
   *  optional cross-backend delta pass) rather than trusting an advisory
   *  navigator-based label. */
  device?: 'wasm' | 'webgpu' | 'cpu' | 'auto' | 'gpu'
  /** Optional embedding-weight precision pinned alongside `device`.
   *  Production pins `'q8'`: the router doesn't need fp32 (curated sweep
   *  73.0% fp32 vs 72.3% q8, within noise) and q8 keeps the first-prompt
   *  load to ~22 MB. fp32 is RAG's requirement — the ~17× RAG first-encounter
   *  embed win is dominated by dtype, not device — so it's loaded lazily as
   *  the upgrade target (`EMBEDDING_UPGRADE_DTYPE`) on the first qualifying
   *  document, not paid for up front. Left **undefined** defers to the
   *  Transformers.js device→dtype default (`wasm`→`q8`, everything
   *  else→`fp32`). */
  dtype?: 'fp32' | 'fp16' | 'q8'
}

/** Execution provider the shared embedder upgrades to when document RAG first
 *  needs fp32 (see `inference.ts` `upgrade`). WebGPU is acquired ONLY here —
 *  the initial router load never touches it. */
export const EMBEDDING_UPGRADE_DEVICE = 'webgpu' as const
/** Embedding precision the shared embedder upgrades to alongside
 *  `EMBEDDING_UPGRADE_DEVICE`. The RAG L2 index keys on the resolved dtype, so
 *  the post-upgrade index is keyed `…:fp32`; a no-WebGPU device that can't
 *  upgrade stays on q8 and keys `…:q8`. */
export const EMBEDDING_UPGRADE_DTYPE = 'fp32' as const

export const DEFAULT_EMBEDDING_MODEL: EmbeddingModelConfig = {
  embeddingModelId: 'Xenova/all-MiniLM-L6-v2',
  pooling: 'mean',
  normalize: true,
  // Production starts a NEW device's shared embedder on WASM + q8: the router
  // (Auto mode is default-on, so it classifies the very first prompt) doesn't
  // need fp32 — curated sweep 73.0% fp32 vs 72.3% q8, within noise — and q8
  // keeps the first-prompt load to ~22 MB with no WebGPU cold-start. fp32 is
  // RAG's quality/latency requirement, so the worker upgrades to WebGPU + fp32
  // lazily on the first document that exceeds the retrieval trigger
  // (EMBEDDING_UPGRADE_DEVICE/DTYPE; see inference.ts `upgrade`). That upgrade
  // is sticky: once a device has the fp32 weights cached, the production proxy
  // boots straight onto WebGPU + fp32 on return visits (a cache read, no
  // download), so the router gets fp32's accuracy edge too (see
  // embedding-router.ts `fp32IsCached`). A no-WebGPU device, or one where the
  // fp32 load fails, stays on WASM + q8 throughout.
  device: 'wasm',
  dtype: 'q8',
  // Floor below which the embedding layer surfaces `path: fallback`
  // (auto mode → manual picker). Tuned from 0.30 to 0.40 after the
  // curated sweep showed two text-general → image-gen misses at
  // confidences 0.36 and 0.39 that flip to fallback at 0.40 (correct;
  // fallback's default route is text-general). The right floor is
  // empirical — re-run the curated sweep after any exemplar-set churn
  // or model swap and revisit.
  minSimilarity: 0.4,
  exemplarsPerRoute: 50,
}

/** Alternative candidate models considered during prototyping. Listed
 *  here so /dev/router can offer a swap affordance without code changes
 *  if that ever becomes useful; not currently surfaced to the UI. */
export const CANDIDATE_MODELS: readonly EmbeddingModelConfig[] = [
  DEFAULT_EMBEDDING_MODEL,
  {
    embeddingModelId: 'Xenova/bge-small-en-v1.5',
    pooling: 'cls',
    normalize: true,
    minSimilarity: 0.5,
    exemplarsPerRoute: 30,
  },
  {
    embeddingModelId: 'Xenova/gte-small',
    pooling: 'mean',
    normalize: true,
    minSimilarity: 0.5,
    exemplarsPerRoute: 30,
  },
] as const
