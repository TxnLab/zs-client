// Leakage guard (must-have #5).
//
// Holds the eval set strictly disjoint from the shipped exemplar corpus
// (src/router/exemplars/*.json) and the curated test set
// (src/router/test-set/curated.json). Leakage between exemplars and eval
// prompts inflates accuracy into meaninglessness, so we remove any eval record that collides with a reference
// prompt — exact (normalised) OR near-duplicate (cosine > 0.9) — and report
// the count loudly.
//
// Reads the exemplar/curated JSON directly rather than via
// src/router/exemplars/index.ts, which uses Vite `?json` import attributes
// and would not resolve under bare tsx.

import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { EvalRecord, Route } from './types.ts'
import { ROUTES } from './types.ts'
import { normalise } from './filters.ts'
import { createEmbedder, maxCosine } from './embed.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../..')
const EXEMPLARS_DIR = join(REPO_ROOT, 'src/router/exemplars')
const CURATED_PATH = join(REPO_ROOT, 'src/router/test-set/curated.json')
const ROUTES_TS_PATH = join(REPO_ROOT, 'src/router/config/routes.ts')

const NEAR_DUP_COSINE = 0.9

const EXEMPLAR_FILES: Record<Route, string> = {
  'text-general': 'text-general.json',
  'text-code': 'text-code.json',
  'text-reasoning': 'text-reasoning.json',
  'image-generation-new': 'image-generation-new.json',
  'image-generation-edit': 'image-generation-edit.json',
}

/** Guard against the duplicated ROUTES list (types.ts) drifting from the
 *  shipped taxonomy. We can't import the runtime ROUTES (routes.ts reads
 *  import.meta.env), so assert each route literal appears in its source. */
export async function assertRouteListMatches(): Promise<void> {
  const src = await readFile(ROUTES_TS_PATH, 'utf8')
  for (const r of ROUTES) {
    if (!src.includes(`'${r}'`)) {
      throw new Error(
        `Route "${r}" in scripts/router-eval/types.ts is not present in ` +
          `src/router/config/routes.ts — the duplicated ROUTES list has drifted.`,
      )
    }
  }
}

/** Collect every reference prompt (exemplars + curated) the eval set must
 *  stay disjoint from. */
async function loadReferencePrompts(): Promise<string[]> {
  const prompts: string[] = []
  for (const route of ROUTES) {
    const path = join(EXEMPLARS_DIR, EXEMPLAR_FILES[route])
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { prompts: string[] }
    prompts.push(...parsed.prompts)
  }
  const curated = JSON.parse(await readFile(CURATED_PATH, 'utf8')) as {
    cases: { prompt: string }[]
  }
  prompts.push(...curated.cases.map((c) => c.prompt))
  return prompts
}

export interface LeakageReport {
  evalIn: number
  referencePrompts: number
  exactOverlap: number
  nearDupOverlap: number
  evalOut: number
  /** A few example collisions for the console report (no full dump). */
  samples: { prompt: string; kind: 'exact' | 'near-dup'; cosine?: number }[]
}

/** Remove eval records that collide with any reference prompt. Returns the
 *  surviving records + a report. Uses Node-side embeddings for the near-dup
 *  pass only (dedup bookkeeping; never a routing number). */
export async function guardLeakage(
  records: EvalRecord[],
): Promise<{ records: EvalRecord[]; report: LeakageReport }> {
  await assertRouteListMatches()

  const refPrompts = await loadReferencePrompts()
  const refExact = new Set(refPrompts.map(normalise))

  const samples: LeakageReport['samples'] = []
  const report: LeakageReport = {
    evalIn: records.length,
    referencePrompts: refPrompts.length,
    exactOverlap: 0,
    nearDupOverlap: 0,
    evalOut: 0,
    samples,
  }

  // Pass 1 — exact (normalised) overlap. Cheap, no model.
  const afterExact: EvalRecord[] = []
  for (const rec of records) {
    if (refExact.has(normalise(rec.prompt))) {
      report.exactOverlap += 1
      if (samples.length < 10) samples.push({ prompt: rec.prompt, kind: 'exact' })
      continue
    }
    afterExact.push(rec)
  }

  // Pass 2 — near-duplicate (cosine > 0.9) against reference embeddings.
  const embedder = await createEmbedder()
  const refVecs = await embedAll(embedder, refPrompts)
  const evalVecs = await embedAll(
    embedder,
    afterExact.map((r) => r.prompt),
  )

  const kept: EvalRecord[] = []
  for (let i = 0; i < afterExact.length; i++) {
    const sim = maxCosine(evalVecs[i], refVecs)
    if (sim > NEAR_DUP_COSINE) {
      report.nearDupOverlap += 1
      if (samples.length < 10)
        samples.push({ prompt: afterExact[i].prompt, kind: 'near-dup', cosine: sim })
      continue
    }
    kept.push(afterExact[i])
  }

  report.evalOut = kept.length
  return { records: kept, report }
}

/** Embed in batches to bound memory on large reference/eval sets. */
async function embedAll(
  embedder: { embed(texts: string[]): Promise<Float32Array[]> },
  texts: string[],
  batch = 256,
): Promise<Float32Array[]> {
  const out: Float32Array[] = []
  for (let i = 0; i < texts.length; i += batch) {
    out.push(...(await embedder.embed(texts.slice(i, i + batch))))
  }
  return out
}

export function printLeakageReport(report: LeakageReport): void {
  const leaked = report.exactOverlap + report.nearDupOverlap
  const banner = leaked > 0 ? '⚠ LEAKAGE DETECTED' : '✓ no leakage'
  console.log(`\n[leakage] ${banner}`)
  console.log(`[leakage] eval in:           ${report.evalIn}`)
  console.log(`[leakage] reference prompts: ${report.referencePrompts}`)
  console.log(`[leakage] exact overlaps:    ${report.exactOverlap} (dropped)`)
  console.log(
    `[leakage] near-dup overlaps: ${report.nearDupOverlap} (cosine > ${NEAR_DUP_COSINE}, dropped)`,
  )
  console.log(`[leakage] eval out:          ${report.evalOut}`)
  if (report.samples.length > 0) {
    console.log(`[leakage] sample collisions:`)
    for (const s of report.samples) {
      const tag = s.kind === 'near-dup' ? `near-dup ${s.cosine?.toFixed(3)}` : 'exact'
      console.log(`[leakage]   [${tag}] ${s.prompt.slice(0, 80)}`)
    }
  }
}
