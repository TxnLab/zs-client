import 'fake-indexeddb/auto'
import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import conversationReducer, { hydrationSucceeded } from './slice.ts'
import {
  publishMirrorIngested,
  registerCrossTabListeners,
  SESSION_CHANNEL,
  type ChannelFactory,
} from './cross-tab-listeners.ts'
import {
  clearAll,
  identityCodec,
  persistConversation,
  setActiveCredentialId,
} from '../../persistence/index.ts'
import type { Conversation } from './slice.ts'
import { serializableCheck } from '../serializable.ts'

// Only the tab holding the mirror's Web Lock runs the folder passes, so every
// other tab learns about ingested history over this channel. Without a test
// the whole handler can be made inert and nothing else notices: a chat pulled
// from another device sits in IndexedDB but never appears in the rail, and a
// chat deleted elsewhere stays visible and clickable until a reload.

interface FakeChannel {
  name: string
  postMessage: (data: unknown) => void
  addEventListener: (type: 'message', handler: (event: MessageEvent) => void) => void
  removeEventListener: (type: 'message', handler: (event: MessageEvent) => void) => void
  close: () => void
  posted: unknown[]
}

const handlersByName = new Map<string, Set<(event: MessageEvent) => void>>()

function makeFakeChannel(name: string): FakeChannel {
  const handlers = handlersByName.get(name) ?? new Set()
  handlersByName.set(name, handlers)
  const own = new Set<(event: MessageEvent) => void>()
  return {
    name,
    posted: [],
    postMessage(data) {
      this.posted.push(data)
      // Deliver to every OTHER listener on this channel, the way a real
      // BroadcastChannel does not deliver to its own sender.
      for (const h of handlers) {
        if (!own.has(h)) h({ data } as unknown as MessageEvent)
      }
    },
    addEventListener(_type, handler) {
      handlers.add(handler)
      own.add(handler)
    },
    removeEventListener(_type, handler) {
      handlers.delete(handler)
      own.delete(handler)
    },
    close() {
      for (const h of own) handlers.delete(h)
      own.clear()
    },
  }
}

const factory: ChannelFactory = (name) => makeFakeChannel(name) as unknown as BroadcastChannel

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
  return { store, startListening }
}

function conversation(id: string, title: string): Conversation {
  return {
    id,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    title,
    systemPrompt: '',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
  }
}

beforeEach(async () => {
  handlersByName.clear()
  setActiveCredentialId('test-credential')
  await clearAll()
})

describe('cross-tab mirrorIngested', () => {
  it('adds a chat another tab pulled from the folder into this tab’s rail', async () => {
    const codec = identityCodec()
    // The leader tab already wrote the record to IndexedDB before broadcasting.
    await persistConversation(codec, conversation('c-remote', 'From the laptop'))

    const { store, startListening } = buildHarness()
    const unsub = registerCrossTabListeners(startListening, store.dispatch, {
      codec,
      channelFactory: factory,
    })
    try {
      publishMirrorIngested(['c-remote'], [], factory)

      await vi.waitFor(() => {
        expect(store.getState().conversation.conversations.ids).toContain('c-remote')
      })
      expect(store.getState().conversation.conversations.entities['c-remote']?.title).toBe(
        'From the laptop',
      )
    } finally {
      unsub()
    }
  })

  it('removes a chat another tab saw deleted elsewhere', async () => {
    const codec = identityCodec()
    const { store, startListening } = buildHarness()
    store.dispatch(
      hydrationSucceeded({
        conversations: [conversation('c-gone', 'Deleted on the desktop')],
        messages: [],
        currentConversationId: 'c-gone',
      }),
    )
    const unsub = registerCrossTabListeners(startListening, store.dispatch, {
      codec,
      channelFactory: factory,
    })
    try {
      publishMirrorIngested([], ['c-gone'], factory)

      await vi.waitFor(() => {
        expect(store.getState().conversation.conversations.ids).not.toContain('c-gone')
      })
      // ...and the tab is not left pointing at a chat that no longer exists.
      expect(store.getState().conversation.currentConversationId).toBeNull()
    } finally {
      unsub()
    }
  })

  it('ignores the broadcast without a codec rather than throwing', async () => {
    // Same graceful degradation as `historyRewritten`: a surface that did not
    // supply a codec cannot decrypt, so it simply does not act.
    const { store, startListening } = buildHarness()
    const unsub = registerCrossTabListeners(startListening, store.dispatch, {
      channelFactory: factory,
    })
    try {
      expect(() => publishMirrorIngested(['c-remote'], [], factory)).not.toThrow()
      await Promise.resolve()
      expect(store.getState().conversation.conversations.ids).toEqual([])
    } finally {
      unsub()
    }
  })

  it('does not broadcast when nothing was ingested', async () => {
    const posted: unknown[] = []
    const spyFactory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      const original = ch.postMessage.bind(ch)
      ch.postMessage = (data) => {
        posted.push(data)
        original(data)
      }
      return ch as unknown as BroadcastChannel
    }
    publishMirrorIngested([], [], spyFactory)
    expect(posted).toEqual([])
  })

  it('joins the shared session channel rather than opening a second one', () => {
    // The channel's own doc comment requires this: session-lifecycle traffic
    // must not fork into a parallel channel.
    const names: string[] = []
    const namingFactory: ChannelFactory = (name) => {
      names.push(name)
      return makeFakeChannel(name) as unknown as BroadcastChannel
    }
    publishMirrorIngested(['c1'], [], namingFactory)
    expect(names).toEqual([SESSION_CHANNEL])
  })
})
