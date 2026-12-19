// Store listeners that keep the in-memory body-search index warm for the life
// of a session and drop it on teardown. Registered unconditionally (codec-free)
// alongside registerConversationListeners in src/state/provider.tsx.
//
// The index only maintains itself once it has been built (the first body
// search): each `syncConversation` early-returns while `!isBuilt()`, so before
// anyone searches this is nearly free. After a build, every committed turn /
// edit / compaction re-syncs its conversation from the slice's cleartext (no
// decrypt), and `sessionCleared` clears the whole index — the same in-memory
// cleartext teardown the conversation slice itself performs on logout/lock.
//
// We re-sync the WHOLE conversation on each trigger rather than diffing: it's
// simple and correct (compaction flips `compactedOut` on a range, an edit
// rewrites items), and the index folds a fresh BM25 build lazily at query time
// so the cost of frequent re-syncs is deferred and coalesced.

import type {
  Dispatch,
  TypedStartListening,
  UnknownAction,
  UnsubscribeListener,
} from '@reduxjs/toolkit'
import {
  assistantMessageRegenerated,
  conversationCompacted,
  conversationDeleted,
  selectMessagesForConversation,
  sessionCleared,
  streamTerminated,
  userMessageEdited,
  userMessageSubmitted,
  type ConversationState,
} from '../state/conversation/slice.ts'
import { clear, isBuilt, removeConversation, syncConversation } from './conversation-body-index.ts'

interface MinimalState {
  conversation: ConversationState
}

export function registerBodyIndexListeners<
  S extends MinimalState,
  D extends Dispatch<UnknownAction>,
>(startListening: TypedStartListening<S, D>): UnsubscribeListener {
  const unsubs: UnsubscribeListener[] = []

  const resync = (state: S, conversationId: string) => {
    if (!isBuilt()) return
    syncConversation(conversationId, selectMessagesForConversation(state, conversationId))
  }

  // Turn commit / edit / compaction: the conversationId rides the payload
  // directly. Registered per-creator (rather than a shared generic) because
  // these mix prepared and plain payloads — startListening infers each cleanly.
  unsubs.push(
    startListening({
      actionCreator: userMessageSubmitted,
      effect: (action, api) => resync(api.getState(), action.payload.conversationId),
    }),
    startListening({
      actionCreator: userMessageEdited,
      effect: (action, api) => resync(api.getState(), action.payload.conversationId),
    }),
    startListening({
      actionCreator: assistantMessageRegenerated,
      effect: (action, api) => resync(api.getState(), action.payload.conversationId),
    }),
    startListening({
      actionCreator: conversationCompacted,
      effect: (action, api) => resync(api.getState(), action.payload.conversationId),
    }),
  )

  // streamTerminated carries only messageId — resolve the conversation from the
  // just-updated message entity in post-reducer state.
  unsubs.push(
    startListening({
      actionCreator: streamTerminated,
      effect: (action, api) => {
        const state = api.getState()
        const conversationId =
          state.conversation.messages.entities[action.payload.messageId]?.conversationId
        if (conversationId) resync(state, conversationId)
      },
    }),
  )

  unsubs.push(
    startListening({
      actionCreator: conversationDeleted,
      effect: (action) => {
        removeConversation(action.payload.id)
      },
    }),
  )

  // Logout / lock / cross-tab session clear: drop all decrypted bodies.
  unsubs.push(
    startListening({
      actionCreator: sessionCleared,
      effect: () => {
        clear()
      },
    }),
  )

  return () => {
    for (const unsub of unsubs) unsub()
  }
}
