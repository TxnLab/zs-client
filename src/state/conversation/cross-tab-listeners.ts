import type {
  Dispatch,
  TypedStartListening,
  UnknownAction,
  UnsubscribeListener,
} from '@reduxjs/toolkit'
import {
  conversationCompacted,
  conversationHistoryRewritten,
  conversationsMerged,
  sessionCleared,
  type ConversationState,
} from './slice.ts'
import {
  hydrate,
  loadMessagesForConversation,
  type EncryptionCodec,
} from '../../persistence/index.ts'
import { toChatMessage } from './actions.ts'

/**
 * Cross-tab session-lifecycle channel. Owned by this module.
 *
 * Published message types:
 *   - `{ type: 'sessionCleared' }` — session end, slice reset.
 *   - `{ type: 'historyRewritten', conversationId }` — wholesale
 *     messages-array transformation in the originating tab (today
 *     only fired by the auto-compaction flow). Receiving tabs re-
 *     load the conversation's messages from IDB and replace their
 *     local copy via `conversationHistoryRewritten`.
 *
 * Future consumers (e.g. cross-tab state sync) join this channel
 * by extending the `SessionChannelMessage` union — do not create a
 * second channel for additional session-lifecycle traffic.
 */
export const SESSION_CHANNEL = 'hayai-session'

export type SessionChannelMessage =
  | { type: 'sessionCleared' }
  | { type: 'historyRewritten'; conversationId: string }
  /**
   * The folder mirror applied records from another device to IDB. Only the
   * leader tab runs the mirror (it holds an exclusive Web Lock), so the other
   * tabs learn about ingested history here and re-read it from IDB
   * themselves — they need no folder access of their own.
   */
  | { type: 'mirrorIngested'; conversationIds: string[]; removedIds: string[] }

interface MinimalState {
  conversation: ConversationState
}

export type ChannelFactory = (name: string) => BroadcastChannel

const defaultChannelFactory: ChannelFactory = (name) => new BroadcastChannel(name)

/**
 * Wires the cross-tab `sessionCleared` propagation:
 *   - When `sessionCleared` (without `meta.fromBroadcast`) dispatches in
 *     this tab, publish `{type: 'sessionCleared'}` to the channel.
 *   - When `{type: 'sessionCleared'}` arrives from another tab, dispatch
 *     `sessionCleared({ fromBroadcast: true })` against this tab's slice.
 *
 * The `fromBroadcast` flag suppresses republish on the receiving tab so
 * the channel doesn't ping-pong between instances.
 *
 * Returns an unsubscribe function that removes the channel listener,
 * closes the channel, and detaches the Redux listener-middleware effect.
 */
export interface CrossTabOptions {
  /** Optional encryption codec used to re-load messages on a
   *  `historyRewritten` event. When omitted (e.g. dev surfaces that
   *  don't enable the cross-tab rewrite flow), the receiving tab
   *  ignores `historyRewritten` and only acts on `sessionCleared`. */
  codec?: EncryptionCodec
  channelFactory?: ChannelFactory
}

export function registerCrossTabListeners<
  S extends MinimalState,
  D extends Dispatch<UnknownAction>,
>(
  startListening: TypedStartListening<S, D>,
  dispatch: D,
  options: CrossTabOptions | ChannelFactory = {},
): () => void {
  // Back-compat: callers pre-dating the auto-compaction broadcast pass
  // a bare `channelFactory` directly. Normalize into the options shape
  // so both call shapes work.
  const opts: CrossTabOptions =
    typeof options === 'function' ? { channelFactory: options } : options
  const channel = (opts.channelFactory ?? defaultChannelFactory)(SESSION_CHANNEL)

  const unsubs: UnsubscribeListener[] = []

  const onMessage = (event: MessageEvent<SessionChannelMessage>) => {
    const data = event.data
    if (!data) return
    if (data.type === 'sessionCleared') {
      dispatch(sessionCleared({ fromBroadcast: true }) as unknown as UnknownAction)
      return
    }
    if (data.type === 'historyRewritten') {
      // Receiving tab needs to read the freshly-persisted shape from
      // IDB and replace its in-memory copy. Without a codec we can't
      // decrypt — skip gracefully. (Production-shape provider always
      // supplies the codec; tests that don't can opt out by omitting
      // the codec entirely.)
      const codec = opts.codec
      if (!codec) return
      void (async () => {
        try {
          const messages = await loadMessagesForConversation(codec, data.conversationId)
          dispatch(
            conversationHistoryRewritten({
              conversationId: data.conversationId,
              messages: messages.map(toChatMessage),
              fromBroadcast: true,
            }) as unknown as UnknownAction,
          )
        } catch {
          // Re-load failure leaves the receiving tab's local copy
          // intact — divergence will resolve on the next user action
          // that touches IDB. No surfaced error.
        }
      })()
      return
    }
    if (data.type === 'mirrorIngested') {
      const codec = opts.codec
      if (!codec) return
      void (async () => {
        try {
          // Conversation metadata first, so a chat that arrived from another
          // device shows up in the rail even if its messages are not loaded.
          const { conversations } = await hydrate(codec)
          const merged = conversations.filter((c) => data.conversationIds.includes(c.id))
          if (merged.length > 0 || data.removedIds.length > 0) {
            dispatch(
              conversationsMerged({
                conversations: merged,
                removedIds: data.removedIds,
              }) as unknown as UnknownAction,
            )
          }
        } catch {
          // Same posture as `historyRewritten`: a failed refresh leaves this
          // tab's copy intact and resolves on the next pass.
        }
      })()
      return
    }
  }
  channel.addEventListener('message', onMessage)

  unsubs.push(
    startListening({
      actionCreator: sessionCleared,
      effect: (action) => {
        if (action.meta?.fromBroadcast) return
        const message: SessionChannelMessage = { type: 'sessionCleared' }
        channel.postMessage(message)
      },
    }),
  )

  // Originating-tab side of the auto-compaction broadcast. Receiving
  // tabs re-load from IDB. KNOWN RACE: the listener middleware starts
  // every matching effect without awaiting the previous one, so this
  // posts while the persistence listener's writes for the same action
  // are still in flight — a fast receiver can read the pre-compaction
  // records. Its next reload or broadcast repairs it.
  unsubs.push(
    startListening({
      actionCreator: conversationCompacted,
      effect: (action) => {
        const message: SessionChannelMessage = {
          type: 'historyRewritten',
          conversationId: action.payload.conversationId,
        }
        channel.postMessage(message)
      },
    }),
  )

  return () => {
    channel.removeEventListener('message', onMessage)
    channel.close()
    for (const u of unsubs) u()
  }
}

/**
 * Tell the other tabs that folder records landed in IDB.
 *
 * Fire-and-forget on its own short-lived channel rather than reusing the
 * registered one: the mirror engine runs outside the listener middleware (it
 * is driven by timers and window events, not by actions), so it has no handle
 * on the channel `registerCrossTabListeners` created. It still joins the same
 * `hayai-session` channel, per that channel's rule that session-lifecycle
 * traffic must not fork into a second one.
 */
export function publishMirrorIngested(
  conversationIds: string[],
  removedIds: string[],
  channelFactory: ChannelFactory = defaultChannelFactory,
): void {
  if (conversationIds.length === 0 && removedIds.length === 0) return
  if (typeof BroadcastChannel === 'undefined') return
  try {
    const channel = channelFactory(SESSION_CHANNEL)
    const message: SessionChannelMessage = { type: 'mirrorIngested', conversationIds, removedIds }
    channel.postMessage(message)
    channel.close()
  } catch {
    // A tab that cannot broadcast still applied the records locally; the
    // other tabs pick them up on their next hydrate.
  }
}
