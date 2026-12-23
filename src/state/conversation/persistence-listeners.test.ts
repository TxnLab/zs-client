import 'fake-indexeddb/auto'
import { configureStore, createListenerMiddleware } from '@reduxjs/toolkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import conversationReducer, {
  assistantMessageRegenerated,
  assistantMessageStarted,
  conversationCompacted,
  conversationConnectorTrusted,
  connectorCallDecided,
  conversationCreated,
  conversationPinned,
  conversationUnpinned,
  imageEditFromLightboxRequested,
  viewerEditHeldToAttested,
  messageReceiptApplied,
  sessionCleared,
  streamTerminated,
  textDeltaAppended,
  tokenUsageReported,
  userMessageSubmitted,
} from './slice.ts'
import { registerPersistenceListeners } from './persistence-listeners.ts'
import {
  clearAll,
  deleteMessageRecord,
  type EncryptionCodec,
  getMessagesForConversation,
  getMostRecentConversationRecord,
  hydrate,
  identityCodec,
  loadMessagesForConversation,
  persistConversation,
  persistMessage,
  setActiveCredentialId,
} from '../../persistence/index.ts'
import { serializableCheck } from '../serializable.ts'

// Wrap deleteMessageRecord in a spy that delegates to the real
// implementation so individual tests can inject a one-shot IDB failure
// (the regenerate eviction path has no codec to fail through).
vi.mock('../../persistence/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../persistence/index.ts')>()
  return {
    ...actual,
    deleteMessageRecord: vi.fn(actual.deleteMessageRecord),
    persistMessage: vi.fn(actual.persistMessage),
    persistConversation: vi.fn(actual.persistConversation),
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
  return { store, startListening }
}

async function waitForConvCount(expected: number) {
  await vi.waitFor(async () => {
    const rec = await getMostRecentConversationRecord()
    if (expected === 0) {
      expect(rec).toBeNull()
    } else {
      expect(rec).not.toBeNull()
    }
  })
}

describe('persistence listeners', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('conversationCreated writes a ConversationRecord immediately', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      await waitForConvCount(1)
      const rec = await getMostRecentConversationRecord()
      expect(rec?.id).toBe(id)
    } finally {
      unsub()
    }
  })

  it('conversationPinned then conversationUnpinned re-persist the pinnedAt change', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      await waitForConvCount(1)

      store.dispatch(conversationPinned({ id, pinnedAt: '2026-04-25T12:00:00.000Z' }))
      await vi.waitFor(async () => {
        const { conversations } = await hydrate(identityCodec())
        expect(conversations.find((c) => c.id === id)?.pinnedAt).toBe('2026-04-25T12:00:00.000Z')
      })

      store.dispatch(conversationUnpinned({ id }))
      await vi.waitFor(async () => {
        const { conversations } = await hydrate(identityCodec())
        expect(conversations.find((c) => c.id === id)?.pinnedAt).toBeNull()
      })
    } finally {
      unsub()
    }
  })

  it('"always allow in this chat" is saved with the conversation', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const action = store.dispatch(conversationCreated())
      const id = (action as ReturnType<typeof conversationCreated>).payload.id
      await waitForConvCount(1)
      store.dispatch(conversationConnectorTrusted({ id, vendorId: 'linear' }))
      await vi.waitFor(async () => {
        const { conversations } = await hydrate(identityCodec())
        expect(conversations.find((c) => c.id === id)?.trustedConnectors).toEqual(['linear'])
      })
    } finally {
      unsub()
      vi.unstubAllEnvs()
    }
  })

  it('userMessageSubmitted writes the message and conversation immediately', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'hi', conversationId }))

      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(1)
      })
      const msgs = await getMessagesForConversation(conversationId)
      expect(msgs[0].role).toBe('user')
    } finally {
      unsub()
    }
  })

  it('imageEditFromLightboxRequested writes the user prompt message to IDB', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(
        imageEditFromLightboxRequested({
          prompt: 'make the sky purple',
          conversationId,
          seed: { id: 'img-1', dataUrl: 'data:image/png;base64,AAAA', mime: 'image/png' },
          binding: {
            operatorId: 1n,
            modelId: 'm',
            nodeId: 0n,
            baseUrl: 'https://example.test',
            contextWindow: null,
            maxOutputTokens: null,
            outputModalities: ['image'],
            inputModalities: [],
          },
        }),
      )

      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(1)
      })
      const msgs = await loadMessagesForConversation(identityCodec(), conversationId)
      expect(msgs[0].role).toBe('user')
      expect(msgs[0].viewerEdit).toEqual({ imageId: 'img-1', requireTee: false })

      store.dispatch(viewerEditHeldToAttested({ messageId: msgs[0].id }))
      await vi.waitFor(async () => {
        const [prompt] = await loadMessagesForConversation(identityCodec(), conversationId)
        expect(prompt.viewerEdit).toEqual({ imageId: 'img-1', requireTee: true })
      })
    } finally {
      unsub()
    }
  })

  it('streaming mid-chunks do NOT write the assistant message; only the terminal write does', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'go', conversationId }))
      const assistantId = 'assistant-1'
      store.dispatch(assistantMessageStarted({ id: assistantId, conversationId }))

      // Wait for the user-message write to land.
      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(1)
      })

      store.dispatch(
        textDeltaAppended({
          messageId: assistantId,
          itemId: `${assistantId}:text`,
          delta: 'hel',
        }),
      )
      store.dispatch(
        textDeltaAppended({
          messageId: assistantId,
          itemId: `${assistantId}:text`,
          delta: 'lo',
        }),
      )

      // Give the event loop a chance — no assistant write should have happened.
      await new Promise((r) => setTimeout(r, 20))
      let msgs = await getMessagesForConversation(conversationId)
      expect(msgs).toHaveLength(1)
      expect(msgs[0].role).toBe('user')

      store.dispatch(
        streamTerminated({
          messageId: assistantId,
          reason: 'completed-clean',
        }),
      )

      await vi.waitFor(async () => {
        const ms = await getMessagesForConversation(conversationId)
        expect(ms).toHaveLength(2)
      })
      msgs = await getMessagesForConversation(conversationId)
      const assistantRec = msgs.find((m) => m.id === assistantId)
      expect(assistantRec?.role).toBe('assistant')
      expect(assistantRec?.terminalReason).toBe('completed-clean')
    } finally {
      unsub()
    }
  })

  it('sessionCleared does NOT trigger any AEAD/IDB write — privacy invariant', async () => {
    const { store, startListening } = buildHarness()

    let encryptCalls = 0
    let decryptCalls = 0
    const inner = identityCodec()
    const spyCodec: EncryptionCodec = {
      encrypt: async (plaintext, aad) => {
        encryptCalls += 1
        return inner.encrypt(plaintext, aad)
      },
      decrypt: async (ciphertext, aad) => {
        decryptCalls += 1
        return inner.decrypt(ciphertext, aad)
      },
    }
    const unsub = registerPersistenceListeners(startListening, spyCodec)
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'survive me', conversationId }))
      await waitForConvCount(1)
      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(1)
      })

      const encryptCallsBefore = encryptCalls
      const recBefore = await getMostRecentConversationRecord()
      const msgsBefore = await getMessagesForConversation(conversationId)
      expect(recBefore).not.toBeNull()
      expect(msgsBefore).toHaveLength(1)

      // The action under test. Should NOT cascade into any AEAD write.
      store.dispatch(sessionCleared())

      // Give microtask-scheduled listener-middleware effects a chance.
      await new Promise((r) => setTimeout(r, 30))

      expect(encryptCalls).toBe(encryptCallsBefore)
      expect(decryptCalls).toBe(0)

      // Ciphertext at-rest survives the in-memory wipe.
      const recAfter = await getMostRecentConversationRecord()
      const msgsAfter = await getMessagesForConversation(conversationId)
      expect(recAfter?.id).toBe(recBefore?.id)
      expect(msgsAfter).toHaveLength(1)

      // And the slice itself is empty.
      expect(store.getState().conversation.currentConversationId).toBeNull()
    } finally {
      unsub()
    }
  })

  // Stop ends the turn (terminal snapshot saved) before the stopped prompt
  // records "not run"; that late word must reach disk too.
  it('a connector outcome recorded after the turn ended is saved', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'go', conversationId }))
      store.dispatch(assistantMessageStarted({ id: 'a1', conversationId }))
      store.dispatch(textDeltaAppended({ messageId: 'a1', itemId: 't', delta: 'Looking.' }))
      store.dispatch(streamTerminated({ messageId: 'a1', reason: 'user-aborted' }))
      store.dispatch(
        connectorCallDecided({
          messageId: 'a1',
          seatId: 'fc_1',
          name: 'linear__list_issues',
          decision: 'not-run',
        }),
      )
      await vi.waitFor(async () => {
        const messages = await loadMessagesForConversation(identityCodec(), conversationId)
        const a = messages.find((m) => m.id === 'a1')
        expect(a?.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: 'fc_1', connectorDecision: 'not-run' }),
          ]),
        )
      })
    } finally {
      unsub()
      vi.unstubAllEnvs()
    }
  })

  it('assistantMessageRegenerated evicts the prior assistant record from IDB', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'go', conversationId }))
      const assistantId = 'a-old'
      store.dispatch(assistantMessageStarted({ id: assistantId, conversationId }))
      store.dispatch(streamTerminated({ messageId: assistantId, reason: 'completed-clean' }))

      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(2)
      })
      const before = await getMessagesForConversation(conversationId)
      expect(before.find((m) => m.id === assistantId)).toBeDefined()

      store.dispatch(assistantMessageRegenerated({ messageId: assistantId, conversationId }))

      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs.find((m) => m.id === assistantId)).toBeUndefined()
      })
      // User message survives.
      const after = await getMessagesForConversation(conversationId)
      expect(after.filter((m) => m.role === 'user')).toHaveLength(1)
    } finally {
      unsub()
    }
  })

  it('streamTerminated bumps the parent conversation record updatedAt', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'go', conversationId }))
      store.dispatch(assistantMessageStarted({ id: 'a1', conversationId }))

      await vi.waitFor(async () => {
        const rec = await getMostRecentConversationRecord()
        expect(rec).not.toBeNull()
      })
      const before = await getMostRecentConversationRecord()
      const beforeUpdatedAt = before!.updatedAt

      await new Promise((r) => setTimeout(r, 5))
      store.dispatch(streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))

      await vi.waitFor(async () => {
        const rec = await getMostRecentConversationRecord()
        expect(rec!.updatedAt).not.toBe(beforeUpdatedAt)
      })
    } finally {
      unsub()
    }
  })

  it('conversationCompacted writes the anchor and re-persists the superseded messages with compactedOut: true', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'hi', conversationId }))
      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(1)
      })
      const userMsg = (await getMessagesForConversation(conversationId))[0]

      store.dispatch(
        conversationCompacted({
          conversationId,
          summary: 'rolled up',
          supersededMessageIds: [userMsg.id],
        }),
      )

      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        // Anchor + the original (now flagged compactedOut).
        expect(msgs).toHaveLength(2)
      })

      const recs = await getMessagesForConversation(conversationId)
      const anchor = recs.find((r) => r.role === 'developer')
      const original = recs.find((r) => r.id === userMsg.id)
      expect(anchor).toBeDefined()
      expect(original).toBeDefined()
      // Decrypt path is exercised by loadMessagesForConversation in
      // production; here we round-trip through the same codec to
      // surface the compactedOut flag from the priv blob.
      const { loadMessagesForConversation } = await import('../../persistence/index.ts')
      const decrypted = await loadMessagesForConversation(identityCodec(), conversationId)
      const decryptedOriginal = decrypted.find((m) => m.id === userMsg.id)
      expect(decryptedOriginal?.compactedOut).toBe(true)
      const decryptedAnchor = decrypted.find((m) => m.role === 'developer')
      expect(decryptedAnchor?.compactionAnchor).toBe(true)
    } finally {
      unsub()
    }
  })

  // Two persisted exchanges, each assistant turn carrying a pre-compaction
  // usage pin, as a long chat looks on disk just before a manual compaction.
  async function seedTwoExchanges(store: ReturnType<typeof buildHarness>['store']) {
    const convAction = store.dispatch(conversationCreated())
    const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
    const exchange = (content: string, assistantId: string, tokens: number) => {
      store.dispatch(userMessageSubmitted({ content, conversationId }))
      store.dispatch(assistantMessageStarted({ id: assistantId, conversationId }))
      store.dispatch(
        textDeltaAppended({ messageId: assistantId, itemId: `${assistantId}:t`, delta: 'ok' }),
      )
      store.dispatch(streamTerminated({ messageId: assistantId, reason: 'completed-clean' }))
      store.dispatch(
        tokenUsageReported({ promptTokens: tokens, completionTokens: 0, messageId: assistantId }),
      )
    }
    exchange('first', 'a1', 9000)
    exchange('second', 'a2', 12000)
    await vi.waitFor(async () => {
      const msgs = await loadMessagesForConversation(identityCodec(), conversationId)
      expect(msgs).toHaveLength(4)
      expect(msgs.find((m) => m.id === 'a2')?.contextTokens).toBe(12000)
    })
    const u1 = Object.values(store.getState().conversation.messages.entities).find(
      (m) => m?.role === 'user' && m.items.some((i) => i.type === 'text' && i.text === 'first'),
    )
    if (!u1) throw new Error('expected the first user turn')
    vi.mocked(persistMessage).mockClear()
    vi.mocked(persistConversation).mockClear()
    return { conversationId, u1Id: u1.id }
  }

  it('conversationCompacted persists the re-pinned surviving turn before the conversation, so a reload keeps the post-compaction pin', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const { conversationId, u1Id } = await seedTwoExchanges(store)
      store.dispatch(
        conversationCompacted({
          conversationId,
          summary: 'rolled up',
          supersededMessageIds: [u1Id, 'a1'],
          survivingUsageTokens: 75,
          survivingAssistantId: 'a2',
        }),
      )
      await vi.waitFor(() => expect(persistConversation).toHaveBeenCalledTimes(1))

      // Write order: anchor → superseded → surviving turn → conversation last.
      const writtenIds = vi.mocked(persistMessage).mock.calls.map(([, m]) => m.id)
      expect(writtenIds.slice(1)).toEqual([u1Id, 'a1', 'a2'])
      const a2Order = vi.mocked(persistMessage).mock.invocationCallOrder[writtenIds.indexOf('a2')]
      expect(a2Order).toBeLessThan(vi.mocked(persistConversation).mock.invocationCallOrder[0])

      // Reload: what hydrates is the decrypted IDB record, and both gate
      // floors read this turn's `contextTokens ?? usageTokens`.
      const reloaded = await loadMessagesForConversation(identityCodec(), conversationId)
      const a2 = reloaded.find((m) => m.id === 'a2')
      expect(a2?.usageTokens).toBe(75)
      expect(a2?.contextTokens).toBe(75)
    } finally {
      unsub()
    }
  })

  it('conversationCompacted with a null survivingAssistantId writes no extra message', async () => {
    const { store, startListening } = buildHarness()
    const unsub = registerPersistenceListeners(startListening, identityCodec())
    try {
      const { conversationId, u1Id } = await seedTwoExchanges(store)
      store.dispatch(
        conversationCompacted({
          conversationId,
          summary: 'rolled up',
          supersededMessageIds: [u1Id, 'a1'],
          survivingUsageTokens: 75,
        }),
      )
      await vi.waitFor(() => expect(persistConversation).toHaveBeenCalledTimes(1))
      const writtenIds = vi.mocked(persistMessage).mock.calls.map(([, m]) => m.id)
      expect(writtenIds).toHaveLength(3)
      expect(writtenIds.slice(1)).toEqual([u1Id, 'a1'])
      const reloaded = await loadMessagesForConversation(identityCodec(), conversationId)
      expect(reloaded.find((m) => m.id === 'a2')?.contextTokens).toBe(12000)
    } finally {
      unsub()
    }
  })

  it('messageReceiptApplied re-persist failure logs at error level and dispatches streamErrored', async () => {
    const { store, startListening } = buildHarness()
    let failing = false
    const inner = identityCodec()
    const codec: EncryptionCodec = {
      encrypt: async (plaintext, aad) => {
        if (failing) throw new Error('encrypt boom')
        return inner.encrypt(plaintext, aad)
      },
      decrypt: (ciphertext, aad) => inner.decrypt(ciphertext, aad),
    }
    const logger = { warn: vi.fn(), error: vi.fn() }
    const unsub = registerPersistenceListeners(startListening, codec, logger)
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      const assistantId = 'a-receipt'
      store.dispatch(assistantMessageStarted({ id: assistantId, conversationId }))
      await waitForConvCount(1)

      failing = true
      store.dispatch(
        messageReceiptApplied({
          messageId: assistantId,
          ticketId: 't1',
          microUsdcCharged: 42,
          cachedInputCount: 0,
          billedTokens: 0,
        }),
      )

      await vi.waitFor(() => {
        expect(logger.error).toHaveBeenCalledWith(
          'persist receipt update failed',
          expect.any(Error),
        )
      })
      expect(logger.warn).not.toHaveBeenCalled()
      expect(store.getState().conversation.error?.copy).toContain('Failed to persist receipt')
    } finally {
      unsub()
    }
  })

  it('assistantMessageRegenerated eviction failure logs at error level and dispatches streamErrored', async () => {
    const { store, startListening } = buildHarness()
    const logger = { warn: vi.fn(), error: vi.fn() }
    const unsub = registerPersistenceListeners(startListening, identityCodec(), logger)
    try {
      const convAction = store.dispatch(conversationCreated())
      const conversationId = (convAction as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'go', conversationId }))
      const assistantId = 'a-evict-fail'
      store.dispatch(assistantMessageStarted({ id: assistantId, conversationId }))
      store.dispatch(streamTerminated({ messageId: assistantId, reason: 'completed-clean' }))
      await vi.waitFor(async () => {
        const msgs = await getMessagesForConversation(conversationId)
        expect(msgs).toHaveLength(2)
      })

      vi.mocked(deleteMessageRecord).mockRejectedValueOnce(new Error('idb delete boom'))
      store.dispatch(assistantMessageRegenerated({ messageId: assistantId, conversationId }))

      await vi.waitFor(() => {
        expect(logger.error).toHaveBeenCalledWith(
          'persist regenerate delete failed',
          expect.any(Error),
        )
      })
      expect(logger.warn).not.toHaveBeenCalled()
      expect(store.getState().conversation.error?.copy).toContain('Failed to evict message')
    } finally {
      unsub()
    }
  })
})
