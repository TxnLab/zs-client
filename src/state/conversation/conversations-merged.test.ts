import { describe, expect, it } from 'vitest'

import reducer, {
  conversationCreated,
  conversationsMerged,
  currentConversationSet,
  hydrationSucceeded,
  type Conversation,
  type ConversationState,
} from './slice.ts'
import { makeTextMessage } from './test-helpers.ts'

function durableConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c1',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    title: 'From another device',
    systemPrompt: '',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
    ...overrides,
  }
}

/** A slice holding one conversation with a live stream and one loaded message. */
function withLiveStream(): ConversationState {
  let state = reducer(undefined, { type: '@@init' })
  state = reducer(
    state,
    hydrationSucceeded({
      conversations: [durableConversation({ title: 'Local title' })],
      messages: [makeTextMessage('user', 'hello', { id: 'm1', conversationId: 'c1' })],
      currentConversationId: 'c1',
    }),
  )
  // Stand in for a turn in flight on THIS device.
  return {
    ...state,
    conversations: {
      ...state.conversations,
      entities: {
        ...state.conversations.entities,
        c1: {
          ...state.conversations.entities.c1!,
          streamingMessageId: 'm-inflight',
          onDevicePhase: 'reserving',
          reserveConfirmedAt: '2026-08-21T09:00:00.000Z',
          compactionInProgress: true,
          completedSinceLastView: true,
        },
      },
    },
  }
}

describe('conversationsMerged — ingesting another device’s records', () => {
  it('adds a conversation that is not here yet', () => {
    const state = reducer(undefined, { type: '@@init' })
    const next = reducer(state, conversationsMerged({ conversations: [durableConversation()] }))

    expect(next.conversations.ids).toEqual(['c1'])
    expect(next.conversations.entities.c1?.title).toBe('From another device')
  })

  it('reconstructs in-memory-only fields for a brand-new conversation', () => {
    // Matches what `decryptConversation` produces on a cold hydrate: a
    // conversation that arrived over the folder has no stream here.
    const state = reducer(undefined, { type: '@@init' })
    const next = reducer(
      state,
      conversationsMerged({
        conversations: [
          durableConversation({
            streamingMessageId: 'not-ours',
            compactionInProgress: true,
            completedSinceLastView: true,
          }),
        ],
      }),
    )

    const entity = next.conversations.entities.c1!
    expect(entity.streamingMessageId).toBeNull()
    expect(entity.onDevicePhase).toBeNull()
    expect(entity.reserveConfirmedAt).toBeNull()
    expect(entity.compactionInProgress).toBe(false)
    expect(entity.completedSinceLastView).toBe(false)
  })

  it('updates EVERY durable field of a conversation that is already here', () => {
    // All seven, individually. `systemPrompt` is the one that bites if it is
    // quietly dropped: it is one of the three register-stamped edits the
    // split-merge machinery exists to reconcile, so losing it here means the
    // user changes their instructions on one machine and the other keeps
    // rendering — and SENDING with — the stale prompt until a reload.
    const state = withLiveStream()
    const next = reducer(
      state,
      conversationsMerged({
        conversations: [
          durableConversation({
            createdAt: '2026-07-01T00:00:00.000Z',
            updatedAt: '2026-08-21T10:00:00.000Z',
            dirty: true,
            title: 'Renamed elsewhere',
            systemPrompt: 'Be terse.',
            developerContext: 'Today is 2026-08-21.',
            pinnedAt: '2026-08-21T10:00:00.000Z',
          }),
        ],
      }),
    )

    const entity = next.conversations.entities.c1!
    expect(entity.createdAt).toBe('2026-07-01T00:00:00.000Z')
    expect(entity.updatedAt).toBe('2026-08-21T10:00:00.000Z')
    expect(entity.dirty).toBe(true)
    expect(entity.title).toBe('Renamed elsewhere')
    expect(entity.systemPrompt).toBe('Be terse.')
    expect(entity.developerContext).toBe('Today is 2026-08-21.')
    expect(entity.pinnedAt).toBe('2026-08-21T10:00:00.000Z')
  })

  it('preserves a stream running on THIS device', () => {
    // The failure this prevents: a whole-object upsert would carry the
    // folder's copy of `streamingMessageId` (null, because the other device
    // is not streaming) over the top of a turn in flight here, and the UI
    // would lose track of the message it is rendering into.
    const state = withLiveStream()
    const next = reducer(
      state,
      conversationsMerged({ conversations: [durableConversation({ title: 'Renamed' })] }),
    )

    const entity = next.conversations.entities.c1!
    expect(entity.streamingMessageId).toBe('m-inflight')
    expect(entity.onDevicePhase).toBe('reserving')
    expect(entity.reserveConfirmedAt).toBe('2026-08-21T09:00:00.000Z')
    expect(entity.compactionInProgress).toBe(true)
    expect(entity.completedSinceLastView).toBe(true)
    // ...while still taking the durable change.
    expect(entity.title).toBe('Renamed')
  })

  it('leaves loaded messages alone', () => {
    // `hydrationSucceeded` would setAll them away with an empty array; this
    // must not, or a poll would blank the open thread once a minute.
    const state = withLiveStream()
    const next = reducer(
      state,
      conversationsMerged({ conversations: [durableConversation({ title: 'Renamed' })] }),
    )

    expect(next.messages.ids).toEqual(['m1'])
  })

  it('leaves the current conversation pointer alone', () => {
    const state = withLiveStream()
    const next = reducer(
      state,
      conversationsMerged({ conversations: [durableConversation({ title: 'Renamed' })] }),
    )
    expect(next.currentConversationId).toBe('c1')
  })

  it('does not disturb other conversations', () => {
    let state = reducer(undefined, { type: '@@init' })
    state = reducer(
      state,
      conversationCreated({ id: 'c2', developerContext: '', systemPrompt: '' }),
    )
    const next = reducer(state, conversationsMerged({ conversations: [durableConversation()] }))

    expect(next.conversations.ids.slice().sort()).toEqual(['c1', 'c2'])
  })
})

describe('conversationsMerged — remote deletions', () => {
  it('removes a conversation deleted on another device, and its messages', () => {
    const state = withLiveStream()
    const next = reducer(state, conversationsMerged({ conversations: [], removedIds: ['c1'] }))

    expect(next.conversations.ids).toEqual([])
    expect(next.messages.ids).toEqual([])
  })

  it('clears the pointer when the open conversation was deleted elsewhere', () => {
    const state = withLiveStream()
    const next = reducer(state, conversationsMerged({ conversations: [], removedIds: ['c1'] }))
    expect(next.currentConversationId).toBeNull()
  })

  it('leaves the pointer alone when a different conversation was deleted', () => {
    let state = withLiveStream()
    state = reducer(
      state,
      conversationCreated({ id: 'c2', developerContext: '', systemPrompt: '' }),
    )
    state = reducer(state, currentConversationSet('c1'))

    const next = reducer(state, conversationsMerged({ conversations: [], removedIds: ['c2'] }))

    expect(next.currentConversationId).toBe('c1')
    expect(next.conversations.ids).toEqual(['c1'])
  })

  it('keeps other conversations’ messages when one is removed', () => {
    let state = reducer(undefined, { type: '@@init' })
    state = reducer(
      state,
      hydrationSucceeded({
        conversations: [durableConversation({ id: 'c1' }), durableConversation({ id: 'c2' })],
        messages: [
          makeTextMessage('user', 'a', { id: 'm1', conversationId: 'c1' }),
          makeTextMessage('user', 'b', { id: 'm2', conversationId: 'c2' }),
        ],
        currentConversationId: 'c1',
      }),
    )

    const next = reducer(state, conversationsMerged({ conversations: [], removedIds: ['c1'] }))

    expect(next.messages.ids).toEqual(['m2'])
  })

  it('is a no-op with nothing to merge or remove', () => {
    const state = withLiveStream()
    const next = reducer(state, conversationsMerged({ conversations: [] }))
    expect(next.conversations.entities.c1).toEqual(state.conversations.entities.c1)
  })
})
