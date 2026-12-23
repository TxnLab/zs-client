import 'fake-indexeddb/auto'
import { configureStore } from '@reduxjs/toolkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import conversationReducer, {
  conversationSelectors,
  currentConversationSet,
  pendingConnectorsSet,
  messageSelectors,
  selectActiveConnectorsForView,
  selectCurrentConversationId,
  selectMessagesForCurrentConversation,
} from './slice.ts'
import { extractTextContent } from './response-item.ts'
import { makeTextPersistedMessage } from './test-helpers.ts'
import { forkConversation, submitUserMessage, switchConversation } from './actions.ts'
import { runHydration } from './hydration.ts'
import {
  clearAll,
  identityCodec,
  loadMessagesForConversation,
  persistConversation,
  persistMessage,
  setActiveCredentialId,
  type EncryptionCodec,
} from '../../persistence/index.ts'
import { serializableCheck } from '../serializable.ts'

setActiveCredentialId('test-credential')

function buildStore() {
  return configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
  })
}

async function seedTwoConversations(codec: EncryptionCodec) {
  await persistConversation(codec, {
    id: 'a',
    createdAt: '2026-04-20T00:00:00.000Z',
    updatedAt: '2026-04-20T00:00:10.000Z',
    dirty: false,
    title: 'A',
    systemPrompt: '',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
  })
  await persistConversation(codec, {
    id: 'b',
    createdAt: '2026-04-22T00:00:00.000Z',
    updatedAt: '2026-04-22T00:00:10.000Z',
    dirty: false,
    title: 'B',
    systemPrompt: '',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
  })
  await persistMessage(
    codec,
    makeTextPersistedMessage('user', 'in-a-1', {
      id: 'a1',
      conversationId: 'a',
      createdAt: '2026-04-20T00:00:01.000Z',
    }),
  )
  await persistMessage(
    codec,
    makeTextPersistedMessage('assistant', 'in-a-2', {
      id: 'a2',
      conversationId: 'a',
      createdAt: '2026-04-20T00:00:02.000Z',
      terminalReason: 'completed-clean',
    }),
  )
  await persistMessage(
    codec,
    makeTextPersistedMessage('user', 'in-b-1', {
      id: 'b1',
      conversationId: 'b',
      createdAt: '2026-04-22T00:00:01.000Z',
    }),
  )
}

describe('switchConversation thunk', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('replaces current messages with the target conversation messages', async () => {
    const codec = identityCodec()
    await seedTwoConversations(codec)

    const store = buildStore()
    await runHydration(store.dispatch, codec)
    // Hydration no longer pre-sets currentConversationId or pre-loads
    // messages — the route is the source of truth. The chat-view
    // surface drives the initial switchConversation(b) when /chat/$id
    // mounts; tests simulate that by dispatching it directly.
    expect(selectCurrentConversationId(store.getState())).toBeNull()
    await store.dispatch(switchConversation(codec, 'b'))
    expect(selectCurrentConversationId(store.getState())).toBe('b')
    expect(selectMessagesForCurrentConversation(store.getState()).map((m) => m.id)).toEqual(['b1'])

    await store.dispatch(switchConversation(codec, 'a'))

    expect(selectCurrentConversationId(store.getState())).toBe('a')
    const msgs = selectMessagesForCurrentConversation(store.getState())
    expect(msgs.map((m) => m.id)).toEqual(['a1', 'a2'])
    expect(msgs.map((m) => extractTextContent(m.items))).toEqual(['in-a-1', 'in-a-2'])
  })

  it('no-ops when id is already the current conversation', async () => {
    const codec = identityCodec()
    await seedTwoConversations(codec)

    const store = buildStore()
    await runHydration(store.dispatch, codec)
    await store.dispatch(switchConversation(codec, 'b'))
    const before = selectMessagesForCurrentConversation(store.getState())

    await store.dispatch(switchConversation(codec, 'b'))

    const after = selectMessagesForCurrentConversation(store.getState())
    expect(selectCurrentConversationId(store.getState())).toBe('b')
    expect(after).toEqual(before)
  })

  it('bounds memory to a single conversation at a time', async () => {
    const codec = identityCodec()
    await seedTwoConversations(codec)

    const store = buildStore()
    await runHydration(store.dispatch, codec)
    expect(store.getState().conversation.messages.ids).toHaveLength(0)

    await store.dispatch(switchConversation(codec, 'b'))
    expect(store.getState().conversation.messages.ids).toHaveLength(1)

    await store.dispatch(switchConversation(codec, 'a'))
    expect(store.getState().conversation.messages.ids).toHaveLength(2)
    expect(store.getState().conversation.messages.ids).not.toContain('b1')
  })

  it('submitUserMessage accepts a bare-string input (back-compat)', () => {
    const store = buildStore()
    store.dispatch(submitUserMessage('hello'))
    const msgs = selectMessagesForCurrentConversation(store.getState())
    expect(msgs).toHaveLength(1)
    expect(msgs[0].items.map((it) => it.type)).toEqual(['text'])
    expect(extractTextContent(msgs[0].items)).toBe('hello')
  })

  it('submitUserMessage accepts an object with attachments', () => {
    const store = buildStore()
    store.dispatch(
      submitUserMessage({
        content: 'caption',
        attachments: [
          {
            kind: 'image' as const,
            id: 'img-1',
            mime: 'image/png',
            dataUrl: 'data:image/png;base64,AAAA',
          },
        ],
      }),
    )
    const msgs = selectMessagesForCurrentConversation(store.getState())
    expect(msgs).toHaveLength(1)
    const items = msgs[0].items
    expect(items.map((it) => it.type)).toEqual(['text', 'image'])
    if (items[1].type === 'image') {
      expect(items[1].id).toBe('img-1')
      expect(items[1].dataUrl).toBe('data:image/png;base64,AAAA')
    }
  })

  it('submitUserMessage seeds a systemPrompt override onto a newly-created conversation', () => {
    // Pre-send per-conversation override from the composer on a brand-new chat:
    // the conversation is born carrying it, so the first turn already applies it.
    const store = buildStore()
    const id = store.dispatch(submitUserMessage({ content: 'hi', systemPrompt: 'Be terse.' }))
    const conv = store.getState().conversation.conversations.entities[id]
    expect(conv?.systemPrompt).toBe('Be terse.')
  })

  describe('connectors on for a new chat', () => {
    it('start off: a new chat has none', () => {
      const store = buildStore()
      expect(selectActiveConnectorsForView(store.getState())).toEqual([])
      const id = store.dispatch(submitUserMessage({ content: 'hi' }))
      expect(store.getState().conversation.conversations.entities[id]).not.toHaveProperty(
        'activeConnectors',
      )
    })

    it('seed the conversation the first send creates, then clear', () => {
      const store = buildStore()
      store.dispatch(pendingConnectorsSet(['notion']))
      expect(selectActiveConnectorsForView(store.getState())).toEqual(['notion'])
      const pending = selectActiveConnectorsForView(store.getState())
      const id = store.dispatch(submitUserMessage({ content: 'hi', activeConnectors: pending }))
      const state = store.getState()
      expect(state.conversation.conversations.entities[id]?.activeConnectors).toEqual(['notion'])
      expect(state.conversation.pendingActiveConnectors).toBeUndefined()
      expect(selectActiveConnectorsForView(state)).toEqual(['notion'])
    })

    // Pending choices belong to the new chat they were made in.
    it('are dropped when the view moves to another chat', () => {
      const store = buildStore()
      const other = store.dispatch(submitUserMessage({ content: 'first' }))
      store.dispatch(currentConversationSet(null))
      store.dispatch(pendingConnectorsSet(['linear']))
      store.dispatch(currentConversationSet(other))
      store.dispatch(currentConversationSet(null))
      expect(selectActiveConnectorsForView(store.getState())).toEqual([])
    })
  })

  it('submitUserMessage ignores systemPrompt when a conversation already exists', () => {
    // An existing conversation already owns its override; a later send must not
    // clobber it via the seed path (the composer writes it directly instead).
    const store = buildStore()
    const first = store.dispatch(submitUserMessage({ content: 'first' }))
    const second = store.dispatch(submitUserMessage({ content: 'second', systemPrompt: 'ignored' }))
    expect(second).toBe(first)
    expect(store.getState().conversation.conversations.entities[first]?.systemPrompt).toBe('')
  })

  it('on per-record decryption failure, drops un-decryptable messages and still switches', async () => {
    // Per-record tolerance (mirrors hydrate()): a message blob that
    // can't be decrypted is dropped from the rendered thread rather
    // than aborting the switch. The expected real-world cause is a
    // stale base64 / foreign-profile record left over from before the
    // dek.content codec swap; losing the whole conversation render
    // because of one such record is worse than skipping it.
    const codec = identityCodec()
    await seedTwoConversations(codec)

    const store = buildStore()
    await runHydration(store.dispatch, codec)
    await store.dispatch(switchConversation(codec, 'b'))

    const brokenCodec: EncryptionCodec = {
      encrypt: async () => new Uint8Array(),
      decrypt: async () => {
        throw new Error('boom-switch')
      },
    }
    await store.dispatch(switchConversation(brokenCodec, 'a'))

    expect(selectCurrentConversationId(store.getState())).toBe('a')
    expect(selectMessagesForCurrentConversation(store.getState())).toEqual([])
    void currentConversationSet
  })
})

describe('forkConversation thunk', () => {
  beforeEach(async () => {
    await clearAll()
  })

  // Seed one conversation with user/assistant/user/assistant, load it into the
  // slice (as the route-driven switchConversation would), and return the store.
  async function seedAndLoad(
    codec: EncryptionCodec,
    convOverrides: Partial<Parameters<typeof persistConversation>[1]> = {},
  ) {
    await persistConversation(codec, {
      id: 'src',
      createdAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:10.000Z',
      dirty: false,
      title: 'Original',
      systemPrompt: 'sys',
      developerContext: 'dev-ctx',
      pinnedAt: null,
      streamingMessageId: null,
      onDevicePhase: null,
      reserveConfirmedAt: null,
      compactionInProgress: false,
      completedSinceLastView: false,
      ...convOverrides,
    })
    await persistMessage(
      codec,
      makeTextPersistedMessage('user', 'q1', {
        id: 's1',
        conversationId: 'src',
        createdAt: '2026-04-20T00:00:01.000Z',
      }),
    )
    await persistMessage(
      codec,
      makeTextPersistedMessage('assistant', 'a1', {
        id: 's2',
        conversationId: 'src',
        createdAt: '2026-04-20T00:00:02.000Z',
        finishedAt: '2026-04-20T00:00:09.000Z',
        terminalReason: 'completed-clean',
        microUsdcCharged: 4200,
        usageTokens: 128,
        contextTokens: 96,
        contextWindow: 8192,
      }),
    )
    await persistMessage(
      codec,
      makeTextPersistedMessage('user', 'q2', {
        id: 's3',
        conversationId: 'src',
        createdAt: '2026-04-20T00:00:03.000Z',
      }),
    )
    await persistMessage(
      codec,
      makeTextPersistedMessage('assistant', 'a2', {
        id: 's4',
        conversationId: 'src',
        createdAt: '2026-04-20T00:00:04.000Z',
        terminalReason: 'completed-clean',
      }),
    )
    const store = buildStore()
    await runHydration(store.dispatch, codec)
    await store.dispatch(switchConversation(codec, 'src'))
    return store
  }

  describe('with connectors on', () => {
    beforeEach(() => vi.stubEnv('VITE_ZS_CONNECTORS', '1'))
    afterEach(() => vi.unstubAllEnvs())

    // A fork continues the chat, and its copied connector calls taint it the
    // same, so the connectors the source had on come along.
    it('keeps the connectors the source had on, in memory and on disk', async () => {
      const codec = identityCodec()
      const store = await seedAndLoad(codec, { activeConnectors: ['linear', 'folder'] })
      const newId = await store.dispatch(
        forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
      )
      expect(conversationSelectors.selectById(store.getState(), newId!)?.activeConnectors).toEqual([
        'linear',
        'folder',
      ])
      const reloaded = buildStore()
      await runHydration(reloaded.dispatch, codec)
      expect(
        conversationSelectors.selectById(reloaded.getState(), newId!)?.activeConnectors,
      ).toEqual(['linear', 'folder'])
    })

    // "Always allow in this chat" was given to that chat: a fork asks again.
    it('does not carry the source chat\'s "always allow" into the fork', async () => {
      const codec = identityCodec()
      const store = await seedAndLoad(codec, {
        activeConnectors: ['linear'],
        trustedConnectors: ['linear'],
      })
      const newId = await store.dispatch(
        forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
      )
      expect(conversationSelectors.selectById(store.getState(), newId!)).not.toHaveProperty(
        'trustedConnectors',
      )
    })

    it('adds none to a fork of a chat that had none', async () => {
      const codec = identityCodec()
      const store = await seedAndLoad(codec)
      const newId = await store.dispatch(
        forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
      )
      expect(conversationSelectors.selectById(store.getState(), newId!)).not.toHaveProperty(
        'activeConnectors',
      )
    })
  })

  it('copies the prefix up to and including the fork point into a new conversation', async () => {
    const codec = identityCodec()
    const store = await seedAndLoad(codec)

    const newId = await store.dispatch(
      forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
    )
    expect(typeof newId).toBe('string')
    expect(newId).not.toBe('src')

    // New conversation inserted into the sidebar adapter, unpinned, title
    // copied verbatim from the source (no prefix).
    const forked = conversationSelectors.selectById(store.getState(), newId!)
    expect(forked).toBeTruthy()
    expect(forked!.title).toBe('Original')
    expect(forked!.pinnedAt).toBeNull()
    expect(forked!.systemPrompt).toBe('sys')
    expect(forked!.developerContext).toBe('dev-ctx')

    // Current conversation pointer stays on the source so the route-driven
    // switchConversation into the fork actually loads (does not no-op).
    expect(selectCurrentConversationId(store.getState())).toBe('src')

    // The fork's messages are the prefix [s1, s2] — copied to IDB with new
    // ids, re-pointed conversationId, preserved createdAt, faithful payload.
    const copied = await loadMessagesForConversation(codec, newId!)
    expect(copied.map((m) => extractTextContent(m.items))).toEqual(['q1', 'a1'])
    expect(copied.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(copied.map((m) => m.conversationId)).toEqual([newId, newId])
    expect(copied.map((m) => m.id)).not.toContain('s1')
    expect(copied.map((m) => m.id)).not.toContain('s2')
    expect(copied.map((m) => m.createdAt)).toEqual([
      '2026-04-20T00:00:01.000Z',
      '2026-04-20T00:00:02.000Z',
    ])
    expect(copied[1].microUsdcCharged).toBe(4200)
    expect(copied[1].usageTokens).toBe(128)
    expect(copied[1].contextTokens).toBe(96)
    expect(copied[1].contextWindow).toBe(8192)
    expect(copied[1].terminalReason).toBe('completed-clean')
    // The branch keeps each turn's footer time and duration.
    expect(copied[1].finishedAt).toBe('2026-04-20T00:00:09.000Z')
    expect('finishedAt' in copied[0]).toBe(false)
    expect('viewerEdit' in copied[0]).toBe(false)
  })

  // Without it, regenerating the edit after a reload or in a branch would send
  // its prompt as an ordinary message, or its picture to an unattested node.
  it.each([true, false])(
    'keeps an image-viewer edit through a reload and a fork (attested-only: %s)',
    async (requireTee) => {
      const codec = identityCodec()
      const viewerEdit = { imageId: 'img-1', requireTee }
      await persistMessage(
        codec,
        makeTextPersistedMessage('user', 'make it red', {
          id: 's5',
          conversationId: 'src',
          createdAt: '2026-04-20T00:00:05.000Z',
          viewerEdit,
        }),
      )
      const store = await seedAndLoad(codec)
      expect(messageSelectors.selectById(store.getState(), 's5')?.viewerEdit).toEqual(viewerEdit)
      const newId = await store.dispatch(
        forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's5' }),
      )
      const copied = await loadMessagesForConversation(codec, newId!)
      expect(copied.at(-1)?.viewerEdit).toEqual(viewerEdit)
    },
  )

  it('leaves the source conversation byte-identical (fork is strictly additive)', async () => {
    const codec = identityCodec()
    const store = await seedAndLoad(codec)
    const before = await loadMessagesForConversation(codec, 'src')

    await store.dispatch(
      forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
    )

    const after = await loadMessagesForConversation(codec, 'src')
    expect(after).toEqual(before)
    expect(after.map((m) => m.id)).toEqual(['s1', 's2', 's3', 's4'])
    // Source conversation untouched (still not pinned, still current).
    expect(conversationSelectors.selectById(store.getState(), 'src')!.title).toBe('Original')
    expect(selectCurrentConversationId(store.getState())).toBe('src')
  })

  it('never dispatches a stream / regenerate on fork', async () => {
    const codec = identityCodec()
    const store = await seedAndLoad(codec)

    const newId = await store.dispatch(
      forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
    )

    // No stream in flight anywhere; no error surfaced.
    expect(store.getState().conversation.error).toBeNull()
    for (const cid of store.getState().conversation.conversations.ids as string[]) {
      expect(
        store.getState().conversation.conversations.entities[cid]!.streamingMessageId,
      ).toBeNull()
    }
    // The fork's messages are not resident in the slice — they load lazily on
    // navigation via switchConversation (only the source's remain).
    expect(
      (store.getState().conversation.messages.ids as string[]).every((mid) =>
        ['s1', 's2', 's3', 's4'].includes(mid),
      ),
    ).toBe(true)
    void newId
  })

  it('does not inherit pinnedAt and passes a null title through unchanged', async () => {
    const codec = identityCodec()
    const store = await seedAndLoad(codec, { title: null, pinnedAt: '2026-04-20T00:00:09.000Z' })

    const newId = await store.dispatch(
      forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 's2' }),
    )
    const forked = conversationSelectors.selectById(store.getState(), newId!)
    // Null original title stays null (renders the "New conversation" fallback).
    expect(forked!.title).toBeNull()
    // Forks start unpinned regardless of the source's pinned state.
    expect(forked!.pinnedAt).toBeNull()
  })

  it('returns null when the fork point is not found', async () => {
    const codec = identityCodec()
    const store = await seedAndLoad(codec)
    const result = await store.dispatch(
      forkConversation(codec, { sourceConversationId: 'src', throughMessageId: 'nope' }),
    )
    expect(result).toBeNull()
  })
})
