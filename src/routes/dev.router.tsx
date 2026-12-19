// /dev/router — measurement surface for the auto-mode router. Renders the
// composite router's decision for a single prompt, surfaces model-load +
// per-prompt inference timings, and can sweep the curated test set to report
// per-route accuracy + a confusion matrix.
//
// Kept available without a build-time or query-param gate: a query-param
// opt-in didn't survive client-side navigations (back-button from the route,
// sidebar transitions), making the surface unreliable to demo. Note the route is
// NOT tree-shaken from production builds — file-based routing registers
// every `/dev/*` module unconditionally in routeTree.gen.ts — so it ships
// in, and is reachable from, every bundle. The accepted posture is
// URL-knowledge: nothing links here, the surface reads only public/local
// data, and nothing in it is privileged.

import { createFileRoute, Link } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, Copy, PlayCircle, RotateCcw, Wand2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'

import { getCompositeRouter } from '../router/router'
import type { CompositeRouter } from '../router/router'
import type { EmbeddingRouterMetrics } from '../router/embedding-router'
import type { RouteDecision, ConversationState } from '../router/types'
import type { Route as RouterRoute } from '../router/config/routes'
import { ROUTES, ROUTE_BINDINGS } from '../router/config/routes'
import { getCuratedTestSet, isCaseCorrect } from '../router/test-set'
import { getExemplarSetHash } from '../router/exemplars'

export const Route = createFileRoute('/dev/router')({
  component: DevRouterPage,
})

interface ClassifyInput {
  prompt: string
  hasAttachedImage: boolean
  hasRecentGeneratedImage: boolean
}

// Flatten a single classify run into a shareable plain-text block — the
// minimum triage payload (prompt, route, path, confidence, matched,
// conversation state), ready to
// paste into a mis-route report.
function buildClassifyReport(input: ClassifyInput, decision: RouteDecision): string {
  const binding = ROUTE_BINDINGS[decision.route]
  return [
    `prompt: ${JSON.stringify(input.prompt)}`,
    `route: ${decision.route}`,
    `path: ${decision.path}`,
    `confidence: ${decision.confidence.toFixed(4)}`,
    `matched: ${decision.matched ?? '—'}`,
    `duration: ${decision.durationMs != null ? `${decision.durationMs.toFixed(1)} ms` : '—'}`,
    `context: hasAttachedImage=${input.hasAttachedImage}, hasRecentGeneratedImage=${input.hasRecentGeneratedImage}`,
    `representativeModelId: ${binding.representativeModelId ?? '— (no env override)'}`,
  ].join('\n')
}

interface SweepCase {
  prompt: string
  expectedRoute: RouterRoute
  decision: RouteDecision
  correct: boolean
  notes?: string
}

interface SweepResult {
  cases: SweepCase[]
  perRoute: Record<
    RouterRoute,
    { total: number; correct: number; confusion: Record<RouterRoute, number> }
  >
  totalDurationMs: number
}

function emptyConfusion(): Record<RouterRoute, number> {
  const out = {} as Record<RouterRoute, number>
  for (const r of ROUTES) out[r] = 0
  return out
}

function emptyPerRoute(): SweepResult['perRoute'] {
  const out = {} as SweepResult['perRoute']
  for (const r of ROUTES) {
    out[r] = { total: 0, correct: 0, confusion: emptyConfusion() }
  }
  return out
}

function DevRouterPage() {
  const routerRef = useRef<CompositeRouter | null>(null)
  if (!routerRef.current) routerRef.current = getCompositeRouter()
  const router = routerRef.current

  const [prompt, setPrompt] = useState<string>('')
  const [hasAttachedImage, setHasAttachedImage] = useState(false)
  const [hasRecentGeneratedImage, setHasRecentGeneratedImage] = useState(false)
  const [decision, setDecision] = useState<RouteDecision | null>(null)
  // Snapshot of the exact input that produced `decision`, so the copy report
  // reflects what was classified even if the prompt/checkboxes are edited
  // afterward.
  const [lastInput, setLastInput] = useState<ClassifyInput | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [metrics, setMetrics] = useState<EmbeddingRouterMetrics | null>(null)
  const [sweep, setSweep] = useState<SweepResult | null>(null)
  const [sweepRunning, setSweepRunning] = useState(false)

  // Trigger preload at mount and refresh the metrics snapshot once the
  // load resolves. Errors here usually mean the model can't be fetched
  // (offline, blocked CDN, etc.) — surface them rather than failing
  // silently.
  useEffect(() => {
    let cancelled = false
    setBusy(true)
    router
      .preload()
      .then(() => {
        if (cancelled) return
        setMetrics(router.getMetrics())
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : `Model load failed: ${String(err)}`)
        // Read metrics even on init failure so the Worker status row in
        // the Measurements card reflects `workerInitError` rather than
        // staying frozen at "loading…". The proxy populates the metrics
        // shape regardless of whether init succeeded.
        setMetrics(router.getMetrics())
      })
      .finally(() => {
        if (cancelled) return
        setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [router])

  const refreshMetrics = useCallback(() => {
    setMetrics(router.getMetrics())
  }, [router])

  // Dev-only: drop the worker, evict the Transformers.js model from Cache
  // Storage, and re-warm — so the ~90 MB fp32 first-load (and its progress
  // readout) can be re-exercised on demand. Polls metrics while re-warming so
  // the download readout updates live. Whole handler DCEs out of production
  // via the `import.meta.env.DEV` guard on the button that calls it.
  const handleReloadModel = useCallback(async () => {
    setBusy(true)
    setError(null)
    router.terminate()
    setMetrics(router.getMetrics())
    const poll = window.setInterval(() => setMetrics(router.getMetrics()), 200)
    try {
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys()
        await Promise.all(keys.filter((k) => /transformers/i.test(k)).map((k) => caches.delete(k)))
      }
      await router.preload()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : `Model reload failed: ${String(err)}`)
    } finally {
      window.clearInterval(poll)
      setMetrics(router.getMetrics())
      setBusy(false)
    }
  }, [router])

  const handleRoute = useCallback(async () => {
    if (!prompt.trim()) return
    setBusy(true)
    setError(null)
    try {
      const context: ConversationState = {
        hasAttachedImage,
        hasRecentGeneratedImage,
      }
      const d = await router.route(prompt, context)
      setDecision(d)
      setLastInput({ prompt, hasAttachedImage, hasRecentGeneratedImage })
      setCopied(false)
      refreshMetrics()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [prompt, hasAttachedImage, hasRecentGeneratedImage, router, refreshMetrics])

  const handleCopy = useCallback(async () => {
    if (!decision || !lastInput) return
    try {
      await navigator.clipboard.writeText(buildClassifyReport(lastInput, decision))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : `Copy failed: ${String(err)}`)
    }
  }, [decision, lastInput])

  const handleClear = useCallback(() => {
    setPrompt('')
    setDecision(null)
    setLastInput(null)
    setError(null)
    setCopied(false)
    setHasAttachedImage(false)
    setHasRecentGeneratedImage(false)
  }, [])

  const handleSweep = useCallback(async () => {
    setSweepRunning(true)
    setError(null)
    try {
      const start = performance.now()
      const cases: SweepCase[] = []
      const perRoute = emptyPerRoute()
      const testSet = getCuratedTestSet()
      for (const tc of testSet.cases) {
        const d = await router.route(tc.prompt, tc.conversationState ?? {})
        const correct = isCaseCorrect(tc, d.route)
        cases.push({
          prompt: tc.prompt,
          expectedRoute: tc.expectedRoute,
          decision: d,
          correct,
          notes: tc.notes,
        })
        const bucket = perRoute[tc.expectedRoute]
        bucket.total += 1
        if (correct) bucket.correct += 1
        bucket.confusion[d.route] += 1
      }
      const totalDurationMs = performance.now() - start
      setSweep({ cases, perRoute, totalDurationMs })
      refreshMetrics()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSweepRunning(false)
    }
  }, [router, refreshMetrics])

  const rollingAvgMs = useMemo(() => {
    if (!metrics || metrics.recentSamplesMs.length === 0) return null
    const sum = metrics.recentSamplesMs.reduce((a, b) => a + b, 0)
    return sum / metrics.recentSamplesMs.length
  }, [metrics])

  const rollingPostMessageRttMs = useMemo(() => {
    if (!metrics || metrics.postMessageRttRecentMs.length === 0) return null
    const sum = metrics.postMessageRttRecentMs.reduce((a, b) => a + b, 0)
    return sum / metrics.postMessageRttRecentMs.length
  }, [metrics])

  const overallAccuracy = useMemo(() => {
    if (!sweep) return null
    let total = 0
    let correct = 0
    for (const r of ROUTES) {
      total += sweep.perRoute[r].total
      correct += sweep.perRoute[r].correct
    }
    if (total === 0) return null
    return correct / total
  }, [sweep])

  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-6 md:py-8">
      <header className="flex items-center gap-2">
        <Button asChild variant="ghost" size="sm" className="-ml-2 h-8 px-2">
          <Link to="/chat/new">
            <ArrowLeft />
            <span>Back to chat</span>
          </Link>
        </Button>
        <span className="text-muted-foreground/40">·</span>
        <Wand2 className="size-5 text-muted-foreground" />
        <h1 className="font-heading text-xl font-semibold">Auto-mode router</h1>
      </header>

      <MetricsCard
        metrics={metrics}
        rollingAvgMs={rollingAvgMs}
        rollingPostMessageRttMs={rollingPostMessageRttMs}
        exemplarSetHash={getExemplarSetHash()}
        onReloadModel={handleReloadModel}
        reloadDisabled={busy || sweepRunning}
      />

      <Card className="flex flex-col gap-3 p-4">
        <h2 className="text-sm font-semibold">Single-prompt classify</h2>
        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Paste a prompt here…"
          rows={4}
          className="font-mono text-sm"
          data-testid="router-prompt-input"
        />
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <Checkbox
              checked={hasAttachedImage}
              onCheckedChange={(v) => setHasAttachedImage(v === true)}
            />
            <span>Has attached image (conversation state)</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <Checkbox
              checked={hasRecentGeneratedImage}
              onCheckedChange={(v) => setHasRecentGeneratedImage(v === true)}
            />
            <span>Has recent generated image (conversation state)</span>
          </label>
          <div className="ml-auto flex items-center gap-2">
            <Button
              onClick={handleClear}
              disabled={
                busy || (!prompt && !decision && !hasAttachedImage && !hasRecentGeneratedImage)
              }
              size="sm"
              variant="ghost"
              data-testid="router-clear-btn"
            >
              <RotateCcw />
              <span>Clear</span>
            </Button>
            <Button
              onClick={handleRoute}
              disabled={busy || !prompt.trim()}
              size="sm"
              data-testid="router-classify-btn"
            >
              <PlayCircle />
              <span>{busy ? 'Routing…' : 'Classify'}</span>
            </Button>
          </div>
        </div>
        {error ? <p className="text-sm text-destructive">Error: {error}</p> : null}
        {decision ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-muted-foreground">Result</h3>
              <Button
                onClick={handleCopy}
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                data-testid="router-copy-btn"
              >
                {copied ? <Check /> : <Copy />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </Button>
            </div>
            <DecisionPanel decision={decision} />
          </div>
        ) : null}
      </Card>

      <Card className="flex flex-col gap-3 p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Curated test set sweep</h2>
          <Button
            onClick={handleSweep}
            disabled={sweepRunning || busy}
            size="sm"
            data-testid="router-sweep-btn"
          >
            <PlayCircle />
            <span>{sweepRunning ? 'Sweeping…' : 'Run sweep'}</span>
          </Button>
        </div>
        {sweep ? (
          <SweepResultPanel sweep={sweep} overallAccuracy={overallAccuracy} />
        ) : (
          <p className="text-xs text-muted-foreground">
            Runs every prompt in <code>src/router/test-set/curated.json</code> through the composite
            router and reports per-route accuracy plus a confusion matrix. No real model dispatch
            occurs.
          </p>
        )}
      </Card>
    </main>
  )
}

/** Human-readable byte count for the dev download readout. */
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function MetricsCard({
  metrics,
  rollingAvgMs,
  rollingPostMessageRttMs,
  exemplarSetHash,
  onReloadModel,
  reloadDisabled,
}: {
  metrics: EmbeddingRouterMetrics | null
  rollingAvgMs: number | null
  rollingPostMessageRttMs: number | null
  exemplarSetHash: string
  onReloadModel: () => void
  reloadDisabled: boolean
}) {
  const perRouteSummary = metrics
    ? ROUTES.map((r) => `${r}=${metrics.exemplarsPerRoute[r] ?? 0}`).join(', ')
    : '…'
  const exemplarSourceLabel = metrics
    ? metrics.exemplarSource === 'precomputed'
      ? `precomputed (built ${metrics.precomputedGeneratedAt})`
      : 'runtime (embedded at load time)'
    : '…'
  const precomputedModelLabel = metrics
    ? metrics.precomputedModelId === metrics.modelId
      ? metrics.precomputedModelId
      : `${metrics.precomputedModelId} ⚠ runtime expects ${metrics.modelId}`
    : '…'

  const workerStatus = metrics
    ? metrics.workerInitError
      ? `init failed: ${metrics.workerInitError}`
      : metrics.workerReady
        ? 'ready'
        : 'loading…'
    : '…'
  // `resolved / requested` surfaces a silent WebGPU→WASM fallback: a row
  // reading `wasm / webgpu` (or `q8 / fp32`) means the requested provider was
  // unavailable and the worker fell back. Equal values = no fallback.
  const metricsProviderLabel = metrics
    ? `${metrics.backend ?? '…'} / ${metrics.requestedDevice ?? '— (unpinned)'}`
    : '…'
  const metricsDtypeLabel = metrics
    ? `${metrics.dtype ?? '…'} / ${metrics.requestedDtype ?? '— (unpinned)'}`
    : '…'
  // Dev-only download readout (the row is appended below only under DEV).
  const downloadLabel =
    metrics?.modelDownloadTotalBytes != null
      ? `${fmtBytes(metrics.modelDownloadLoadedBytes ?? 0)} / ${fmtBytes(
          metrics.modelDownloadTotalBytes,
        )}${metrics.modelDownloadMs != null ? ` in ${(metrics.modelDownloadMs / 1000).toFixed(1)} s` : ''}`
      : '— (cached or not yet loaded)'
  const rows: Array<[string, string]> = [
    ['Model id', metrics?.modelId ?? '…'],
    [
      'Model-load time (worker)',
      metrics?.modelLoadMs != null ? `${metrics.modelLoadMs.toFixed(0)} ms` : 'loading…',
    ],
    ['Execution provider (resolved / requested)', metricsProviderLabel],
    ['Dtype (resolved / requested)', metricsDtypeLabel],
    ['Worker status', workerStatus],
    ['Exemplar source', exemplarSourceLabel],
    ['Precomputed manifest model id', precomputedModelLabel],
    ['Exemplars loaded (total)', String(metrics?.exemplarCount ?? 0)],
    ['Exemplars per route', perRouteSummary],
    ['Exemplar-set hash (source JSON)', metrics?.exemplarSetHash ?? exemplarSetHash],
    ['Inference calls', String(metrics?.inferenceCount ?? 0)],
    [
      'Rolling avg inference (last 50)',
      rollingAvgMs != null ? `${rollingAvgMs.toFixed(1)} ms` : '—',
    ],
    [
      'Rolling avg postMessage RTT (last 50)',
      rollingPostMessageRttMs != null ? `${rollingPostMessageRttMs.toFixed(2)} ms` : '—',
    ],
    ['PostMessage round-trips', String(metrics?.postMessageRttCount ?? 0)],
    ['Cumulative inference time', metrics ? `${metrics.cumulativeInferenceMs.toFixed(0)} ms` : '—'],
  ]
  if (import.meta.env.DEV) {
    rows.push(['Model download (dev)', downloadLabel])
  }
  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold">Measurements</h2>
        {import.meta.env.DEV ? (
          <Button
            onClick={onReloadModel}
            disabled={reloadDisabled}
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            data-testid="router-reload-model-btn"
          >
            <RotateCcw />
            <span>Clear cache &amp; reload model</span>
          </Button>
        ) : null}
      </div>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-xs">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-mono break-all">{v}</dd>
          </div>
        ))}
      </dl>
    </Card>
  )
}

function DecisionPanel({ decision }: { decision: RouteDecision }) {
  const binding = ROUTE_BINDINGS[decision.route]
  const rows: Array<[string, string]> = [
    ['Route', decision.route],
    ['Path', decision.path],
    ['Confidence', decision.confidence.toFixed(4)],
    ['Matched', decision.matched ?? '—'],
    ['Duration', decision.durationMs != null ? `${decision.durationMs.toFixed(1)} ms` : '—'],
    ['Representative model id', binding.representativeModelId ?? '— (no env override)'],
    ['Description', binding.description],
  ]
  return (
    <div
      className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 rounded-md bg-muted/40 p-3 text-xs"
      data-testid="router-decision"
    >
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="font-mono wrap-break-word">{v}</dd>
        </div>
      ))}
    </div>
  )
}

function SweepResultPanel({
  sweep,
  overallAccuracy,
}: {
  sweep: SweepResult
  overallAccuracy: number | null
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="text-xs text-muted-foreground">
        Ran {sweep.cases.length} prompts in {sweep.totalDurationMs.toFixed(0)} ms.{' '}
        {overallAccuracy != null ? (
          <>
            Overall accuracy:{' '}
            <strong className="text-foreground">{(overallAccuracy * 100).toFixed(1)}%</strong>
          </>
        ) : null}
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold">Per-route accuracy</h3>
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="px-2 py-1">Route</th>
              <th className="px-2 py-1">Correct</th>
              <th className="px-2 py-1">Total</th>
              <th className="px-2 py-1">Accuracy</th>
            </tr>
          </thead>
          <tbody>
            {ROUTES.map((r) => {
              const row = sweep.perRoute[r]
              const pct = row.total > 0 ? (row.correct / row.total) * 100 : 0
              return (
                <tr key={r} className="border-t border-border/40">
                  <td className="px-2 py-1 font-mono">{r}</td>
                  <td className="px-2 py-1">{row.correct}</td>
                  <td className="px-2 py-1">{row.total}</td>
                  <td className="px-2 py-1">{row.total > 0 ? `${pct.toFixed(1)}%` : '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold">
          Confusion matrix (rows = expected, columns = predicted)
        </h3>
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="px-2 py-1">expected ↓ / predicted →</th>
              {ROUTES.map((r) => (
                <th key={r} className="px-2 py-1 font-mono">
                  {r}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROUTES.map((expected) => (
              <tr key={expected} className="border-t border-border/40">
                <td className="px-2 py-1 font-mono">{expected}</td>
                {ROUTES.map((predicted) => {
                  const n = sweep.perRoute[expected].confusion[predicted]
                  const onDiagonal = expected === predicted
                  return (
                    <td
                      key={predicted}
                      className={
                        'px-2 py-1 ' +
                        (n > 0 && !onDiagonal
                          ? 'text-destructive'
                          : onDiagonal
                            ? 'font-semibold'
                            : 'text-muted-foreground')
                      }
                    >
                      {n}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">
          Per-case detail ({sweep.cases.length} rows)
        </summary>
        <ul className="mt-2 flex flex-col gap-1">
          {sweep.cases.map((c, i) => (
            <li
              key={i}
              className={
                'rounded border border-border/40 p-2 ' +
                (c.correct ? '' : 'border-destructive/40 bg-destructive/5')
              }
            >
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[11px]">
                <span
                  className={'font-mono ' + (c.correct ? 'text-foreground' : 'text-destructive')}
                >
                  {c.correct ? '✓' : '✗'}
                </span>
                <span className="text-muted-foreground">expected</span>
                <span className="font-mono">{c.expectedRoute}</span>
                <span className="text-muted-foreground">→ predicted</span>
                <span className="font-mono">{c.decision.route}</span>
                <span className="text-muted-foreground">·</span>
                <span className="font-mono">
                  {c.decision.path} ({c.decision.confidence.toFixed(3)})
                </span>
              </div>
              <div className="mt-1 text-[11px] wrap-break-word">{c.prompt}</div>
              {c.notes ? (
                <div className="mt-1 text-[11px] text-muted-foreground">note: {c.notes}</div>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
    </div>
  )
}
