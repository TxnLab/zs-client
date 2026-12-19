import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit'
import { afterEach, describe, expect, it, vi } from 'vitest'

import conversationReducer, {
  conversationDeleted,
  conversationsMerged,
} from '../state/conversation/slice'
import { registerDiagnosticsPurgeListeners } from './purge-listeners'
import type { DiagnosticRecord } from './report-store'
import { diagnosticsStore } from './store'
import { serializableCheck } from '../state/serializable'

function record(id: string, conversationId: string | null): DiagnosticRecord {
  return {
    id,
    capturedAt: 0,
    conversationId,
    request: {},
    responseEvents: [],
    terminalState: null,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  diagnosticsStore.clear()
})

describe('registerDiagnosticsPurgeListeners', () => {
  function setup() {
    const listener = createListenerMiddleware()
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      middleware: (getDefault) => getDefault({ serializableCheck }).prepend(listener.middleware),
    })
    const unsubscribe = registerDiagnosticsPurgeListeners(listener.startListening)
    diagnosticsStore.enqueue(record('r1', 'conv-a'))
    diagnosticsStore.enqueue(record('r2', 'conv-b'))
    diagnosticsStore.enqueue(record('r3', null))
    diagnosticsStore.enqueue(record('r4', 'conv-c'))
    return { store, unsubscribe }
  }

  it("deleting a conversation purges that conversation's records and no others", async () => {
    const { store, unsubscribe } = setup()
    store.dispatch(conversationDeleted({ id: 'conv-a' }))
    await vi.waitFor(() =>
      expect(diagnosticsStore.snapshot().map((r) => r.id)).toEqual(['r2', 'r3', 'r4']),
    )
    unsubscribe()
  })

  it('a delete synced from another device or tab purges too', async () => {
    const { store, unsubscribe } = setup()
    store.dispatch(conversationsMerged({ conversations: [], removedIds: ['conv-b', 'conv-c'] }))
    await vi.waitFor(() =>
      expect(diagnosticsStore.snapshot().map((r) => r.id)).toEqual(['r1', 'r3']),
    )
    unsubscribe()
  })

  it('a bulk delete runs one purge pass, not one per chat', async () => {
    const { store, unsubscribe } = setup()
    const removeWhere = vi.spyOn(diagnosticsStore, 'removeWhere')
    store.dispatch(conversationDeleted({ id: 'conv-a' }))
    store.dispatch(conversationDeleted({ id: 'conv-b' }))
    store.dispatch(conversationDeleted({ id: 'conv-c' }))
    await vi.waitFor(() => expect(diagnosticsStore.snapshot().map((r) => r.id)).toEqual(['r3']))
    expect(removeWhere).toHaveBeenCalledTimes(1)
    unsubscribe()
  })
})
