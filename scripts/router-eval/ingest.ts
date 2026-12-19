// Ingest pipeline: run adapters -> hygiene filter -> leakage guard -> manifest.
//
// Reads a developer-filled config (data/datasets.json) naming which adapters
// to run and their local raw-data paths, maps each to EvalRecord[] (user
// prompts only), applies NSFW/PII/dedup hygiene, asserts disjointness from the
// exemplar corpus + curated set, and writes the normalised manifest that the
// Playwright run consumes.
//
// Run via `pnpm router-eval:ingest`.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { EvalRecord } from './types.ts'
import { ADAPTERS } from './adapters/index.ts'
import { clean, type CleanStats } from './filters.ts'
import { guardLeakage, printLeakageReport } from './leakage.ts'
import { DATA_DIR, DATASETS_CONFIG, MANIFEST_PATH, REPO_ROOT } from './paths.ts'
import { relative, resolve } from 'node:path'

interface DatasetEntry {
  source: string
  /** Path to the raw data file, relative to the repo root or absolute. */
  path: string
  /** Optional cap (stratified sampling for scale sources). */
  limit?: number
}

interface DatasetsConfig {
  /** Which named set to run, e.g. "first-cut" or "second-pass". */
  [setName: string]: DatasetEntry[]
}

function resolveDataPath(p: string): string {
  return resolve(REPO_ROOT, p)
}

async function loadConfig(): Promise<DatasetsConfig> {
  let raw: string
  try {
    raw = await readFile(DATASETS_CONFIG, 'utf8')
  } catch {
    throw new Error(
      `No datasets config at ${relative(REPO_ROOT, DATASETS_CONFIG)}.\n` +
        `Create it (gitignored) listing the local raw-data paths, e.g.:\n` +
        `{\n  "first-cut": [\n` +
        `    { "source": "gsm8k", "path": "scripts/router-eval/data/raw/gsm8k.jsonl", "limit": 200 },\n` +
        `    { "source": "mbpp", "path": "scripts/router-eval/data/raw/mbpp.jsonl", "limit": 200 },\n` +
        `    { "source": "magicbrush", "path": "scripts/router-eval/data/raw/magicbrush.jsonl", "limit": 200 },\n` +
        `    { "source": "synthetic", "path": "scripts/router-eval/data/synthetic/image-new-natural.json" }\n` +
        `  ]\n}`,
    )
  }
  return JSON.parse(raw) as DatasetsConfig
}

async function main(): Promise<void> {
  const setName = process.argv[2] ?? 'first-cut'
  const config = await loadConfig()
  const entries = config[setName]
  if (!entries || entries.length === 0) {
    throw new Error(
      `Datasets config has no "${setName}" set. Available: ${Object.keys(config).join(', ')}`,
    )
  }

  console.log(`[ingest] set "${setName}" — ${entries.length} source(s)`)
  const all: EvalRecord[] = []
  const perSource: Record<string, CleanStats> = {}

  for (const entry of entries) {
    const adapter = ADAPTERS[entry.source]
    if (!adapter) {
      throw new Error(
        `Unknown source "${entry.source}". Registered: ${Object.keys(ADAPTERS).join(', ')}`,
      )
    }
    const path = resolveDataPath(entry.path)
    let raw: EvalRecord[]
    try {
      raw = await adapter(path, { limit: entry.limit })
    } catch (err) {
      throw new Error(
        `Adapter "${entry.source}" failed reading ${entry.path}: ${(err as Error).message}`,
      )
    }
    const { records, stats } = clean(raw)
    perSource[entry.source] = stats
    all.push(...records)
    console.log(
      `[ingest]   ${entry.source}: ${stats.in} raw -> ${stats.out} clean ` +
        `(dropped: ${stats.droppedEmpty} illformed, ${stats.droppedPII} PII, ` +
        `${stats.droppedNSFW} NSFW, ${stats.droppedDuplicate} dup)`,
    )
  }

  console.log(`[ingest] combined clean records: ${all.length}`)

  // Cross-source dedup (a prompt appearing in two sources) before leakage.
  const { records: deduped, stats: crossStats } = clean(all)
  if (crossStats.droppedDuplicate > 0) {
    console.log(`[ingest] cross-source duplicates dropped: ${crossStats.droppedDuplicate}`)
  }

  // Leakage guard (exact + near-dup vs exemplars + curated).
  const { records: disjoint, report } = await guardLeakage(deduped)
  printLeakageReport(report)

  await mkdir(dirname(MANIFEST_PATH), { recursive: true })
  const manifest = {
    set: setName,
    generatedAt: new Date().toISOString(),
    counts: {
      perSource: Object.fromEntries(Object.entries(perSource).map(([k, v]) => [k, v.out])),
      total: disjoint.length,
    },
    leakage: {
      exactOverlap: report.exactOverlap,
      nearDupOverlap: report.nearDupOverlap,
    },
    records: disjoint,
  }
  await writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log(`\n[ingest] wrote ${relative(REPO_ROOT, MANIFEST_PATH)} (${disjoint.length} records)`)
  console.log(`[ingest] data dir: ${relative(REPO_ROOT, DATA_DIR)} (gitignored)`)
}

main().catch((err: unknown) => {
  console.error('[ingest] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
