// Build-time exemplar embedding precomputation.
//
// Loads the same embedding model the browser uses (via @huggingface/transformers
// on the Node side, which runs ONNX Runtime Node under the hood) and emits a
// single packed Float32Array binary plus a JSON manifest. The runtime
// EmbeddingRouter slices the binary into per-route exemplar vectors and skips
// the ~2 s warm-up embedding pass entirely.
//
// Run via `pnpm gen:exemplars`. Whenever exemplar JSONs change, regenerate
// and commit the resulting `precomputed.bin` + `precomputed.json` in the same
// commit. The manifest pins the embedding model id so the runtime can fail
// fast if build-time and runtime model identities ever drift.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { pipeline } from '@huggingface/transformers'

import { DEFAULT_EMBEDDING_MODEL } from '../src/router/config/model.config.ts'
import type { Route } from '../src/router/config/routes.ts'

// `routes.ts` reads `import.meta.env` at module-init time, which is Vite-
// specific and not available in Node. Importing it would crash before main()
// runs, so we duplicate the route ordering here. The manifest-sanity test
// asserts this list matches the runtime's `ROUTES` so any drift is caught.
const ROUTES: readonly Route[] = [
  'text-general',
  'text-code',
  'text-reasoning',
  'image-generation-new',
  'image-generation-edit',
] as const

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const EXEMPLARS_DIR = join(REPO_ROOT, 'src/router/exemplars')

// Route → filename. Kept in lockstep with src/router/exemplars/index.ts so
// the runtime and the script read the same set in the same order.
const EXEMPLAR_FILES: Readonly<Record<Route, string>> = {
  'text-general': 'text-general.json',
  'text-code': 'text-code.json',
  'text-reasoning': 'text-reasoning.json',
  'image-generation-new': 'image-generation-new.json',
  'image-generation-edit': 'image-generation-edit.json',
}

interface ExemplarFile {
  route: Route
  prompts: string[]
}

interface RouteManifestEntry {
  routeId: Route
  /** Offset in floats (not bytes) from the start of the packed binary. */
  offset: number
  /** Number of exemplars (rows) for this route. */
  count: number
}

interface Manifest {
  /** HuggingFace model id used for the precompute. Must match the runtime's
   *  `MODEL_CONFIG.embeddingModelId` at load time. */
  modelId: string
  /** Pooling strategy used when embedding. Mirrors the runtime config. */
  pooling: 'mean' | 'cls' | 'none'
  /** Whether outputs were L2-normalised. Mirrors the runtime config. */
  normalize: boolean
  /** Width of each exemplar vector in floats. */
  embeddingDim: number
  /** Total exemplars across all routes (sum of `routes[i].count`). */
  totalExemplars: number
  /** Per-route slice descriptors, in the same order as `src/router/exemplars/index.ts`. */
  routes: RouteManifestEntry[]
  /** ISO timestamp the manifest was generated. Informational only. */
  generatedAt: string
}

async function loadExemplarFile(route: Route): Promise<ExemplarFile> {
  const filename = EXEMPLAR_FILES[route]
  const path = join(EXEMPLARS_DIR, filename)
  const raw = await readFile(path, 'utf8')
  const parsed = JSON.parse(raw) as ExemplarFile
  if (parsed.route !== route) {
    throw new Error(`Exemplar file ${filename} has route="${parsed.route}", expected "${route}"`)
  }
  if (!Array.isArray(parsed.prompts) || parsed.prompts.length === 0) {
    throw new Error(`Exemplar file ${filename} has no prompts`)
  }
  return parsed
}

async function main(): Promise<void> {
  const config = DEFAULT_EMBEDDING_MODEL
  console.log(`[precompute] model=${config.embeddingModelId}`)
  console.log(`[precompute] pooling=${config.pooling} normalize=${config.normalize}`)

  const files = await Promise.all(ROUTES.map((r) => loadExemplarFile(r)))
  const totalPrompts = files.reduce((n, f) => n + f.prompts.length, 0)
  console.log(`[precompute] loaded ${ROUTES.length} routes, ${totalPrompts} exemplars`)

  console.log('[precompute] loading embedding model…')
  const t0 = Date.now()
  // The Node-side @huggingface/transformers entry runs ONNX Runtime Node.
  // The model checkpoint is the same as the browser uses, so the resulting
  // vectors are cosine-equivalent to the browser-side output (sub-epsilon
  // float drift between ORT-Node and ORT-Web is expected and tolerated by
  // the round-trip identity test).
  const extractor = (await pipeline('feature-extraction', config.embeddingModelId)) as unknown as (
    text: string | string[],
    options: { pooling: 'mean' | 'cls' | 'none'; normalize: boolean },
  ) => Promise<{ data: Float32Array; dims: number[] }>
  console.log(`[precompute] model loaded in ${Date.now() - t0} ms`)

  // Concatenate all prompts in route order so the resulting Float32Array is a
  // single contiguous block. Slicing per route at runtime is then a
  // zero-copy `Float32Array(buffer, byteOffset, length)`.
  const allPrompts: string[] = []
  const routeRanges: Array<{ route: Route; start: number; count: number }> = []
  for (const file of files) {
    routeRanges.push({
      route: file.route,
      start: allPrompts.length,
      count: file.prompts.length,
    })
    for (const p of file.prompts) allPrompts.push(p)
  }

  console.log(`[precompute] embedding ${allPrompts.length} exemplars…`)
  const tEmb = Date.now()
  const out = await extractor(allPrompts, {
    pooling: config.pooling,
    normalize: config.normalize,
  })
  console.log(`[precompute] embedding pass took ${Date.now() - tEmb} ms`)

  const dims = out.dims
  if (dims.length !== 2) {
    throw new Error(`Unexpected embedding shape: dims=${JSON.stringify(dims)} (want [N, D])`)
  }
  const [n, d] = dims as [number, number]
  if (n !== allPrompts.length) {
    throw new Error(`Embedding row count ${n} does not match exemplar count ${allPrompts.length}`)
  }
  if (out.data.length !== n * d) {
    throw new Error(`Embedding buffer length ${out.data.length} does not match n*d ${n * d}`)
  }

  // Materialise into a fresh Float32Array so we own the underlying buffer
  // exactly — defensive against shared/aliased typed-array buffers that
  // sometimes come back from the pipeline.
  const packed = new Float32Array(out.data)

  const manifest: Manifest = {
    modelId: config.embeddingModelId,
    pooling: config.pooling,
    normalize: config.normalize,
    embeddingDim: d,
    totalExemplars: n,
    routes: routeRanges.map((r) => ({
      routeId: r.route,
      offset: r.start * d,
      count: r.count,
    })),
    generatedAt: new Date().toISOString(),
  }

  await mkdir(EXEMPLARS_DIR, { recursive: true })
  const binPath = join(EXEMPLARS_DIR, 'precomputed.bin')
  const manifestPath = join(EXEMPLARS_DIR, 'precomputed.json')

  await writeFile(binPath, Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength))
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  console.log(`[precompute] wrote ${binPath} (${packed.byteLength} bytes, ${n}×${d} float32)`)
  console.log(`[precompute] wrote ${manifestPath}`)
}

main().catch((err: unknown) => {
  console.error('[precompute] FAILED:', err)
  process.exit(1)
})
