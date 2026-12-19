// /dev/router-eval — headless harness surface for the offline router
// evaluation (scripts/router-eval). It exposes the REAL composite router on
// `window.__routerEval` so a Playwright driver can route a labelled corpus
// through the exact shipped pipeline (heuristic + eligibility + ORT-Web
// embedding worker) and collect the authoritative web-side numbers the floor
// question depends on.
//
// This is the dev-only twin of /dev/router: same `getCompositeRouter()`,
// minimal UI, no real model dispatch. Like the other /dev/* routes it is not
// tree-shaken from production, reads only public/local data, and is reachable
// by URL knowledge only. The eval driver
// runs against `vite dev`, so the surface only matters in development.
//

import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'

import { CompositeRouter, getCompositeRouter } from '../router/router'
import { EmbeddingRouter } from '../router/embedding-router'
import { DEFAULT_EMBEDDING_MODEL } from '../router/config/model.config'
import type { ConversationState, RouteDecision } from '../router/types'

type PinnedDevice = NonNullable<(typeof DEFAULT_EMBEDDING_MODEL)['device']>
type PinnedDtype = NonNullable<(typeof DEFAULT_EMBEDDING_MODEL)['dtype']>
const PINNABLE: readonly PinnedDevice[] = ['wasm', 'webgpu', 'cpu', 'auto', 'gpu']

/** The eval driver appends `?backend=wasm` (authoritative) or
 *  `?backend=webgpu` (optional cross-backend delta pass). Unrecognised /
 *  absent → no pin (production-default path, same as /dev/router). */
function readPinnedDevice(): PinnedDevice | null {
  if (typeof window === 'undefined') return null
  const raw = new URLSearchParams(window.location.search).get('backend')
  return raw && (PINNABLE as readonly string[]).includes(raw) ? (raw as PinnedDevice) : null
}

/** Pin the dtype alongside the device so each backend runs its natural arm:
 *  WASM → `q8` (the authoritative production floor), every other device →
 *  `fp32`. Without this, a pinned `?backend=wasm` would inherit the new
 *  production `dtype: 'fp32'` default and measure the WASM+fp32 arm, not the
 *  q8 floor the eval depends on. */
function dtypeForDevice(device: PinnedDevice): PinnedDtype {
  return device === 'wasm' ? 'q8' : 'fp32'
}

export const Route = createFileRoute('/dev/router-eval')({
  component: DevRouterEvalPage,
})

interface EvalInput {
  prompt: string
  conversationState?: ConversationState
}

interface EvalOutput {
  route: RouteDecision['route']
  confidence: number
  path: RouteDecision['path']
  matched: string | null
  durationMs: number | null
}

declare global {
  interface Window {
    __routerEval?: {
      /** Resolves once the embedding worker is warm. */
      ready: Promise<void>
      /** Route a batch; returns one decision per input, order-preserved. */
      route: (records: EvalInput[]) => Promise<EvalOutput[]>
      /** Worker/runtime metrics snapshot (backend, model id, etc.). */
      metrics: () => ReturnType<CompositeRouter['getMetrics']>
    }
  }
}

function DevRouterEvalPage() {
  const routerRef = useRef<CompositeRouter | null>(null)
  if (!routerRef.current) {
    // When the driver pins a backend (?backend=wasm|webgpu), build a
    // dedicated router whose embedding worker is configured with that
    // execution-provider pin — the shared singleton uses production
    // defaults and can't be re-pinned. Unpinned → reuse the singleton.
    const pinned = readPinnedDevice()
    routerRef.current = pinned
      ? new CompositeRouter({
          embedding: new EmbeddingRouter({
            config: { ...DEFAULT_EMBEDDING_MODEL, device: pinned, dtype: dtypeForDevice(pinned) },
          }),
        })
      : getCompositeRouter()
  }
  const router = routerRef.current

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [backend, setBackend] = useState<string>('…')
  const [requested, setRequested] = useState<string>('—')

  useEffect(() => {
    const ready = router
      .ensureWarm()
      .then(() => {
        setStatus('ready')
        setBackend(router.getMetrics().backend ?? 'unknown')
        setRequested(router.getMetrics().requestedDevice ?? 'none')
      })
      .catch((err: unknown) => {
        setStatus('error')
        // Surface so the Playwright driver can fail loudly rather than hang.
        console.error('[router-eval] warm failed', err)
        throw err
      })

    window.__routerEval = {
      ready,
      async route(records: EvalInput[]): Promise<EvalOutput[]> {
        const out: EvalOutput[] = []
        for (const rec of records) {
          const d = await router.route(rec.prompt, rec.conversationState ?? {})
          out.push({
            route: d.route,
            confidence: d.confidence,
            path: d.path,
            matched: d.matched,
            durationMs: d.durationMs ?? null,
          })
        }
        return out
      },
      metrics: () => router.getMetrics(),
    }

    return () => {
      delete window.__routerEval
    }
  }, [router])

  return (
    <main className="mx-auto flex max-w-xl flex-col gap-2 px-4 py-8">
      <h1 className="font-heading text-xl font-semibold">Router eval harness</h1>
      <p className="text-sm text-muted-foreground">
        Headless surface for <code>scripts/router-eval</code>. Exposes the real composite router on{' '}
        <code>window.__routerEval</code> for the Playwright driver. No real model dispatch occurs.
      </p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Status</dt>
        <dd className="font-mono" data-testid="router-eval-status">
          {status}
        </dd>
        <dt className="text-muted-foreground">Execution provider (actual)</dt>
        <dd className="font-mono" data-testid="router-eval-backend">
          {backend}
        </dd>
        <dt className="text-muted-foreground">Requested device</dt>
        <dd className="font-mono">{requested}</dd>
      </dl>
    </main>
  )
}
