import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit'
import { describe, expect, it, vi } from 'vitest'
import conversationReducer, { conversationCompacted, sessionCleared } from './slice.ts'
import {
  registerCrossTabListeners,
  SESSION_CHANNEL,
  type ChannelFactory,
} from './cross-tab-listeners.ts'
import { serializableCheck } from '../serializable.ts'

interface FakeChannel {
  name: string
  postMessage: (data: unknown) => void
  addEventListener: (type: 'message', handler: (event: MessageEvent) => void) => void
  removeEventListener: (type: 'message', handler: (event: MessageEvent) => void) => void
  close: () => void
  posted: unknown[]
  closed: boolean
}

function makeFakeChannel(name: string): FakeChannel {
  const handlers = new Set<(event: MessageEvent) => void>()
  const ch: FakeChannel = {
    name,
    posted: [],
    closed: false,
    postMessage: (data) => {
      ch.posted.push(data)
    },
    addEventListener: (_type, handler) => {
      handlers.add(handler)
    },
    removeEventListener: (_type, handler) => {
      handlers.delete(handler)
    },
    close: () => {
      ch.closed = true
      handlers.clear()
    },
  }
  Object.defineProperty(ch, '_handlers', { value: handlers })
  return ch
}

function deliver(ch: FakeChannel, data: unknown) {
  const handlers = (
    ch as unknown as {
      _handlers: Set<(event: MessageEvent) => void>
    }
  )._handlers
  for (const h of handlers) {
    h({ data } as unknown as MessageEvent)
  }
}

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

describe('cross-tab listeners', () => {
  it('publishes sessionCleared to the channel on local dispatch', async () => {
    const channels: FakeChannel[] = []
    const factory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      channels.push(ch)
      return ch as unknown as BroadcastChannel
    }
    const { store, startListening } = buildHarness()
    const unsub = registerCrossTabListeners(startListening, store.dispatch, factory)
    try {
      expect(channels).toHaveLength(1)
      expect(channels[0].name).toBe(SESSION_CHANNEL)

      store.dispatch(sessionCleared())

      // Listener-middleware effects run on a microtask.
      await Promise.resolve()
      await Promise.resolve()

      expect(channels[0].posted).toEqual([{ type: 'sessionCleared' }])
    } finally {
      unsub()
    }
  })

  it('dispatches sessionCleared when a remote message arrives', async () => {
    const channels: FakeChannel[] = []
    const factory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      channels.push(ch)
      return ch as unknown as BroadcastChannel
    }
    const { store, startListening } = buildHarness()
    const dispatchSpy = vi.spyOn(store, 'dispatch')
    const unsub = registerCrossTabListeners(startListening, store.dispatch, factory)
    try {
      // Seed some state to prove the wipe ran.
      store.dispatch({ type: 'conversation/hydrationStarted' })
      expect(store.getState().conversation.hydrationStatus).toBe('loading')

      deliver(channels[0], { type: 'sessionCleared' })

      // Receiver must dispatch sessionCleared with fromBroadcast=true.
      const cleared = dispatchSpy.mock.calls.find((c) => {
        const a = c[0] as { type?: string }
        return a?.type === 'conversation/sessionCleared'
      })
      expect(cleared).toBeDefined()
      const action = (cleared as unknown as [{ meta?: unknown }])[0]
      expect((action as { meta?: { fromBroadcast?: boolean } }).meta).toEqual({
        fromBroadcast: true,
      })

      // And the slice is wiped.
      expect(store.getState().conversation.hydrationStatus).toBe('idle')
    } finally {
      unsub()
    }
  })

  it('does NOT republish a sessionCleared that originated from another tab', async () => {
    const channels: FakeChannel[] = []
    const factory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      channels.push(ch)
      return ch as unknown as BroadcastChannel
    }
    const { store, startListening } = buildHarness()
    const unsub = registerCrossTabListeners(startListening, store.dispatch, factory)
    try {
      deliver(channels[0], { type: 'sessionCleared' })
      await Promise.resolve()
      await Promise.resolve()

      // Critical: the receiving tab must not echo the message back to the
      // channel — that would loop forever between tabs.
      expect(channels[0].posted).toEqual([])
    } finally {
      unsub()
    }
  })

  it('ignores unrelated messages on the channel', async () => {
    const channels: FakeChannel[] = []
    const factory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      channels.push(ch)
      return ch as unknown as BroadcastChannel
    }
    const { store, startListening } = buildHarness()
    const dispatchSpy = vi.spyOn(store, 'dispatch')
    const unsub = registerCrossTabListeners(startListening, store.dispatch, factory)
    try {
      dispatchSpy.mockClear()
      deliver(channels[0], { type: 'something-else' })
      deliver(channels[0], null)
      deliver(channels[0], undefined)

      const calls = dispatchSpy.mock.calls.filter((c) => {
        const a = c[0] as { type?: string }
        return a?.type === 'conversation/sessionCleared'
      })
      expect(calls).toEqual([])
    } finally {
      unsub()
    }
  })

  it('publishes historyRewritten on the channel after a local conversationCompacted dispatch', async () => {
    const channels: FakeChannel[] = []
    const factory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      channels.push(ch)
      return ch as unknown as BroadcastChannel
    }
    const { store, startListening } = buildHarness()
    const unsub = registerCrossTabListeners(startListening, store.dispatch, {
      channelFactory: factory,
    })
    try {
      store.dispatch(
        conversationCompacted({
          conversationId: 'c1',
          summary: 'rollup',
          supersededMessageIds: [],
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
      expect(channels[0].posted).toEqual([{ type: 'historyRewritten', conversationId: 'c1' }])
    } finally {
      unsub()
    }
  })

  it('unsubscribe closes the channel and detaches the listener-middleware effect', async () => {
    const channels: FakeChannel[] = []
    const factory: ChannelFactory = (name) => {
      const ch = makeFakeChannel(name)
      channels.push(ch)
      return ch as unknown as BroadcastChannel
    }
    const { store, startListening } = buildHarness()
    const unsub = registerCrossTabListeners(startListening, store.dispatch, factory)

    unsub()

    expect(channels[0].closed).toBe(true)

    // Post-unsubscribe dispatches must not publish.
    store.dispatch(sessionCleared())
    await Promise.resolve()
    await Promise.resolve()
    expect(channels[0].posted).toEqual([])
  })
})
