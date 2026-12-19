import { AlertCircle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { ErrorPayload } from '../stream/error-catalog'
import { InlineHelpUsDebug } from '../diagnostics/help-us-debug'
import { AssistantAvatar } from './assistant-avatar'
import { StatusBlock } from './status-block'

// An error that fired pre-seat (no assistant turn was created), drawn where the
// reply would have been: the avatar and name of the model the user picked, then
// the same status block a seated failure ends with. When a seated assistant turn
// carries the failure, that turn's own block takes precedence and this one
// suppresses itself — see `showInlineErrorTile` in Chat.
export function InlineErrorTile({
  payload,
  modelId = null,
  onRetry,
  onDismiss,
}: {
  payload: ErrorPayload
  /** The composer's model, which Retry will use. Null in Auto, where the turn
   *  never routed and any name shown would be a guess. */
  modelId?: string | null
  onRetry: (() => void) | null
  onDismiss: () => void
}) {
  const { title, body } = splitCatalogCopy(payload.copy)
  return (
    <section
      role="alert"
      data-testid="chat-error-tile"
      data-code={payload.code ?? ''}
      className="flex w-full justify-start gap-3"
    >
      <AssistantAvatar modelId={modelId} />
      <div className="flex min-w-0 flex-1 flex-col">
        {modelId !== null ? (
          <div className="flex h-8 items-center text-sm font-semibold text-foreground">
            {modelId}
          </div>
        ) : null}
        <StatusBlock
          data-testid="chat-error-status"
          className={modelId !== null ? 'mt-0.5' : undefined}
          title={title}
          body={body}
          extra={<InlineHelpUsDebug />}
          onRetry={onRetry}
          retryAfterAt={payload.retryAfterAt}
          onDismiss={onDismiss}
          retryTestId="chat-error-retry"
          dismissTestId="chat-error-dismiss"
        />
      </div>
    </section>
  )
}

// Catalog copy is one string, usually what happened then what to do. The block
// leads with the first sentence and mutes the rest. Copy with no sentence break
// stays whole as the title.
export function splitCatalogCopy(copy: string): { title: string; body: string | null } {
  const match = /^(.+?[.!?])\s+(\S[\s\S]*)$/.exec(copy.trim())
  return match ? { title: match[1], body: match[2] } : { title: copy, body: null }
}

// Blocker banner rendered above the composer card. State the user has to
// change before any further send can succeed: sign in, or start a new chat.
// The composer's own `canSend` gate (contextLimitReached, !selectionReady)
// is unchanged — this banner just makes the *reason* visible rather than
// the textarea silently being unsendable.
export function ComposerBlocker({
  payload,
  onAction,
  onDismiss,
}: {
  payload: ErrorPayload
  onAction: (() => void) | null
  onDismiss: () => void
}) {
  const actionLabel = payload.code === 'context_length_exceeded' ? 'Start new chat' : null
  return (
    <div
      role="alert"
      data-testid="composer-blocker"
      data-code={payload.code ?? ''}
      className="mb-2 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm leading-snug text-destructive"
    >
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-1 whitespace-pre-wrap">{payload.copy}</p>
      {onAction && actionLabel ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="composer-blocker-action"
          onClick={onAction}
          className="h-7 shrink-0 border-destructive/40 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          {actionLabel}
        </Button>
      ) : null}
      <button
        type="button"
        aria-label="Dismiss"
        data-testid="composer-blocker-dismiss"
        onClick={onDismiss}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded text-destructive hover:bg-destructive/15"
      >
        <X className="size-3.5" />
      </button>
    </div>
  )
}
