import 'fake-indexeddb/auto'
import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import conversationReducer, {
  conversationCreated,
  conversationDeleted,
  conversationPinned,
  conversationRenamed,
  conversationSystemPromptSet,
  conversationConnectorsSet,
  conversationUnpinned,
} from './slice.ts'
import { registerPersistenceListeners } from './persistence-listeners.ts'
import { clearAll, identityCodec, setActiveCredentialId } from '../../persistence/index.ts'
import { serializableCheck } from '../serializable.ts'

// The listener → folder-mirror seam. Without a test here the whole tee can be
// deleted and every other suite stays green: the mirror's own tests call
// `enqueueTombstone` directly, so they prove the flush works while saying
// nothing about whether anything ever enqueues. A silently severed tee means
// deletes never leave the device and edits sync only on the next full sweep.
const mirror = vi.hoisted(() => ({
  noteDirty: vi.fn((_kind: string, _id: string, _changed?: readonly string[]) => {}),
  journalDelete: vi.fn(async (_kind: string, _id: string, _conversationId?: string) => {}),
  /** Records call order across BOTH modules, so ordering can be asserted. */
  order: [] as string[],
}))

vi.mock('../../persistence/mirror/engine.ts', () => ({
  noteDirty: (kind: string, id: string, changed?: readonly string[]) => {
    mirror.order.push('noteDirty')
    return mirror.noteDirty(kind, id, changed)
  },
  journalDelete: (kind: string, id: string, conversationId?: string) => {
    mirror.order.push('journalDelete')
    return mirror.journalDelete(kind, id, conversationId)
  },
}))

vi.mock('../../persistence/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../persistence/index.ts')>()
  return {
    ...actual,
    deleteMessageRecord: vi.fn(async (id: string) => {
      mirror.order.push('deleteMessageRecord')
      return actual.deleteMessageRecord(id)
    }),
    deleteConversationRecord: vi.fn(async (id: string) => {
      mirror.order.push('deleteConversationRecord')
      return actual.deleteConversationRecord(id)
    }),
  }
})

setActiveCredentialId('test-credential')

function buildHarness() {
  const listenerMiddleware = createListenerMiddleware()
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) =>
      getDefault({ serializableCheck }).prepend(listenerMiddleware.middleware),
  })
  type RootState = ReturnType<typeof store.getState>
  type AppDispatch = typeof store.dispatch
  const startListening = listenerMiddleware.startListening.withTypes<RootState, AppDispatch>()
  const unsub = registerPersistenceListeners(startListening, identityCodec())
  return { store, unsub }
}

beforeEach(async () => {
  await clearAll()
  mirror.noteDirty.mockClear()
  mirror.journalDelete.mockClear()
  mirror.order.length = 0
})

describe('persistence listeners → mirror tee', () => {
  it('tells the mirror about a newly created conversation', async () => {
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      await vi.waitFor(() => {
        expect(mirror.noteDirty).toHaveBeenCalledWith('conv', id, undefined)
      })
    } finally {
      unsub()
    }
  })

  it('stamps a rename into the TITLE register only', async () => {
    // The register hint is what lets a rename here and a pin on another
    // device reconcile to both. Stamping the wrong register silently breaks
    // the concurrent-edit case the whole per-field design exists for.
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      mirror.noteDirty.mockClear()

      store.dispatch(conversationRenamed({ id, title: 'New name' }))

      await vi.waitFor(() => {
        expect(mirror.noteDirty).toHaveBeenCalledWith('conv', id, ['title'])
      })
    } finally {
      unsub()
    }
  })

  it('stamps a pin and an unpin into the PINNEDAT register only', async () => {
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id

      mirror.noteDirty.mockClear()
      store.dispatch(conversationPinned({ id, pinnedAt: '2026-08-21T10:00:00.000Z' }))
      await vi.waitFor(() => {
        expect(mirror.noteDirty).toHaveBeenCalledWith('conv', id, ['pinnedAt'])
      })

      mirror.noteDirty.mockClear()
      store.dispatch(conversationUnpinned({ id }))
      await vi.waitFor(() => {
        expect(mirror.noteDirty).toHaveBeenCalledWith('conv', id, ['pinnedAt'])
      })
    } finally {
      unsub()
    }
  })

  it('stamps a system-prompt override into the SYSTEMPROMPT register only', async () => {
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      mirror.noteDirty.mockClear()

      store.dispatch(conversationSystemPromptSet({ id, systemPrompt: 'Be terse.' }))

      await vi.waitFor(() => {
        expect(mirror.noteDirty).toHaveBeenCalledWith('conv', id, ['systemPrompt'])
      })
    } finally {
      unsub()
    }
  })

  // No register of its own: the list rides the body.
  it('stamps a chat’s connectors into the BODY register only', async () => {
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      mirror.noteDirty.mockClear()

      store.dispatch(conversationConnectorsSet({ id, vendorIds: ['linear'] }))

      await vi.waitFor(() => {
        expect(mirror.noteDirty).toHaveBeenCalledWith('conv', id, ['body'])
      })
    } finally {
      unsub()
    }
  })
})

describe('persistence listeners → mirror tee, deletions', () => {
  it('journals a conversation tombstone', async () => {
    // The reconciler is forbidden from inferring deletion from absence, so
    // this journal is the ONLY thing that carries a delete to the user's
    // other devices. Drop it and the chat stays deleted here and present
    // everywhere else, forever.
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id

      store.dispatch(conversationDeleted({ id }))

      await vi.waitFor(() => {
        expect(mirror.journalDelete).toHaveBeenCalledWith('conv', id, undefined)
      })
    } finally {
      unsub()
    }
  })

  it('journals the tombstone BEFORE removing the record from IndexedDB', async () => {
    // Stated in the listener's own comment and previously unpinned. The
    // reverse order can lose the deletion outright: a crash in between would
    // leave the record gone locally with nothing to propagate. This way round
    // the worst case is a tombstone for a record that still exists, which the
    // next pass simply deletes.
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      mirror.order.length = 0

      store.dispatch(conversationDeleted({ id }))

      await vi.waitFor(() => {
        expect(mirror.order).toContain('deleteConversationRecord')
      })
      expect(mirror.order.indexOf('journalDelete')).toBeGreaterThanOrEqual(0)
      expect(mirror.order.indexOf('journalDelete')).toBeLessThan(
        mirror.order.indexOf('deleteConversationRecord'),
      )
    } finally {
      unsub()
    }
  })

  it('does not let a mirror journal failure unwind the local delete', async () => {
    // Warn-only by design: a folder hiccup must never block the user's own
    // action or the stream it happened during.
    mirror.journalDelete.mockRejectedValueOnce(new Error('folder offline'))
    const { store, unsub } = buildHarness()
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id

      store.dispatch(conversationDeleted({ id }))

      // The record still goes away locally even though the journal threw:
      // the user asked for it to be gone, and an unreachable folder is no
      // reason to refuse them.
      await vi.waitFor(() => {
        expect(mirror.order).toContain('deleteConversationRecord')
      })
      expect(mirror.journalDelete).toHaveBeenCalled()
    } finally {
      unsub()
    }
  })
})
