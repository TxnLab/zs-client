// Canonical paths for the harness. The `data/` tree is gitignored (raw
// datasets, synthetic/labelled outputs, per-record results, error dumps);
// `results/` holds the committed aggregate summary (no raw prompts).

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const EVAL_ROOT = __dirname
export const DATA_DIR = join(EVAL_ROOT, 'data')
export const RESULTS_DIR = join(EVAL_ROOT, 'results')

/** Developer-filled config naming which adapters to run + local paths. */
export const DATASETS_CONFIG = join(DATA_DIR, 'datasets.json')
/** Normalised EvalRecord[] manifest emitted by ingest, consumed by run. */
export const MANIFEST_PATH = join(DATA_DIR, 'manifest.json')
/** Per-record routing results (raw prompts) emitted by run, read by report.
 *  This is the WASM (authoritative) pass. */
export const ROUTED_PATH = join(DATA_DIR, 'routed.json')
/** Optional WebGPU cross-backend pass, joined against ROUTED_PATH by report
 *  for the per-prompt WASM↔WebGPU confidence-delta distribution. */
export const ROUTED_WEBGPU_PATH = join(DATA_DIR, 'routed.webgpu.json')
/** Cross-cluster error dump (raw prompts) emitted by report. */
export const ERRORS_PATH = join(DATA_DIR, 'cross-cluster-errors.json')
/** Synthetic natural image-request set. */
export const SYNTHETIC_PATH = join(DATA_DIR, 'synthetic/image-new-natural.json')

export const REPO_ROOT = resolve(EVAL_ROOT, '../..')
