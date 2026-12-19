import { useMemo } from 'react'
import { deriveMaxOutputTokens } from '../stream/config'
import { modelInfoAcceptsImageInput, type ModelInfo } from '../stream/operator-details'
import type { ChatMessage } from '../state/conversation/slice'
import { K_TURNS_KEPT_INTACT } from './compaction'
import { decideContextAction, estimateProjectedTokens, projectContextUsage } from './context-window'

export interface UseContextProjectionParams {
  messages: ChatMessage[]
  trimmedDraft: string
  modelInfo: ModelInfo | null
}

/**
 * Context-window projection for the composer gate and the dev meter.
 * Projects the token usage of the conversation-plus-draft, prefers the
 * pinned actuals from the most-recent completed assistant turn as the
 * floor, and resolves the auto-compaction three-way decision
 * (allow / compact / block) into `contextLimitReached`.
 */
export function useContextProjection({
  messages,
  trimmedDraft,
  modelInfo,
}: UseContextProjectionParams) {
  // The active gate reads the operator probe's `contextWindow` and
  // `maxOutputTokens` directly off `sel.modelInfo` — same source the
  // per-turn meter renders against, and the same source the pipeline-
  // side binding gets fed. When the probe hasn't reported a context
  // window (bootstrap, unreachable operator, or an undeclared field on
  // the wire) the gate is suppressed entirely; upstream stays
  // authoritative. The env-var ceilings that used to live here were a
  // pre-network-era fossil and have been removed; `maxOutputTokens` is
  // derived via `deriveMaxOutputTokens` (same helper the pipeline reads
  // through `getStreamEndpointConfig`) so when the probe declares
  // `contextWindow` but not `max_output_tokens` the reservation scales
  // proportionately to the window — a small-window operator (~2K) no
  // longer trips the gate inequality at zero messages.
  const contextWindow = modelInfo?.contextWindow ?? null
  const maxOutputTokens = deriveMaxOutputTokens(
    modelInfo?.contextWindow,
    modelInfo?.maxOutputTokens,
  )
  // Warn-don't-block
  // when the active model declares input_modalities that exclude 'image'. The
  // request is never pre-blocked client-side; the proxy is authoritative.
  // Reads the resolved selection's modelInfo from the catalog directly —
  // the picker's per-operator probe is the single source of truth.
  // `modelInfoAcceptsImageInput` is the single capability predicate: it stays
  // permissive on null / undeclared modalities exactly as the inline check used
  // to, and additionally carves out image-EDIT models — those need an image seed,
  // so warning about the one attachment they require was a false positive.
  const imageModalityUnsupported = !modelInfoAcceptsImageInput(modelInfo)

  // Mirror the meter's projection: include the user's current draft as the
  // turn we're about to send. The submit path trims before dispatch, so do
  // the same here.
  const messagesWithDraft = useMemo(
    () =>
      trimmedDraft.length > 0
        ? [...messages, { role: 'user' as const, content: trimmedDraft }]
        : messages,
    [messages, trimmedDraft],
  )
  const projectedTokens = useMemo(
    () => estimateProjectedTokens(messagesWithDraft),
    [messagesWithDraft],
  )

  // Prefer pinned `usageTokens` from the most-recent completed assistant
  // turn as the floor for the gate's projection — it's the operator-signed
  // (or upstream-reported) carry-over the next turn would start with, so
  // it agrees with the per-turn meter by construction. Char-walk fallback
  // applies when no actuals are available (legacy rows, pre-receipt).
  const lastActualIdx = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'assistant' && m.usageTokens !== null) return i
    }
    return -1
  }, [messages])
  // Read the context-only floor (`contextTokens`, the SDK final-call usage)
  // so a tool-loop turn's inflated billing aggregate can't push the projection
  // over the window. Falls back to usageTokens for legacy rows (both pin
  // together, so the find guard above still holds).
  const lastActualTokensFromMessage =
    lastActualIdx >= 0
      ? (messages[lastActualIdx].contextTokens ?? messages[lastActualIdx].usageTokens)
      : null
  const postActualMessages = useMemo(() => {
    const tail = messages.slice(lastActualIdx + 1)
    return trimmedDraft.length > 0
      ? [...tail, { role: 'user' as const, content: trimmedDraft }]
      : tail
  }, [messages, lastActualIdx, trimmedDraft])
  const contextProjection = useMemo(
    () =>
      projectContextUsage({
        lastActualTokens: lastActualTokensFromMessage,
        postActualMessages,
        fallbackMessages: messagesWithDraft,
      }),
    [lastActualTokensFromMessage, postActualMessages, messagesWithDraft],
  )
  // Auto-compaction three-way decision (allow / compact / block).
  // `cutAvailable` reflects whether a compaction would
  // actually free room — false on short conversations whose entire
  // visible history is the K-turn keep-intact floor. With it, the
  // gate prefers `compact` over `block` whenever a cut exists, which
  // matches the experiment's "try compaction first" intent at the
  // ≥100% band. Without it (very short chats), `block` still fires
  // at 100% to preserve the existing hard-block UX.
  // Cut is available when the slice holds at least
  // K_TURNS_KEPT_INTACT existing user turns: K-1 stay intact, the
  // remainder (≥1) get compacted, and the pending submission is
  // the K-th. Below that floor compaction would violate the
  // keep-intact rule, so the gate falls through to allow / block.
  const cutAvailable = useMemo(() => {
    let count = 0
    for (const m of messages) {
      if (m.role === 'user' && !m.compactedOut) count++
      if (count >= K_TURNS_KEPT_INTACT) return true
    }
    return false
  }, [messages])
  const contextDecision =
    contextWindow !== null && maxOutputTokens !== null
      ? decideContextAction({
          projected: contextProjection.projected,
          maxOutputTokens,
          contextWindow,
          cutAvailable,
        })
      : null
  const contextLimitReached = contextDecision?.action === 'block'

  return {
    contextWindow,
    maxOutputTokens,
    projectedTokens,
    contextProjection,
    contextLimitReached,
    imageModalityUnsupported,
  }
}
