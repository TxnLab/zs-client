// Report stage — turns the routed records into the distributions the floor
// and speech-act-first questions need.
//
// Produces (must-haves):
//   - Per-route accuracy + overall confusion matrix
//   - Per-route confidence histograms split correct vs incorrect
//   - image-generation-new correct commit distribution split by style
//     (natural vs engineered), set against the wrong text->image commit
//     distribution — "do the bands separate, and at what threshold?"
//   - Path breakdown per predicted route (heuristic / embedding / fallback)
//   - Cross-cluster error subset dumped for inspection (raw -> gitignored)
//   - Runtime label on every output
//
// Committed output (results/, aggregate only — NO raw prompts): summary.md +
// summary.json. Raw cross-cluster error dump goes to the gitignored data dir.
//
// Run via `pnpm router-eval:report`.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { relative } from 'node:path'

import type { Route, RoutedRecord, RoutingPath, RuntimeLabel } from './types.ts'
import { ROUTES } from './types.ts'
import { ERRORS_PATH, REPO_ROOT, RESULTS_DIR, ROUTED_PATH, ROUTED_WEBGPU_PATH } from './paths.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const TEXT_ROUTES: Route[] = ['text-general', 'text-code', 'text-reasoning']
const IMAGE_ROUTES: Route[] = ['image-generation-new', 'image-generation-edit']
const PATHS: RoutingPath[] = ['heuristic', 'embedding', 'fallback']
const BUCKET = 0.05

interface RoutedFile {
  set: string
  runtime: RuntimeLabel
  records: RoutedRecord[]
}

interface Stats {
  n: number
  min: number
  max: number
  mean: number
  p10: number
  p25: number
  median: number
  p75: number
  p90: number
}

function stats(values: number[]): Stats | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]
  const mean = s.reduce((a, b) => a + b, 0) / s.length
  return {
    n: s.length,
    min: s[0],
    max: s[s.length - 1],
    mean,
    p10: q(0.1),
    p25: q(0.25),
    median: q(0.5),
    p75: q(0.75),
    p90: q(0.9),
  }
}

function histogram(values: number[]): { lo: number; hi: number; count: number }[] {
  const buckets: { lo: number; hi: number; count: number }[] = []
  for (let lo = 0; lo < 1; lo += BUCKET) {
    buckets.push({ lo: +lo.toFixed(2), hi: +(lo + BUCKET).toFixed(2), count: 0 })
  }
  for (const v of values) {
    let idx = Math.floor(v / BUCKET)
    if (idx < 0) idx = 0
    if (idx >= buckets.length) idx = buckets.length - 1
    buckets[idx].count += 1
  }
  return buckets
}

function fmt(n: number | null | undefined, d = 4): string {
  return n == null ? '—' : n.toFixed(d)
}

function sparkline(buckets: { count: number }[]): string {
  const blocks = ' ▁▂▃▄▅▆▇█'
  const max = Math.max(1, ...buckets.map((b) => b.count))
  return buckets.map((b) => blocks[Math.round((b.count / max) * (blocks.length - 1))]).join('')
}

function statsLine(s: Stats | null): string {
  if (!s) return 'n=0'
  return (
    `n=${s.n} min=${fmt(s.min, 3)} p10=${fmt(s.p10, 3)} p25=${fmt(s.p25, 3)} ` +
    `median=${fmt(s.median, 3)} p75=${fmt(s.p75, 3)} p90=${fmt(s.p90, 3)} max=${fmt(s.max, 3)} mean=${fmt(s.mean, 3)}`
  )
}

async function main(): Promise<void> {
  const data = JSON.parse(await readFile(ROUTED_PATH, 'utf8')) as RoutedFile
  const recs = data.records
  if (!recs?.length)
    throw new Error(
      `${relative(REPO_ROOT, ROUTED_PATH)} has no records. Run the routing pass first.`,
    )

  const md: string[] = []
  const jsonOut: Record<string, unknown> = {
    set: data.set,
    runtime: data.runtime,
    total: recs.length,
  }
  const W = (line = '') => md.push(line)

  W(`# Router eval — ${data.set}`)
  W()
  W(
    `- Runtime: **${data.runtime.id}** (backend=${data.runtime.backend}, model=${data.runtime.modelId}) — ${data.runtime.authoritative ? 'authoritative for floor placement' : 'NOT authoritative'}`,
  )
  W(`- Records: **${recs.length}**`)
  W(`- Note: ${data.runtime.note}`)
  W()

  // --- Per-route accuracy + confusion matrix --------------------------------
  const perRoute: Record<
    Route,
    { total: number; correct: number; confusion: Record<Route, number> }
  > = {} as never
  for (const r of ROUTES) {
    perRoute[r] = {
      total: 0,
      correct: 0,
      confusion: Object.fromEntries(ROUTES.map((x) => [x, 0])) as Record<Route, number>,
    }
  }
  for (const rec of recs) {
    const b = perRoute[rec.expectedRoute]
    b.total += 1
    if (rec.correct) b.correct += 1
    b.confusion[rec.decision.route] += 1
  }
  const overall = { total: recs.length, correct: recs.filter((r) => r.correct).length }

  W(`## Per-route accuracy`)
  W()
  W(
    `Overall: **${((overall.correct / overall.total) * 100).toFixed(1)}%** (${overall.correct}/${overall.total})`,
  )
  W()
  W(`| expected route | correct | total | accuracy |`)
  W(`|---|---:|---:|---:|`)
  for (const r of ROUTES) {
    const b = perRoute[r]
    const acc = b.total ? ((b.correct / b.total) * 100).toFixed(1) + '%' : '—'
    W(`| ${r} | ${b.correct} | ${b.total} | ${acc} |`)
  }
  W()
  W(`## Confusion matrix (rows = expected, cols = predicted)`)
  W()
  W(`| expected ↓ \\ predicted → | ${ROUTES.join(' | ')} |`)
  W(`|---|${ROUTES.map(() => '---:').join('|')}|`)
  for (const e of ROUTES) {
    W(`| ${e} | ${ROUTES.map((p) => perRoute[e].confusion[p]).join(' | ')} |`)
  }
  W()
  jsonOut.overall = overall
  jsonOut.perRoute = perRoute

  // --- Path breakdown per predicted route -----------------------------------
  W(`## Path breakdown per predicted route (heuristic / embedding / fallback)`)
  W()
  W(
    `Tests the speech-act-first hypothesis: are correct image commits mostly heuristic while embedding-path image commits are mostly wrong?`,
  )
  W()
  W(`| predicted route | path | total | correct | incorrect |`)
  W(`|---|---|---:|---:|---:|`)
  const pathBreakdown: Record<string, Record<RoutingPath, { total: number; correct: number }>> = {}
  for (const r of ROUTES) {
    pathBreakdown[r] = {
      heuristic: { total: 0, correct: 0 },
      embedding: { total: 0, correct: 0 },
      fallback: { total: 0, correct: 0 },
    }
  }
  for (const rec of recs) {
    const cell = pathBreakdown[rec.decision.route][rec.decision.path]
    cell.total += 1
    if (rec.correct) cell.correct += 1
  }
  for (const r of ROUTES) {
    for (const p of PATHS) {
      const c = pathBreakdown[r][p]
      if (c.total === 0) continue
      W(`| ${r} | ${p} | ${c.total} | ${c.correct} | ${c.total - c.correct} |`)
    }
  }
  W()
  jsonOut.pathBreakdown = pathBreakdown

  // --- Per-route confidence histograms (split correct/incorrect) ------------
  W(`## Per-predicted-route confidence histograms (buckets of ${BUCKET}, 0.00→1.00)`)
  W()
  const histos: Record<
    string,
    { correct: ReturnType<typeof histogram>; incorrect: ReturnType<typeof histogram> }
  > = {}
  for (const r of ROUTES) {
    const commits = recs.filter((x) => x.decision.route === r)
    if (commits.length === 0) continue
    const correctVals = commits.filter((x) => x.correct).map((x) => x.decision.confidence)
    const wrongVals = commits.filter((x) => !x.correct).map((x) => x.decision.confidence)
    histos[r] = { correct: histogram(correctVals), incorrect: histogram(wrongVals) }
    W(`### ${r} (${commits.length} commits)`)
    W('```')
    W(`            0.0${' '.repeat(28)}1.0`)
    W(`correct   ${sparkline(histos[r].correct)}  ${statsLine(stats(correctVals))}`)
    W(`incorrect ${sparkline(histos[r].incorrect)}  ${statsLine(stats(wrongVals))}`)
    W('```')
    W()
  }
  jsonOut.histograms = histos

  // --- The image band split (the decisive deliverable) ----------------------
  W(`## image-generation-new commit bands — do they separate?`)
  W()
  // Correct image-new commits, by style.
  const correctImgNew = recs.filter(
    (r) =>
      r.expectedRoute === 'image-generation-new' && r.decision.route === 'image-generation-new',
  )
  const correctNatural = correctImgNew
    .filter((r) => r.style === 'natural')
    .map((r) => r.decision.confidence)
  const correctEngineered = correctImgNew
    .filter((r) => r.style === 'engineered')
    .map((r) => r.decision.confidence)
  // Wrong text->image commits (cross-cluster).
  const wrongTextToImage = recs.filter(
    (r) => TEXT_ROUTES.includes(r.expectedRoute) && IMAGE_ROUTES.includes(r.decision.route),
  )
  const wrongT2IVals = wrongTextToImage.map((r) => r.decision.confidence)

  const sNat = stats(correctNatural)
  const sEng = stats(correctEngineered)
  const sWrong = stats(wrongT2IVals)
  W(`| band | stats |`)
  W(`|---|---|`)
  W(`| correct image-new (natural) | ${statsLine(sNat)} |`)
  W(`| correct image-new (engineered) | ${statsLine(sEng)} |`)
  W(`| wrong text→image (cross-cluster) | ${statsLine(sWrong)} |`)
  W()
  W('```')
  W(`            0.0${' '.repeat(28)}1.0`)
  W(`nat-correct ${sparkline(histogram(correctNatural))}`)
  W(`eng-correct ${sparkline(histogram(correctEngineered))}`)
  W(`t2i-wrong   ${sparkline(histogram(wrongT2IVals))}`)
  W('```')
  W()

  // Separation verdict + per-route-floor threshold sweep.
  if (sNat && sWrong) {
    const gap = sNat.min - sWrong.max
    W(
      gap > 0
        ? `**Bands separate** for natural correct vs wrong cross-cluster: lowest correct-natural (${fmt(sNat.min, 4)}) is above highest wrong (${fmt(sWrong.max, 4)}) — gap ${fmt(gap, 4)}. A per-route image floor in (${fmt(sWrong.max, 4)}, ${fmt(sNat.min, 4)}] catches every wrong cross-cluster commit without dropping a correct natural one.`
        : `**Bands overlap**: highest wrong cross-cluster commit (${fmt(sWrong.max, 4)}) sits at/above lowest correct-natural commit (${fmt(sNat.min, 4)}). No single per-route floor cleanly separates them — argues the cross-cluster decision wants a different mechanism (speech-act-first), not just a floor.`,
    )
    W()
  }

  // Threshold sweep on the image route: for each candidate floor, how many
  // wrong cross-cluster commits are caught (→ fallback) vs correct image-new
  // commits lost (→ fallback).
  W(`### Per-route image-floor sweep`)
  W()
  W(
    `For each candidate floor, wrong cross-cluster image commits caught vs correct image-new commits flipped to fallback.`,
  )
  W()
  W(`| floor | wrong caught | wrong total | correct lost (nat) | correct lost (eng) |`)
  W(`|---:|---:|---:|---:|---:|`)
  const sweep: {
    floor: number
    wrongCaught: number
    correctLostNat: number
    correctLostEng: number
  }[] = []
  for (let f = 0.4; f <= 0.61; f += 0.02) {
    const floor = +f.toFixed(2)
    const wrongCaught = wrongT2IVals.filter((v) => v < floor).length
    const correctLostNat = correctNatural.filter((v) => v < floor).length
    const correctLostEng = correctEngineered.filter((v) => v < floor).length
    sweep.push({ floor, wrongCaught, correctLostNat, correctLostEng })
    W(
      `| ${floor.toFixed(2)} | ${wrongCaught} | ${wrongT2IVals.length} | ${correctLostNat} | ${correctLostEng} |`,
    )
  }
  W()
  jsonOut.imageBands = {
    correctNatural: sNat,
    correctEngineered: sEng,
    wrongTextToImage: sWrong,
    sweep,
  }

  // --- WASM↔WebGPU cross-backend delta (optional) ---------------------------
  // Turns the standing single ~0.016 web/Node drift estimate into a measured
  // per-prompt distribution across the two web backends. Only runs if the
  // optional WebGPU pass produced routed.webgpu.json.
  if (existsSync(ROUTED_WEBGPU_PATH)) {
    const webgpuData = JSON.parse(await readFile(ROUTED_WEBGPU_PATH, 'utf8')) as RoutedFile
    const byPrompt = new Map<string, RoutedRecord>()
    for (const r of webgpuData.records) byPrompt.set(r.prompt, r)

    const deltas: number[] = [] // signed: wasm − webgpu
    const absDeltas: number[] = []
    let routeDisagreements = 0
    let joined = 0
    for (const w of recs) {
      const g = byPrompt.get(w.prompt)
      if (!g) continue
      joined += 1
      const d = w.decision.confidence - g.decision.confidence
      deltas.push(d)
      absDeltas.push(Math.abs(d))
      if (w.decision.route !== g.decision.route) routeDisagreements += 1
    }

    W(`## WASM↔WebGPU cross-backend confidence delta`)
    W()
    W(
      `Per-prompt confidence delta (WASM − WebGPU) over ${joined} prompts routed on both backends ` +
        `(WASM = \`${data.runtime.backend}\`, WebGPU = \`${webgpuData.runtime.backend}\`).`,
    )
    W()
    const sSigned = stats(deltas)
    const sAbs = stats(absDeltas)
    W(`| metric | stats |`)
    W(`|---|---|`)
    W(`| signed delta (wasm − webgpu) | ${statsLine(sSigned)} |`)
    W(`| absolute delta \\|wasm − webgpu\\| | ${statsLine(sAbs)} |`)
    W()
    W(
      `Route disagreements (different committed route across backends): **${routeDisagreements}/${joined}**.`,
    )
    W()
    jsonOut.crossBackendDelta = {
      joined,
      routeDisagreements,
      signed: sSigned,
      absolute: sAbs,
      webgpuBackend: webgpuData.runtime.backend,
    }
  }

  // --- Cross-cluster error dump (raw → gitignored) --------------------------
  const crossClusterErrors = recs.filter(
    (r) =>
      (TEXT_ROUTES.includes(r.expectedRoute) && IMAGE_ROUTES.includes(r.decision.route)) ||
      (IMAGE_ROUTES.includes(r.expectedRoute) && TEXT_ROUTES.includes(r.decision.route)),
  )
  await writeFile(
    ERRORS_PATH,
    JSON.stringify(
      crossClusterErrors.map((r) => ({
        prompt: r.prompt,
        source: r.source,
        style: r.style,
        expectedRoute: r.expectedRoute,
        predicted: r.decision,
      })),
      null,
      2,
    ) + '\n',
    'utf8',
  )
  W(`## Cross-cluster errors`)
  W()
  W(
    `${crossClusterErrors.length} cross-cluster mis-routes (text↔image) dumped to \`${relative(REPO_ROOT, ERRORS_PATH)}\` (gitignored, raw prompts).`,
  )
  W()
  jsonOut.crossClusterErrorCount = crossClusterErrors.length

  // --- Write committed outputs ----------------------------------------------
  await mkdir(RESULTS_DIR, { recursive: true })
  const mdPath = join(RESULTS_DIR, 'summary.md')
  const jsonPath = join(RESULTS_DIR, 'summary.json')
  await writeFile(mdPath, md.join('\n') + '\n', 'utf8')
  await writeFile(jsonPath, JSON.stringify(jsonOut, null, 2) + '\n', 'utf8')

  // --- Console headline ------------------------------------------------------
  console.log(md.join('\n'))
  console.log(
    `\n[report] wrote ${relative(REPO_ROOT, mdPath)} + ${relative(REPO_ROOT, jsonPath)} (committed, aggregate-only)`,
  )
  console.log(
    `[report] cross-cluster error dump -> ${relative(REPO_ROOT, ERRORS_PATH)} (gitignored)`,
  )
}

main().catch((err: unknown) => {
  console.error('[report] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
