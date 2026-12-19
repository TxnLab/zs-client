// Playwright routing pass — the authoritative stage.
//
// Drives the REAL getCompositeRouter() inside a Vite-served headless Chromium
// page (the /dev/router-eval harness), so every routing number comes from the
// exact shipped pipeline on ORT-Web, the runtime users get. The ingest/report stages are pure Node; only this stage
// touches a browser.
//
// Backend is **pinned to ORT-Web WASM** by default and ASSERTED at runtime,
// so numbers stay comparable across runs. The harness reads the *actual* execution provider the
// loaded ONNX session reports (ground truth from `session.config.device`), not
// the advisory navigator label, which can be wrong, and fails loudly if the
// active backend ≠ the requested one (a silent WebGPU fallback).
//
// Set ROUTER_EVAL_BACKEND=webgpu for the optional cross-backend delta pass
// (writes routed.webgpu.json; report.ts joins it against the WASM run to emit
// the per-prompt WASM↔WebGPU confidence-delta distribution). Headless Chromium
// needs --enable-unsafe-webgpu and a usable GPU; if WebGPU can't initialise the
// pass fails loudly rather than silently mislabelling a WASM run.
//
// Run via `pnpm router-eval:run`. Reads the manifest from ingest; writes
// per-record routed results (raw prompts) to the gitignored data dir.

import { spawn, type ChildProcess } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { chromium, type Browser } from 'playwright'

import type { EvalRecord, RoutedRecord, RuntimeLabel } from './types.ts'
import { DATA_DIR, MANIFEST_PATH, REPO_ROOT, ROUTED_PATH } from './paths.ts'

const BASE_URL = process.env.ROUTER_EVAL_BASE_URL ?? 'http://localhost:3000'
const HARNESS_PATH = '/dev/router-eval'
const BATCH_SIZE = Number(process.env.ROUTER_EVAL_BATCH ?? '50')
// The execution provider to pin + assert. WASM is authoritative for floor
// placement; webgpu is the optional cross-backend delta pass.
const BACKEND = (process.env.ROUTER_EVAL_BACKEND ?? 'wasm').toLowerCase()
const ALLOW_WEBGPU = BACKEND === 'webgpu'

interface Manifest {
  set: string
  records: EvalRecord[]
}

interface EvalOutput {
  route: RoutedRecord['decision']['route']
  confidence: number
  path: RoutedRecord['decision']['path']
  matched: string | null
  durationMs: number | null
}

async function waitForServer(url: string, timeoutMs = 60000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url)
      if (resp.ok || resp.status === 404) return true
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

async function maybeStartServer(): Promise<ChildProcess | null> {
  // If a server is already serving BASE_URL, reuse it (ROUTER_EVAL_BASE_URL or
  // a manually-started `pnpm dev`). Otherwise spawn `pnpm dev`.
  if (await waitForServer(BASE_URL, 1500)) {
    console.log(`[run] reusing server at ${BASE_URL}`)
    return null
  }
  console.log('[run] starting `pnpm dev`…')
  const proc = spawn('pnpm', ['dev'], { cwd: REPO_ROOT, stdio: 'ignore' })
  const up = await waitForServer(BASE_URL, 90000)
  if (!up) {
    proc.kill()
    throw new Error(`Dev server did not come up at ${BASE_URL} within 90s.`)
  }
  console.log(`[run] dev server up at ${BASE_URL}`)
  return proc
}

async function main(): Promise<void> {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as Manifest
  if (!manifest.records?.length) {
    throw new Error(
      `Manifest ${relative(REPO_ROOT, MANIFEST_PATH)} has no records. Run ingest first.`,
    )
  }
  console.log(`[run] manifest set="${manifest.set}", ${manifest.records.length} records`)

  const server = await maybeStartServer()
  let browser: Browser | null = null
  try {
    const launchArgs = ALLOW_WEBGPU ? ['--enable-unsafe-webgpu'] : []
    browser = await chromium.launch({ headless: true, args: launchArgs })
    const page = await browser.newPage()
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[browser]', msg.text())
    })

    await page.goto(`${BASE_URL}${HARNESS_PATH}?backend=${BACKEND}`, {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForFunction(() => window.__routerEval !== undefined, { timeout: 60000 })
    console.log(`[run] harness present; warming router (pinned device=${BACKEND})…`)
    // Surface a worker init failure (e.g. WebGPU unavailable in headless) as a
    // loud error instead of a hang.
    await page.evaluate(() => window.__routerEval!.ready)

    const metrics = await page.evaluate(() => window.__routerEval!.metrics())
    const backend = metrics.backend ?? 'unknown'
    const requestedDevice = metrics.requestedDevice ?? 'none'

    // --- Backend assertion (the methodological fix this pass exists for) ----
    // The actual EP is read back from the loaded ONNX session, not guessed
    // from navigator.gpu. Fail loudly on any mismatch so we never again emit a
    // run mislabelled as one backend while silently running another.
    if (requestedDevice !== BACKEND) {
      throw new Error(
        `Backend pin not honoured: requested "${BACKEND}" but worker reports ` +
          `requestedDevice="${requestedDevice}". The ?backend= param did not reach the worker.`,
      )
    }
    if (backend !== BACKEND) {
      throw new Error(
        `BACKEND ASSERTION FAILED: pinned "${BACKEND}" but the active ONNX execution ` +
          `provider is "${backend}". That is a silent fallback; ` +
          `refusing to emit a mislabelled run. ` +
          (BACKEND === 'webgpu'
            ? `WebGPU likely unavailable in this headless Chromium (needs a usable GPU + --enable-unsafe-webgpu).`
            : `Investigate the Transformers.js device resolution.`),
      )
    }
    console.log(
      `[run] ✓ backend assertion passed: active EP = "${backend}" (requested "${requestedDevice}")`,
    )

    const runtime: RuntimeLabel = {
      id: `ort-web-${BACKEND}`,
      backend,
      modelId: metrics.modelId ?? null,
      authoritative: BACKEND === 'wasm',
      note:
        BACKEND === 'wasm'
          ? 'ORT-Web WASM (Playwright headless Chromium), backend asserted from session.config.device; authoritative for floor placement.'
          : `ORT-Web ${BACKEND} (Playwright headless Chromium), backend asserted; cross-backend delta pass, NOT floor-authoritative.`,
    }
    console.log(`[run] runtime: ${runtime.id} (backend=${backend}, model=${runtime.modelId})`)

    const routed: RoutedRecord[] = []
    const records = manifest.records
    for (let i = 0; i < records.length; i += BATCH_SIZE) {
      const batch = records.slice(i, i + BATCH_SIZE)
      const inputs = batch.map((r) => ({
        prompt: r.prompt,
        conversationState: r.conversationState,
      }))
      const outputs = (await page.evaluate(
        (recs) => window.__routerEval!.route(recs),
        inputs,
      )) as EvalOutput[]

      for (let j = 0; j < batch.length; j++) {
        const rec = batch[j]
        const out = outputs[j]
        routed.push({
          ...rec,
          decision: {
            route: out.route,
            confidence: out.confidence,
            path: out.path,
            matched: out.matched,
            durationMs: out.durationMs ?? undefined,
          },
          correct: out.route === rec.expectedRoute,
          runtime: runtime.id,
        })
      }
      console.log(`[run]   routed ${Math.min(i + BATCH_SIZE, records.length)}/${records.length}`)
    }

    // WASM (authoritative) → routed.json, which report.ts reads as the floor
    // source. WebGPU (optional) → routed.webgpu.json, which report.ts joins
    // against the WASM run for the per-prompt confidence-delta distribution.
    const outPath = BACKEND === 'wasm' ? ROUTED_PATH : join(DATA_DIR, `routed.${BACKEND}.json`)
    await writeFile(
      outPath,
      JSON.stringify({ set: manifest.set, runtime, records: routed }, null, 2) + '\n',
      'utf8',
    )
    console.log(
      `[run] wrote ${relative(REPO_ROOT, outPath)} (${routed.length} records, gitignored)`,
    )
  } finally {
    if (browser) await browser.close()
    if (server) server.kill()
  }
}

main().catch((err: unknown) => {
  console.error('[run] FAILED:', err instanceof Error ? err.message : err)
  process.exit(1)
})
