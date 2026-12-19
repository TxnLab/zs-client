import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { X } from 'lucide-react'
import {
  SERVER_ERROR_CATALOG,
  toErrorPayload,
  ZsServerError,
  type ErrorBucket,
  type ErrorPayload,
} from '../../stream/error-catalog'
import {
  selectStreamingMessageIdForCurrentConversation,
  streamErrored,
  streamTerminated,
  type TerminalReason,
} from '../../state/conversation/slice'
import {
  getOutgoingRequest,
  getServerOutgoingRequest,
  subscribeOutgoingRequest,
} from '../../stream/dev-request-log'
import type { AppDispatch } from '../../state/store'
import { ComposerBlocker, InlineErrorTile } from '../error-tile'

// Developer-only diagnostic banner. Same amber treatment the original
// ErrorBanner used for `kind: 'developer'`. Gated by `showDevControls` at
// the call site so production never renders it.
export function DevErrorBanner({
  payload,
  onDismiss,
}: {
  payload: ErrorPayload
  onDismiss: () => void
}) {
  return (
    <div
      role="alert"
      data-testid="dev-error-banner"
      data-code={payload.code ?? ''}
      className="mb-3 flex items-start gap-2 whitespace-pre-wrap rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm leading-snug text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <span className="min-w-0 flex-1">{payload.copy}</span>
      <button
        type="button"
        aria-label="Dismiss"
        data-testid="dev-error-banner-dismiss"
        onClick={onDismiss}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-amber-900/70 hover:bg-amber-200/40 dark:text-amber-200/70"
      >
        <X className="size-3.5" />
      </button>
    </div>
  )
}

const sectionTitle = 'mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase'
const chip =
  'rounded border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40'

export function DevPanelSection({
  title,
  children,
  testId,
}: {
  title: string
  children: ReactNode
  testId?: string
}) {
  return (
    <section data-testid={testId} className="border-b border-border py-3 last:border-b-0">
      <h3 className={sectionTitle}>{title}</h3>
      {children}
    </section>
  )
}

// The live `state.error` payload. A per-turn error renders as a tile on the
// latest user message, so one injected into an empty thread has nowhere to
// show and the injector would look broken. This shows the payload, and when
// no real surface is showing it, the tile or blocker it would render, with
// Clear wired to the real dismiss handler so the countdown and dismiss paths work.
export function DevErrorStatePreview({
  payload,
  bucket,
  surfaceVisible,
  onDismiss,
}: {
  payload: ErrorPayload | null
  bucket: ErrorBucket | null
  surfaceVisible: boolean
  onDismiss: () => void
}) {
  if (payload === null) {
    return <p className="text-xs text-muted-foreground">No error in state.</p>
  }
  const surfacePreview =
    bucket === 'turn' ? (
      <InlineErrorTile payload={payload} onRetry={() => {}} onDismiss={onDismiss} />
    ) : bucket === 'blocker' ? (
      <ComposerBlocker payload={payload} onAction={null} onDismiss={onDismiss} />
    ) : null
  return (
    <div
      data-testid="dev-error-state-preview"
      data-bucket={bucket ?? ''}
      data-surface-visible={surfaceVisible ? 'true' : 'false'}
      className="grid gap-2"
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-mono">
          bucket {bucket ?? 'none'} · {surfaceVisible ? 'shown in chat' : 'not shown in chat'}
        </span>
        <button
          type="button"
          data-testid="dev-error-state-preview-dismiss"
          onClick={onDismiss}
          className={chip}
        >
          Clear
        </button>
      </div>
      <pre
        data-testid="dev-error-state-preview-body"
        className="m-0 rounded border border-dashed border-border p-2 font-mono text-xs whitespace-pre-wrap text-muted-foreground"
      >
        {JSON.stringify(
          {
            kind: payload.kind,
            code: payload.code ?? null,
            copy: payload.copy,
            ...(payload.retryAfterAt !== undefined
              ? {
                  retryAfterAt: payload.retryAfterAt,
                  retryAfterInSeconds: Math.max(
                    0,
                    Math.ceil((payload.retryAfterAt - Date.now()) / 1000),
                  ),
                }
              : {}),
          },
          null,
          2,
        )}
      </pre>
      {!surfaceVisible && surfacePreview !== null ? (
        <div data-testid="dev-error-state-preview-surface">{surfacePreview}</div>
      ) : null}
    </div>
  )
}

// Some catalog codes are hard to reach organically (max_output_required needs
// a misconfigured node, context_length_exceeded is blocked by the composer,
// no_operator needs a model nobody serves). Each button builds a
// ZsServerError and sends it down the path a real one takes: toErrorPayload,
// then streamErrored.
export function DevErrorInjector() {
  const dispatch = useDispatch<AppDispatch>()
  const codes = [...Object.keys(SERVER_ERROR_CATALOG), 'unknown_code']
  const inject = (code: string) => {
    const message =
      code === 'unknown_code'
        ? 'something we have not catalogued yet'
        : `simulated ${code} from the proxy`
    // Only rate_limited carries a Retry-After in production, so only it gets
    // one here, long enough to watch the tile's countdown.
    const err = new ZsServerError({
      code,
      message,
      ...(code === 'rate_limited' ? { retryAfterMs: 15_000 } : {}),
    })
    dispatch(streamErrored(toErrorPayload(err)))
  }
  return (
    <div data-testid="dev-error-injector" className="flex flex-wrap gap-1.5">
      {codes.map((c) => (
        <button key={c} type="button" onClick={() => inject(c)} className={chip}>
          {c}
        </button>
      ))}
    </div>
  )
}

export function DevTerminalInjector() {
  const dispatch = useDispatch<AppDispatch>()
  const streamingMessageId = useSelector(selectStreamingMessageIdForCurrentConversation)
  const terminalReasons: Exclude<TerminalReason, 'completed-clean'>[] = [
    'aead-failed',
    'transport-broken',
    'timed-out',
    'upstream-errored',
    'user-aborted',
  ]
  const terminate = (reason: Exclude<TerminalReason, 'completed-clean'>) => {
    if (streamingMessageId === null) return
    dispatch(streamTerminated({ messageId: streamingMessageId, reason }))
  }
  return (
    <div data-testid="dev-terminal-injector" className="grid gap-1.5">
      <div className="flex flex-wrap gap-1.5">
        {terminalReasons.map((r) => (
          <button
            key={r}
            type="button"
            data-reason={r}
            onClick={() => terminate(r)}
            disabled={streamingMessageId === null}
            className={chip}
          >
            {r}
          </button>
        ))}
      </div>
      {streamingMessageId === null ? (
        <p className="text-xs text-muted-foreground">No stream is running.</p>
      ) : null}
    </div>
  )
}

// Long `image_url` data URLs are abbreviated so a pasted screenshot doesn't
// flood the panel.
function abbreviateImageUrls(key: string, value: unknown): unknown {
  if (key === 'image_url' && typeof value === 'string' && value.startsWith('data:image/')) {
    const comma = value.indexOf(',')
    const bytes = comma === -1 ? value.length : value.length - comma - 1
    return `data:image/…;base64,<${bytes} bytes>`
  }
  return value
}

export function DevRequestInspector() {
  const snap = useSyncExternalStore(
    subscribeOutgoingRequest,
    getOutgoingRequest,
    getServerOutgoingRequest,
  )
  const json = useMemo(() => (snap ? JSON.stringify(snap, abbreviateImageUrls, 2) : ''), [snap])
  if (!snap) {
    return (
      <p data-testid="dev-request-inspector" className="text-xs text-muted-foreground">
        No request sent yet.
      </p>
    )
  }
  const input = snap.input
  const messageCount = Array.isArray(input) ? input.length : 0
  return (
    <details data-testid="dev-request-inspector" className="grid gap-2">
      <summary
        data-testid="dev-request-inspector-summary"
        className="cursor-pointer font-mono text-xs text-muted-foreground select-none"
      >
        {String(snap.model ?? 'unknown model')} · {messageCount} msg
      </summary>
      <div className="mt-2 grid gap-2">
        <div>
          <button
            type="button"
            data-testid="dev-request-inspector-copy"
            onClick={() => {
              void navigator.clipboard?.writeText(json)
            }}
            className={chip}
          >
            Copy JSON
          </button>
        </div>
        <pre
          data-testid="dev-request-inspector-body"
          className="m-0 max-h-[50vh] overflow-auto rounded bg-muted p-2 font-mono text-xs break-words whitespace-pre-wrap text-foreground"
        >
          {json}
        </pre>
      </div>
    </details>
  )
}
