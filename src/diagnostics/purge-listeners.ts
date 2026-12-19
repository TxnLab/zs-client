// A deleted chat must not survive in diagnostics capture: each record holds
// the turn's plaintext request body, which carries the whole re-sent history.
// The delete dialog promises the chat is permanently removed. A delete made on
// another device or in another tab arrives as `conversationsMerged`.

import type {
  Dispatch,
  TypedStartListening,
  UnknownAction,
  UnsubscribeListener,
} from '@reduxjs/toolkit'

import { conversationDeleted, conversationsMerged } from '../state/conversation/slice'
import { diagnosticsStore } from './store'

// One pass at a time, over every id queued so far. A pass decrypts the whole
// store, so a bulk delete running one pass per chat would hold N copies of it
// at once.
const queued = new Set<string>()
let running: Promise<void> | null = null

export function purgeDiagnosticsFor(ids: readonly string[]): Promise<void> {
  for (const id of ids) queued.add(id)
  if (!running) {
    running = (async () => {
      while (queued.size > 0) {
        // Let the rest of a synchronous bulk delete queue its ids first.
        await Promise.resolve()
        const batch = new Set(queued)
        queued.clear()
        await diagnosticsStore.removeWhere(
          (record) => record.conversationId !== null && batch.has(record.conversationId),
        )
      }
    })().finally(() => {
      running = null
    })
  }
  return running
}

export function registerDiagnosticsPurgeListeners<S, D extends Dispatch<UnknownAction>>(
  startListening: TypedStartListening<S, D>,
): UnsubscribeListener {
  const unsubs = [
    startListening({
      actionCreator: conversationDeleted,
      effect: async (action) => {
        await purgeDiagnosticsFor([action.payload.id])
      },
    }),
    startListening({
      actionCreator: conversationsMerged,
      effect: async (action) => {
        const removed = action.payload.removedIds ?? []
        if (removed.length > 0) await purgeDiagnosticsFor(removed)
      },
    }),
  ]
  return () => {
    for (const u of unsubs) u()
  }
}
