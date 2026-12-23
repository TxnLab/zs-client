import type {
  Dispatch,
  PayloadAction,
  TypedStartListening,
  UnknownAction,
  UnsubscribeListener,
} from '@reduxjs/toolkit'
import {
  deleteConversationRecord,
  deleteMessageRecord,
  persistConversation,
  persistMessage,
  type EncryptionCodec,
} from '../../persistence/index.ts'
import { journalDelete, noteDirty } from '../../persistence/mirror/engine.ts'
import type { ChangedRegisters } from '../../persistence/mirror/push.ts'
import {
  assistantMessageRegenerated,
  conversationCompacted,
  conversationCreated,
  conversationDeleted,
  conversationPinned,
  conversationRenamed,
  conversationUnpinned,
  conversationSystemPromptSet,
  conversationConnectorsSet,
  conversationConnectorTrusted,
  connectorCallDecided,
  imageEditFromLightboxRequested,
  viewerEditHeldToAttested,
  messageReceiptApplied,
  streamErrored,
  streamTerminated,
  ticketSettleConfirmed,
  tokenUsageReported,
  userMessageEdited,
  userMessageSubmitted,
  type ChatMessage,
  type Conversation,
  type ConversationState,
} from './slice.ts'
import { payloadFromMessage } from '../../stream/error-catalog.ts'
import { requestBalanceRefresh } from '../balance-refresh.ts'
import { requestFreeQuotaRefresh } from '../free-quota-refresh.ts'

interface MinimalState {
  conversation: ConversationState
}

// Mirrors slice.ts:collectFromHereOnward but operates on the pre-reducer
// snapshot (via getOriginalState) since the post-reducer state no longer
// has the dropped messages.
function collectFromHereOnward(state: ConversationState, target: ChatMessage): string[] {
  const out: string[] = [target.id]
  for (const id of state.messages.ids as string[]) {
    if (id === target.id) continue
    const m = state.messages.entities[id]
    if (!m) continue
    if (m.conversationId !== target.conversationId) continue
    if (m.createdAt > target.createdAt) out.push(m.id)
  }
  return out
}

export interface PersistenceLogger {
  warn?: (msg: string, cause?: unknown) => void
  error?: (msg: string, cause?: unknown) => void
}

const defaultLogger: PersistenceLogger = {
  warn: (msg, cause) => typeof console !== 'undefined' && console.warn(msg, cause),
  error: (msg, cause) => typeof console !== 'undefined' && console.error(msg, cause),
}

// ─── Persistence-listener factory ───────────────────────────────────

// One IDB write (or delete) the factory knows how to execute. Listeners
// declare *what* to persist as a list of ops; the factory owns the shared
// sequential-await/try/catch plumbing. Ops run in list order, matching the
// write ordering each listener previously hand-rolled.
export type PersistOp =
  | { kind: 'putMessage'; message: ChatMessage }
  | {
      kind: 'putConversation'
      conversation: Conversation
      /** Which editable fields moved, when the listener knows. Folder-mirror
       *  hint only — see the `changed` note in persistence/mirror/push.ts. */
      changed?: ChangedRegisters
    }
  | {
      kind: 'deleteMessage'
      id: string
      /** Lets a cross-device tombstone name the chat the message belonged to. */
      conversationId?: string
    }
  | { kind: 'deleteConversation'; id: string }

async function runPersistOp(codec: EncryptionCodec, op: PersistOp): Promise<void> {
  switch (op.kind) {
    case 'putMessage': {
      const record = await persistMessage(codec, op.message)
      // Latency hint only. The mirror's reconciler would find this record on
      // its next pass regardless, which is what keeps write paths that never
      // heard of it — chat forking, backup restore, the account carry — from
      // silently failing to sync.
      noteDirty('msg', record.id)
      return
    }
    case 'putConversation': {
      const record = await persistConversation(codec, op.conversation)
      noteDirty('conv', record.id, op.changed)
      return
    }
    case 'deleteMessage':
      // Journalled BEFORE the record leaves IndexedDB. The reconciler is
      // forbidden from inferring deletion from absence — an evicted store
      // would otherwise wipe the user's history everywhere — so this journal
      // is the ONLY thing that carries a deletion to their other devices.
      // Crashing between the two leaves a tombstone for a record that still
      // exists locally, which the next pass simply deletes. The reverse order
      // could lose the deletion outright.
      //
      // Swallowed rather than awaited into the op's failure path: the user
      // asked for this record to be gone, and a folder that is unreachable is
      // no reason to refuse them. Losing cross-device propagation is
      // recoverable (they can delete again on the other device); refusing the
      // delete is not what they asked for. `journalDelete` already handles its
      // own failures — this guard is here so that stays true if it ever stops.
      await journalDelete('msg', op.id, op.conversationId).catch(() => {})
      await deleteMessageRecord(op.id)
      return
    case 'deleteConversation':
      await journalDelete('conv', op.id).catch(() => {})
      await deleteConversationRecord(op.id)
      return
  }
}

interface ActionCreatorLike<P> {
  match: (action: unknown) => action is PayloadAction<P>
}

type CollectResult = PersistOp[] | null | Promise<PersistOp[] | null>

// Error policy when collecting or executing ops throws:
// - 'dispatch': logger.error + streamErrored banner — stream-coupled writes
//   whose loss the user must see.
// - 'warn': logger.warn only — supplementary re-persists that must not unwind
//   an in-flight stream.
type ErrorPolicy = { onError: 'warn' } | { onError: 'dispatch'; failureMessage: string }

// Which state snapshot(s) `collectOps` receives. 'pre-reducer' is for
// eviction flows that must enumerate entities the reducer already dropped;
// 'pre-and-post' additionally reads the post-reducer entities to re-persist;
// 'payload-only' is for listeners that never touch slice state.
type StateRead<P> =
  | {
      stateRead: 'post-reducer'
      collectOps: (ctx: {
        payload: P
        state: ConversationState
        logger: PersistenceLogger
      }) => CollectResult
    }
  | {
      stateRead: 'pre-reducer'
      collectOps: (ctx: {
        payload: P
        priorState: ConversationState
        logger: PersistenceLogger
      }) => CollectResult
    }
  | {
      stateRead: 'pre-and-post'
      collectOps: (ctx: {
        payload: P
        priorState: ConversationState
        state: ConversationState
        logger: PersistenceLogger
      }) => CollectResult
    }
  | {
      stateRead: 'payload-only'
      collectOps: (ctx: { payload: P; logger: PersistenceLogger }) => CollectResult
    }

export type PersistenceListenerConfig<P> = {
  actionCreator: ActionCreatorLike<P>
  /** Log line for the catch path; the level is set by `onError`. */
  logMessage: string
} & ErrorPolicy &
  StateRead<P>

// Shared effect shape: collect ops from the declared state snapshot, run
// them sequentially, route any failure through the declared error policy.
// Returning `null` from `collectOps` skips the listener silently (entity
// not found), exactly like the early `return`s the listeners used to have.
export function createPersistenceListener<
  S extends MinimalState,
  D extends Dispatch<UnknownAction>,
  P,
>(
  startListening: TypedStartListening<S, D>,
  codec: EncryptionCodec,
  logger: PersistenceLogger,
  config: PersistenceListenerConfig<P>,
): UnsubscribeListener {
  return startListening({
    matcher: config.actionCreator.match,
    effect: async (action, api) => {
      const payload = action.payload
      try {
        let ops: PersistOp[] | null
        switch (config.stateRead) {
          case 'post-reducer':
            ops = await config.collectOps({
              payload,
              logger,
              state: api.getState().conversation,
            })
            break
          case 'pre-reducer':
            ops = await config.collectOps({
              payload,
              logger,
              priorState: api.getOriginalState().conversation,
            })
            break
          case 'pre-and-post':
            ops = await config.collectOps({
              payload,
              logger,
              priorState: api.getOriginalState().conversation,
              state: api.getState().conversation,
            })
            break
          case 'payload-only':
            ops = await config.collectOps({ payload, logger })
            break
        }
        if (!ops) return
        for (const op of ops) {
          await runPersistOp(codec, op)
        }
      } catch (err) {
        if (config.onError === 'dispatch') {
          logger.error?.(config.logMessage, err)
          api.dispatch(
            streamErrored(
              payloadFromMessage(`${config.failureMessage}: ${String(err)}`),
            ) as unknown as UnknownAction,
          )
        } else {
          logger.warn?.(config.logMessage, err)
        }
      }
    },
  })
}

export function registerPersistenceListeners<
  S extends MinimalState,
  D extends Dispatch<UnknownAction>,
>(
  startListening: TypedStartListening<S, D>,
  codec: EncryptionCodec,
  logger: PersistenceLogger = defaultLogger,
): UnsubscribeListener {
  // Privacy invariant: ciphertext in IDB must survive sessionCleared so
  // warm-restart rehydrates it. The slice-reset action only clears
  // in-memory cleartext; do not cascade the wipe into IDB. New listeners
  // wired up here MUST NOT match `sessionCleared` (or any session-end
  // action that joins the family). Each listener below is per-action
  // (`actionCreator: ...`), which gives us an explicit-over-implicit
  // shape.
  const unsubs: UnsubscribeListener[] = []

  const register = <P>(config: PersistenceListenerConfig<P>): void => {
    unsubs.push(createPersistenceListener(startListening, codec, logger, config))
  }

  register({
    actionCreator: conversationCreated,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation failed',
    failureMessage: 'Failed to persist conversation',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      return [{ kind: 'putConversation', conversation: conv }]
    },
  })

  register({
    actionCreator: userMessageSubmitted,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist user message failed',
    failureMessage: 'Failed to persist message',
    collectOps: ({ state, payload }) => {
      const message = state.messages.entities[payload.id]
      const conv = state.conversations.entities[payload.conversationId]
      if (!message || !conv) return null
      return [
        { kind: 'putMessage', message },
        { kind: 'putConversation', conversation: conv },
      ]
    },
  })

  register({
    actionCreator: imageEditFromLightboxRequested,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist edit-lightbox user message failed',
    failureMessage: 'Failed to persist message',
    collectOps: ({ state, payload }) => {
      const message = state.messages.entities[payload.id]
      const conv = state.conversations.entities[payload.conversationId]
      if (!message || !conv) return null
      return [
        { kind: 'putMessage', message },
        { kind: 'putConversation', conversation: conv },
      ]
    },
  })

  register({
    actionCreator: viewerEditHeldToAttested,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist attested-only edit failed',
    failureMessage: 'Failed to persist message',
    collectOps: ({ state, payload }) => {
      const message = state.messages.entities[payload.messageId]
      return message ? [{ kind: 'putMessage', message }] : null
    },
  })

  register({
    actionCreator: streamTerminated,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist terminal message failed',
    failureMessage: 'Failed to persist message',
    collectOps: ({ state, payload }) => {
      const message = state.messages.entities[payload.messageId]
      if (!message) return null
      const conv = state.conversations.entities[message.conversationId]
      const ops: PersistOp[] = [{ kind: 'putMessage', message }]
      if (conv) ops.push({ kind: 'putConversation', conversation: conv })
      return ops
    },
  })

  // A connector call's outcome can land after the turn's terminal snapshot: a
  // Stop ends the turn first, and the prompt's rejection records "not run" a
  // moment later. Re-persist then, so a reload doesn't show a lookup that
  // never ran as done. Mid-stream, the terminal snapshot will carry it.
  register({
    actionCreator: connectorCallDecided,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist connector decision failed',
    failureMessage: 'Failed to persist message',
    collectOps: ({ state, payload }) => {
      const message = state.messages.entities[payload.messageId]
      if (!message || message.terminalReason === null) return null
      return [{ kind: 'putMessage', message }]
    },
  })

  // Receipt verification is not ordered against streamTerminated (the SDK
  // reports the receipt after the response's last frame). The terminal-snapshot persisted above might predate the
  // microUsdcCharged write, so re-persist on the receipt action to make
  // the pinned charge survive a reload. A failed re-persist silently loses
  // the pinned charge on reload — billing-adjacent, so the user must see it.
  register({
    actionCreator: messageReceiptApplied,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist receipt update failed',
    failureMessage: 'Failed to persist receipt',
    collectOps: ({ state, payload }) => {
      const message = state.messages.entities[payload.messageId]
      if (!message) return null
      return [{ kind: 'putMessage', message }]
    },
  })

  // Balance-refresh signal: re-read the deposit-account vUSDC balance once
  // the turn's settle is submitted. We deliberately do NOT key this off the
  // receipt (which lands at return-of-turn): at that point only the open()
  // reserve has posted, so the balance still reflects the full reserve debit.
  // settle() refunds the unused portion of that reserve, and the refund only
  // lands when the settle group commits. The SDK reports the settle's submit,
  // not its confirmation, so this read can still beat the refund and show the
  // over-debited figure; the 30s poll corrects it. Waiting for the submit at
  // least keeps the read off the window where no settle exists yet. Routed
  // through `requestBalanceRefresh`, which additionally no-ops while ANY
  // settlement window is still open (parallel turns) — the
  // `ticketSettleConfirmed` reducer closes this window before this effect
  // runs, so the last window's submit sees count 0 and fires a single
  // refresh. No-op when the React tree hasn't mounted
  // the QueryClient yet (early-boot or post-logout). Not a persistence
  // listener — no IDB write — so it stays outside the factory.
  unsubs.push(
    startListening({
      actionCreator: ticketSettleConfirmed,
      effect: () => {
        requestBalanceRefresh()
        // A free turn's `used` increments at open() but leaves the balance
        // untouched; re-read the free allowance here too so the proactive
        // count follows the same confirm-gated cadence as the balance.
        requestFreeQuotaRefresh()
      },
    }),
  )

  // Per-turn usage frame: when a `response.completed.usage` payload
  // lands, the slice pins the prompt+completion sum onto the
  // assistant message's `usageTokens` field. The terminal-snapshot
  // already-persisted may predate the usage write (when `onUsage`
  // arrives after `onDone`) — re-persist on this action so the
  // per-turn ContextMeter divisor source survives reload. Same shape
  // as the receipt listener above.
  register({
    actionCreator: tokenUsageReported,
    stateRead: 'post-reducer',
    onError: 'warn',
    logMessage: 'persist usage update failed',
    collectOps: ({ state, payload }) => {
      const id = payload.messageId
      if (!id) return null
      const message = state.messages.entities[id]
      if (!message) return null
      return [{ kind: 'putMessage', message }]
    },
  })

  // Regenerate flow: the reducer dropped the target assistant message
  // plus every later message in the same conversation from in-memory
  // state; mirror the eviction set to IDB so a reload doesn't
  // resurrect any of them alongside the replacement turn. The new
  // assistant message persists through the existing `streamTerminated`
  // listener once the fresh stream lands. We read the pre-reducer
  // state to enumerate the target + downstream IDs since the
  // post-reducer state no longer has them.
  register({
    actionCreator: assistantMessageRegenerated,
    stateRead: 'pre-reducer',
    onError: 'dispatch',
    logMessage: 'persist regenerate delete failed',
    failureMessage: 'Failed to evict message',
    collectOps: ({ priorState, payload }) => {
      const target = priorState.messages.entities[payload.messageId]
      if (!target) return null
      return collectFromHereOnward(priorState, target).map((id): PersistOp => ({
        kind: 'deleteMessage',
        id,
        conversationId: target.conversationId,
      }))
    },
  })

  // Edit flow: the reducer replaced the target user message's items in
  // place and dropped every later message in the same conversation.
  // Mirror to IDB: re-persist the edited message + conversation entity
  // (updatedAt bumped), then delete every downstream message record.
  // The fresh assistant turn the listener kicks off persists via the
  // existing `streamTerminated` listener once it lands.
  register({
    actionCreator: userMessageEdited,
    stateRead: 'pre-and-post',
    onError: 'dispatch',
    logMessage: 'persist edited user message failed',
    failureMessage: 'Failed to persist edit',
    collectOps: ({ priorState, state, payload }) => {
      const target = priorState.messages.entities[payload.messageId]
      if (!target) return null
      // Pre-reducer downstream IDs (exclude the target itself — the
      // target survives the reducer as an in-place update).
      const downstream = collectFromHereOnward(priorState, target).filter((id) => id !== target.id)
      const updated = state.messages.entities[payload.messageId]
      const conv = state.conversations.entities[payload.conversationId]
      const ops: PersistOp[] = []
      if (updated) ops.push({ kind: 'putMessage', message: updated })
      if (conv) ops.push({ kind: 'putConversation', conversation: conv })
      for (const id of downstream) {
        ops.push({ kind: 'deleteMessage', id, conversationId: payload.conversationId })
      }
      return ops
    },
  })

  // Auto-compaction: mirror the wholesale messages-array transformation
  // to IDB. We persist the new anchor, re-persist every superseded
  // message (their `compactedOut` flip rides inside the AEAD priv
  // blob), re-persist the surviving assistant turn the reducer
  // re-pinned to the post-compaction projection (else a reload
  // hydrates its pre-compaction usage, and the meter and the gate's
  // actuals floor revert), and re-persist the conversation entity to
  // bump its `updatedAt`. The reducer is atomic from the slice's perspective —
  // we replay the writes in the same order so a partial-failure leaves
  // IDB in a recoverable shape (the conversation's record is
  // re-encrypted last; any earlier failure surfaces via streamErrored
  // and the user sees the originating-tab banner).
  register({
    actionCreator: conversationCompacted,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist compaction failed',
    failureMessage: 'Failed to persist compaction',
    collectOps: ({ state, payload }) => {
      const anchor = state.messages.entities[payload.anchorId]
      const conv = state.conversations.entities[payload.conversationId]
      if (!anchor || !conv) return null
      const ops: PersistOp[] = [{ kind: 'putMessage', message: anchor }]
      for (const id of payload.supersededMessageIds) {
        const m: ChatMessage | undefined = state.messages.entities[id]
        if (!m) continue
        ops.push({ kind: 'putMessage', message: m })
      }
      if (payload.survivingAssistantId !== null) {
        const surviving = state.messages.entities[payload.survivingAssistantId]
        if (surviving) ops.push({ kind: 'putMessage', message: surviving })
      }
      ops.push({ kind: 'putConversation', conversation: conv })
      return ops
    },
  })

  // User-initiated rename: re-encrypt the conversation record so the
  // new title survives reload. No-op safe — the reducer ignores
  // matching-title dispatches, so the listener never sees a redundant
  // write. Same shape as the existing `conversationCreated` listener.
  register({
    actionCreator: conversationRenamed,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation rename failed',
    failureMessage: 'Failed to persist rename',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      // A rename moves only the title. Naming that lets the folder mirror
      // stamp one register instead of all four, so a rename here and a pin on
      // another device reconcile to both rather than to whichever pushed last.
      return [{ kind: 'putConversation', conversation: conv, changed: ['title'] }]
    },
  })

  // User-initiated pin/unpin: re-encrypt the conversation record so the
  // new `pinnedAt` survives reload. No-op safe — the reducers ignore
  // redundant dispatches (already-pinned / already-unpinned), so the
  // listener never sees a redundant write. Same shape as the rename
  // listener above.
  register({
    actionCreator: conversationPinned,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation pin failed',
    failureMessage: 'Failed to persist pin',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      return [{ kind: 'putConversation', conversation: conv, changed: ['pinnedAt'] }]
    },
  })
  register({
    actionCreator: conversationUnpinned,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation unpin failed',
    failureMessage: 'Failed to persist unpin',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      return [{ kind: 'putConversation', conversation: conv, changed: ['pinnedAt'] }]
    },
  })

  // Connectors turned on or off for a chat from the + menu. No register of its
  // own: the list rides `body` in the folder mirror, so two devices editing
  // it concurrently resolve to whichever pushed the newer body.
  register({
    actionCreator: conversationConnectorsSet,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation connectors failed',
    failureMessage: 'Failed to save connectors for this chat',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      return [{ kind: 'putConversation', conversation: conv, changed: ['body'] }]
    },
  })

  // "Always allow in this chat": same storage as the list above.
  register({
    actionCreator: conversationConnectorTrusted,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation connector trust failed',
    failureMessage: 'Failed to save "Always allow" for this chat',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      return [{ kind: 'putConversation', conversation: conv, changed: ['body'] }]
    },
  })

  // User-edited per-conversation system-prompt override: re-encrypt the record
  // so the new `systemPrompt` (which rides the priv blob) survives reload. No-op
  // safe — the reducer ignores unchanged-value dispatches. Same shape as the
  // pin/rename listeners above.
  register({
    actionCreator: conversationSystemPromptSet,
    stateRead: 'post-reducer',
    onError: 'dispatch',
    logMessage: 'persist conversation system-prompt override failed',
    failureMessage: 'Failed to persist instructions',
    collectOps: ({ state, payload }) => {
      const conv = state.conversations.entities[payload.id]
      if (!conv) return null
      return [{ kind: 'putConversation', conversation: conv, changed: ['systemPrompt'] }]
    },
  })

  // Per-conversation delete: mirror the in-memory removal to IDB. Unlike
  // `sessionCleared`, which intentionally leaves ciphertext in place for
  // warm-restart, an explicit user delete should evict the ciphertext too.
  register({
    actionCreator: conversationDeleted,
    stateRead: 'payload-only',
    onError: 'dispatch',
    logMessage: 'persist conversation delete failed',
    failureMessage: 'Failed to delete conversation',
    collectOps: ({ payload }) => [{ kind: 'deleteConversation', id: payload.id }],
  })

  return (() => {
    for (const u of unsubs) u()
  }) as UnsubscribeListener
}
