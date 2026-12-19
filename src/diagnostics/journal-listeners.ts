// Redux listener hookups for the breadcrumb journal. Action-driven
// events (compaction, error-catalog match, settlement transitions)
// land here so emission lives next to dispatch rather than threading
// new props through every reducer.

import type {
  Dispatch,
  UnknownAction,
  TypedStartListening,
  UnsubscribeListener,
} from '@reduxjs/toolkit'

import {
  compactionStarted,
  compactionCompleted,
  compactionFailed,
  messageReceiptApplied,
  streamErrored,
  streamTerminated,
  userMessageSubmitted,
  type ErrorPayload,
  type TerminalReason,
} from '../state/conversation/slice'
import { categorizeError } from '../stream/error-catalog'
import { recordJournalEvent } from './journal'

interface MinimalState {
  conversation: {
    currentConversationId: string | null
  }
}

function currentConversationId(state: MinimalState): string | null {
  return state.conversation?.currentConversationId ?? null
}

export function registerJournalListeners<S extends MinimalState, D extends Dispatch<UnknownAction>>(
  startListening: TypedStartListening<S, D>,
): UnsubscribeListener {
  const unsubs: UnsubscribeListener[] = []

  // Error-catalog match: every time the slice records an error payload.
  // The pipeline's in-stream `case 'error':` arm also emits a more
  // specific `error-catalog:in-stream-error` event from inside the
  // stream loop — this listener is the general catch-all for any error
  // that lands in `state.error` via `streamErrored`.
  unsubs.push(
    startListening({
      actionCreator: streamErrored,
      effect: (action, api) => {
        const payload = action.payload as ErrorPayload
        const bucket = categorizeError(payload)
        recordJournalEvent({
          category: 'error-catalog',
          type: `error-catalog:${bucket}`,
          conversationId: currentConversationId(api.getState() as S),
          payload: {
            code: payload.code ?? null,
            kind: payload.kind,
            bucket,
            // First ~80 chars of the catalog copy. The copy strings are
            // catalog literals (no user content) but we still cap to
            // stay shape-only by intent.
            copySnippet: payload.copy ? payload.copy.slice(0, 80) : null,
            retryAfterAt: payload.retryAfterAt ?? null,
          },
        })
      },
    }),
  )

  // Compaction lifecycle (auto + manual paths emit the same actions).
  // Conversation attribution comes from the action payload — the
  // per-conversation `compactionInProgress` migration makes
  // payload `conversationId` authoritative so journal entries are
  // tagged with the owning conversation rather than the user's current
  // view at dispatch time.
  unsubs.push(
    startListening({
      actionCreator: compactionStarted,
      effect: (action) => {
        recordJournalEvent({
          category: 'compaction',
          type: 'compaction:started',
          conversationId: action.payload.conversationId,
        })
      },
    }),
  )
  unsubs.push(
    startListening({
      actionCreator: compactionCompleted,
      effect: (action) => {
        recordJournalEvent({
          category: 'compaction',
          type: 'compaction:completed',
          conversationId: action.payload.conversationId,
        })
      },
    }),
  )
  unsubs.push(
    startListening({
      actionCreator: compactionFailed,
      effect: (action) => {
        const { conversationId, error } = action.payload
        recordJournalEvent({
          category: 'compaction',
          type: 'compaction:failed',
          conversationId,
          payload: {
            code: error.code ?? null,
            copySnippet: error.copy ? error.copy.slice(0, 80) : null,
          },
        })
      },
    }),
  )

  // Settlement lifecycle — a receipt's arrival is an observable transition.
  // Amounts/signatures stay out (shape-only);
  // the request buffer already records the wire shape when content is
  // included in the export bundle.
  unsubs.push(
    startListening({
      actionCreator: messageReceiptApplied,
      effect: (action, api) => {
        const p = action.payload as { messageId: string }
        recordJournalEvent({
          category: 'settlement',
          type: 'settlement:receipt-applied',
          conversationId: currentConversationId(api.getState() as S),
          payload: { messageId: p.messageId },
        })
      },
    }),
  )

  // Request lifecycle: the start event lives in the pipeline (so it
  // captures pre-auth probe turns), but the slice-level terminal
  // transition is more accurate than the pipeline's because the slice
  // has the post-mapped TerminalReason. Emit a `request:finish` here.
  unsubs.push(
    startListening({
      actionCreator: streamTerminated,
      effect: (action, api) => {
        const p = action.payload as {
          messageId: string
          reason: TerminalReason
        }
        recordJournalEvent({
          category: 'request',
          type: 'request:finish',
          conversationId: currentConversationId(api.getState() as S),
          payload: { messageId: p.messageId, reason: p.reason },
        })
      },
    }),
  )

  // User-message submission — useful for correlating composer activity
  // with downstream events.
  unsubs.push(
    startListening({
      actionCreator: userMessageSubmitted,
      effect: (action, api) => {
        const p = action.payload as {
          conversationId: string
          id: string
        }
        recordJournalEvent({
          category: 'request',
          type: 'request:user-submitted',
          conversationId: currentConversationId(api.getState() as S) ?? p.conversationId,
          payload: { messageId: p.id },
        })
      },
    }),
  )

  return () => {
    for (const u of unsubs) u()
  }
}
