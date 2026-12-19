/**
 * Auto-compaction orchestration.
 *
 * The flow:
 *   1. Identify the cut (see the K-floors below); everything before
 *      it is candidate for compaction.
 *   2. Build a wire-shape input for the summariser: ambient-fact
 *      head + every non-`compactedOut` message strictly before the
 *      cut. Anchors from prior compactions are included so the new
 *      summary builds atop the old summaries rather than re-reading
 *      messages that were already elided.
 *   3. Stream the summary through `runZsStream` against the
 *      active operator + model (same envelope, no new auth). Collect
 *      text deltas into a single string.
 *   4. On stream success: dispatch `conversationCompacted` with the
 *      summary and the ids of the messages to flip — single reducer
 *      call, atomic from the slice's perspective. Return `true`.
 *   5. On any failure (network, refusal, abort): dispatch
 *      `compactionFailed` with an error payload, leave slice +
 *      IDB untouched, return `false`.
 *
 * Tunable bets: the K floors below, and `SUMMARY_PROMPT`.
 */
import type { Dispatch, UnknownAction } from '@reduxjs/toolkit'
import { runZsStream, type RunStreamOptions } from '../stream/pipeline.ts'
import { estimateProjectedTokens } from './context-window.ts'
import {
  compactionCompleted,
  compactionFailed,
  compactionStarted,
  conversationCompacted,
  type ChatMessage,
  type MessageModelAttribution,
} from '../state/conversation/slice.ts'
import {
  buildConversationContextSystem,
  defaultDeveloperContext,
  messagesToWireInput,
  type WireInputItem,
  type WireInputMessage,
} from '../state/conversation/response-item.ts'
import { ZsServerError, payloadFromMessage, toErrorPayload } from '../stream/error-catalog.ts'
import { getGlobalUserPromptSync } from '../state/user-prompt/store.ts'
import { messagesUseConnectors } from '../connectors/connector-name.ts'

/**
 * K counts the pending submission as a turn: K−1 existing user turns (and
 * everything after the oldest of them) stay intact.
 *
 * Auto (K=1, post-submit): no existing turn is kept, so the render is
 * [anchor] [pending user msg] [streaming reply]. Auto frees room for the turn
 * being sent.
 *
 * Manual (K=2, no pending): the newest user turn and the reply after it
 * survive, rendering [anchor] [user M−1] [assistant M]. The user is compacting
 * *now* and keeps the current exchange as a continuity hint. With no K=2 cut,
 * the listener retries at K=1 and folds the whole exchange.
 */
export const K_TURNS_KEPT_INTACT = 1
export const K_TURNS_KEPT_INTACT_MANUAL = 2

/**
 * Third person, so the expanded anchor reads as a description of the
 * conversation rather than a model utterance.
 */
export const SUMMARY_PROMPT = [
  'You are summarising the earlier portion of an ongoing conversation so it',
  'can be elided from the wire payload while preserving continuity for the',
  'next turn. The user retains the original messages locally and may expand',
  'them at any time; your output replaces the earlier turns only on the wire.',
  '',
  'Produce a single concise rollup. Cover (omit any bullet that does not apply):',
  '- Topics discussed and key facts established (constraints, decisions, names,',
  '  identifiers).',
  '- Files, code, links, or artefacts referenced or built up.',
  '- Tasks or follow-ups currently in flight.',
  '- The user’s apparent goals and any preferences they have stated.',
  '',
  'Style:',
  '- Tight, factual, structured (bullet points are fine).',
  '- Third-person ("the user asked about X"; "the assistant explained Y").',
  '- Do not address the user directly.',
  '- Do not add new content; only summarise what has already been said.',
  '- Begin directly with the rollup; no preamble.',
].join('\n')

export interface CompactionPlan {
  /** Messages chronologically before the cut, excluding anchors —
   *  the IDs to flip to `compactedOut: true`. */
  supersededIds: string[]
  /** Wire-shape input for the summariser: ambient-fact head + each
   *  non-`compactedOut` message strictly before the cut, including
   *  prior anchors. */
  summaryInput: WireInputItem[]
  /** Sits between the last superseded message and the first kept one, so
   *  the `createdAt`-sorted selector orders the anchor correctly. */
  anchorCreatedAt: string
  /** True iff there are at least K user turns AND at least one
   *  message before the cut that needs compacting; otherwise the
   *  caller should bail (compaction would be a no-op). */
  cutFound: boolean
}

/**
 * Cheap cut-existence predicate. Returns whether `planCompaction` would find a
 * non-empty cut at the given K WITHOUT building the summariser wire input —
 * safe to call in a per-render memo (no `messagesToWireInput` / item mapping).
 * Mirrors exactly the three bail conditions in `planCompaction` below (too few
 * user turns for K, cut at/before index 0, nothing to supersede). Callers that
 * exclude a pending submission should filter it out of `messages` first, the
 * same way `planCompaction` does, so the boolean matches `cutFound`.
 */
export function hasCompactableCut(messages: ChatMessage[], k: number): boolean {
  const existingKeptCount = Math.max(0, k - 1)
  const visible = messages.filter((m) => !m.compactedOut)
  let cutVisibleIdx: number
  if (existingKeptCount === 0) {
    cutVisibleIdx = visible.length
  } else {
    const userIndicesAsc: number[] = []
    for (let i = visible.length - 1; i >= 0 && userIndicesAsc.length < existingKeptCount; i--) {
      if (visible[i].role === 'user') userIndicesAsc.unshift(i)
    }
    if (userIndicesAsc.length < existingKeptCount) return false
    cutVisibleIdx = userIndicesAsc[0]
  }
  if (cutVisibleIdx <= 0) return false
  for (let i = 0; i < cutVisibleIdx; i++) {
    const m = visible[i]
    if (m.compactionAnchor) continue
    if (m.role !== 'user' && m.role !== 'assistant') continue
    return true
  }
  return false
}

/**
 * Cut rule: the pending submission (if any) is excluded and counts as the K-th
 * turn. Everything visible strictly before the oldest of the K−1 newest
 * remaining user turns (everything visible, at K=1) flips to `compactedOut`,
 * except prior anchors. Those stay visible and expandable, and ride into the
 * summariser's input so the new summary builds on the old.
 */
export function planCompaction(args: {
  messages: ChatMessage[]
  ambientFact: string
  /** Effective user system prompt (per-conversation override, else the
   *  profile-global prompt, else ''). Unlike the product-context sections,
   *  `<user_instructions>` IS included in the summariser input — the summariser
   *  should know the user's standing instructions when deciding what to keep. */
  userInstructions?: string
  k?: number
  /** The just-submitted message. It is already in `args.messages` (the
   *  listener submits before compacting, so the composer clears at once)
   *  but is the pending K-th turn: never rolled into the anchor or the
   *  summary input. */
  pendingMessageId?: string | null
}): CompactionPlan {
  const k = args.k ?? K_TURNS_KEPT_INTACT
  const existingKeptCount = Math.max(0, k - 1)
  const pendingId = args.pendingMessageId ?? null
  const visible = args.messages.filter(
    (m) => !m.compactedOut && (pendingId === null || m.id !== pendingId),
  )
  const empty = (): CompactionPlan => ({
    supersededIds: [],
    summaryInput: [],
    anchorCreatedAt: new Date().toISOString(),
    cutFound: false,
  })

  if (!hasCompactableCut(visible, k)) return empty()

  // For K=1 the cut is the end of `visible`: every existing message rolls up.
  let cutVisibleIdx: number
  if (existingKeptCount === 0) {
    cutVisibleIdx = visible.length
  } else {
    const userIndicesAsc: number[] = []
    for (let i = visible.length - 1; i >= 0 && userIndicesAsc.length < existingKeptCount; i--) {
      if (visible[i].role === 'user') userIndicesAsc.unshift(i)
    }
    if (userIndicesAsc.length < existingKeptCount) {
      return empty()
    }
    cutVisibleIdx = userIndicesAsc[0]
  }
  if (cutVisibleIdx <= 0) return empty()

  const supersededIds: string[] = []
  for (let i = 0; i < cutVisibleIdx; i++) {
    const m = visible[i]
    if (m.compactionAnchor) continue
    if (m.role !== 'user' && m.role !== 'assistant') continue
    supersededIds.push(m.id)
  }
  if (supersededIds.length === 0) return empty()

  // No `<previous_conversation_summary>` section: the summariser is
  // *generating* the rollup, not consuming one. `<user_instructions>` IS
  // included here (unlike platform/active_model) so the summariser respects the
  // user's standing tone/persona/constraints when compressing history.
  const seed = buildConversationContextSystem({
    currentDate: args.ambientFact,
    userInstructions: args.userInstructions,
  })
  const tailForSummary = visible.slice(0, cutVisibleIdx).map((m) => ({
    role: m.role,
    items: m.items,
  }))
  // USER-role, not developer: a trailing developer/system message gets no
  // assistant text from most upstreams (chat models answer user turns), which
  // surfaces as an empty-summary failure.
  const promptMessage: WireInputMessage = {
    role: 'user',
    content: SUMMARY_PROMPT,
  }
  const summaryInput: WireInputItem[] = [
    ...(seed ? [seed] : []),
    ...messagesToWireInput(tailForSummary),
    promptMessage,
  ]

  // 1ms before the floor user turn, so it sorts directly above. With K=1
  // there is no floor: 1ms after the last visible message, which sorts before
  // the pending submission because its createdAt is later than every existing
  // message.
  const cutMessage =
    cutVisibleIdx < visible.length ? visible[cutVisibleIdx] : visible[visible.length - 1]
  const anchorMs =
    cutVisibleIdx < visible.length
      ? new Date(cutMessage.createdAt).getTime() - 1
      : new Date(cutMessage.createdAt).getTime() + 1
  const anchorCreatedAt = new Date(anchorMs).toISOString()

  return {
    supersededIds,
    summaryInput,
    anchorCreatedAt,
    cutFound: true,
  }
}

export type RunStreamFn = typeof runZsStream

export interface RunCompactionArgs {
  conversationId: string
  contextWindow: number | null
  ambientFact?: string
  model?: MessageModelAttribution | null
  k?: number
  /** See `planCompaction`'s `pendingMessageId`. */
  pendingMessageId?: string | null
  // Test seam.
  runStream?: RunStreamFn
}

export interface RunCompactionResult {
  ok: boolean
  reason?: 'no-cut' | 'stream-failed' | 'empty-summary'
}

/**
 * `{ ok: false, reason: 'no-cut' }` when the cut would be a no-op (nothing
 * dispatched). `stream-failed` / `empty-summary` have already dispatched
 * `compactionFailed`, so callers must not retry them.
 */
export function runCompaction(args: RunCompactionArgs): (
  dispatch: Dispatch<UnknownAction>,
  getState: () => {
    conversation: {
      messages: { entities: Record<string, ChatMessage | undefined> }
      conversations: {
        entities: Record<string, { developerContext: string; systemPrompt: string } | undefined>
      }
    }
  },
) => Promise<RunCompactionResult> {
  return async (dispatch, getState) => {
    const state = getState().conversation
    // Today's date, not the one pinned at creation, as in listeners.ts.
    const ambientFact = args.ambientFact ?? defaultDeveloperContext()
    const conv = state.conversations.entities[args.conversationId]
    // Same override-else-global resolution as listeners.ts.
    const promptOverride = (conv?.systemPrompt ?? '').trim()
    const effectiveUserPrompt = promptOverride || getGlobalUserPromptSync()

    const messages = Object.values(state.messages.entities)
      .filter((m): m is ChatMessage => !!m && m.conversationId === args.conversationId)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))

    const plan = planCompaction({
      messages,
      ambientFact,
      userInstructions: effectiveUserPrompt,
      k: args.k,
      pendingMessageId: args.pendingMessageId ?? null,
    })
    if (!plan.cutFound) {
      return { ok: false, reason: 'no-cut' }
    }

    dispatch(compactionStarted({ conversationId: args.conversationId }))

    const runStream = args.runStream ?? runZsStream

    let summary = ''
    const controller = new AbortController()
    const result = await new Promise<RunCompactionResult>((resolve) => {
      const opts: RunStreamOptions = {
        messages: plan.summaryInput,
        contextWindow: args.contextWindow,
        conversationId: args.conversationId,
        signal: controller.signal,
        // No tools (Qwen-class templates wrap the rollup in a `<tool_call>`
        // even when no tool is needed) and no reasoning summaries (wasted on a
        // summariser turn).
        suppressTools: true,
        suppressReasoning: true,
        // The summariser reads the whole history, echoed connector content
        // included, so the connectors attested-only rule applies to it too.
        connectorTainted: messagesUseConnectors(messages),
        onItemOpened: () => {},
        onTextDelta: ({ delta }) => {
          summary += delta
        },
        onReasoningDelta: () => {},
        onToolCallDelta: () => {},
        onItemClosed: () => {},
        onDone: () => {
          const trimmed = summary.trim()
          if (trimmed.length === 0) {
            resolve({ ok: false, reason: 'empty-summary' })
            return
          }
          // So the context ring drops now rather than at the next reply's
          // usage; the last actual tokens no longer describe this shape. Same
          // char-walk as the gate's estimate branch.
          const supersededSet = new Set(plan.supersededIds)
          const survivingForProjection: Array<
            | {
                items: { type: 'text'; id: string; text: string; annotations: [] }[]
              }
            | { items: ChatMessage['items'] }
          > = [
            {
              items: [
                {
                  type: 'text',
                  id: 'anchor-projection-temp',
                  text: trimmed,
                  annotations: [],
                },
              ],
            },
          ]
          // The projection belongs on the newest assistant turn that
          // survives. Taking that id from the walk that builds the
          // projection keeps the value and its target one fact: the
          // reducer pins it and the persistence listener writes it,
          // and neither re-derives which turn it was.
          let survivingAssistantId: string | null = null
          for (const m of messages) {
            if (m.compactedOut) continue
            if (supersededSet.has(m.id)) continue
            survivingForProjection.push({ items: m.items })
            if (m.role === 'assistant') survivingAssistantId = m.id
          }
          const survivingUsageTokens = estimateProjectedTokens(survivingForProjection)
          dispatch(
            conversationCompacted({
              conversationId: args.conversationId,
              summary: trimmed,
              supersededMessageIds: plan.supersededIds,
              model: args.model ?? null,
              anchorCreatedAt: plan.anchorCreatedAt,
              survivingUsageTokens,
              survivingAssistantId,
            }) as unknown as UnknownAction,
          )
          dispatch(
            compactionCompleted({
              conversationId: args.conversationId,
            }) as unknown as UnknownAction,
          )
          resolve({ ok: true })
        },
        onError: (err) => {
          resolve({ ok: false, reason: 'stream-failed' })
          // Surface to the composer via the standard error banner. A summary
          // input that is itself too long keeps its code, so the composer
          // shows the too-long card (with its new-chat action) rather than a
          // plain banner.
          const tooLong = err instanceof ZsServerError && err.code === 'context_length_exceeded'
          dispatch(
            compactionFailed({
              conversationId: args.conversationId,
              error: tooLong
                ? toErrorPayload(err)
                : payloadFromMessage(
                    `Compaction failed: ${err instanceof Error ? err.message : String(err)}. ` +
                      'Start a new conversation or trim manually.',
                  ),
            }) as unknown as UnknownAction,
          )
        },
      }
      runStream(opts)
    })

    if (result.ok) return result

    if (result.reason === 'empty-summary') {
      dispatch(
        compactionFailed({
          conversationId: args.conversationId,
          error: payloadFromMessage(
            'Compaction returned an empty summary. Start a new conversation or trim manually.',
          ),
        }) as unknown as UnknownAction,
      )
    }
    return result
  }
}
