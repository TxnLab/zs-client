import 'fake-indexeddb/auto'
import { configureStore } from '@reduxjs/toolkit'
import { beforeEach, describe, expect, it } from 'vitest'
import conversationReducer, {
  messageSelectors,
  selectHydrationStatus,
  selectMessagesForCurrentConversation,
} from './slice.ts'
import { extractTextContent } from './response-item.ts'
import { makeTextPersistedMessage } from './test-helpers.ts'
import { runHydration } from './hydration.ts'
import {
  clearAll,
  identityCodec,
  persistConversation,
  persistMessage,
  setActiveCredentialId,
  type EncryptionCodec,
} from '../../persistence/index.ts'
import { serializableCheck } from '../serializable.ts'

setActiveCredentialId('test-credential')

function buildStore() {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
  })
  return store
}

describe('runHydration', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('on empty DB, succeeds with no entities', async () => {
    const store = buildStore()
    await runHydration(store.dispatch, identityCodec())
    expect(selectHydrationStatus(store.getState())).toBe('ready')
    expect(store.getState().conversation.currentConversationId).toBeNull()
    expect(messageSelectors.selectTotal(store.getState())).toBe(0)
  })

  it('populates conversations after persisting data, but leaves currentConversationId null and messages unloaded', async () => {
    // Hydration loads all
    // conversations' decrypted titles/pubs (sidebar still needs them)
    // but no longer pre-sets `currentConversationId` or pre-loads the
    // most-recent conversation's messages — the URL is the source of
    // truth for the active conversation, and messages load on demand
    // via the route loader / route-driven `switchConversation`
    // dispatch when /chat/$id mounts.
    const codec = identityCodec()
    await persistConversation(codec, {
      id: 'c1',
      createdAt: '2026-04-21T00:00:00.000Z',
      updatedAt: '2026-04-21T00:00:10.000Z',
      dirty: false,
      title: null,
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
      makeTextPersistedMessage('user', 'hi', {
        id: 'u1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
    )
    await persistMessage(
      codec,
      makeTextPersistedMessage('assistant', 'hello back', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
        terminalReason: 'completed-clean',
      }),
    )

    const store = buildStore()
    await runHydration(store.dispatch, codec)

    expect(selectHydrationStatus(store.getState())).toBe('ready')
    expect(store.getState().conversation.currentConversationId).toBeNull()
    expect(store.getState().conversation.conversations.ids).toContain('c1')
    expect(messageSelectors.selectTotal(store.getState())).toBe(0)
    expect(selectMessagesForCurrentConversation(store.getState())).toEqual([])
    void extractTextContent
  })

  it('drops un-decryptable records but still completes hydration', async () => {
    // Per-record tolerance: a record that can't be decrypted under the
    // active codec (e.g. a stale identityCodec() base64 blob predating
    // the dek.content swap, or a foreign-profile record) must be dropped
    // rather than abort the whole hydration — losing every fresh record
    // because one stale record is unreadable is worse than skipping the
    // one. Mirrors the diagnostics-side per-record skip-on-fail.
    const store = buildStore()
    const brokenCodec: EncryptionCodec = {
      encrypt: async () => new Uint8Array(),
      decrypt: async () => {
        throw new Error('decrypt kaboom')
      },
    }
    await persistConversation(identityCodec(), {
      id: 'c1',
      createdAt: '2026-04-21T00:00:00.000Z',
      updatedAt: '2026-04-21T00:00:00.000Z',
      dirty: false,
      title: null,
      systemPrompt: '',
      developerContext: '',
      pinnedAt: null,
      streamingMessageId: null,
      onDevicePhase: null,
      reserveConfirmedAt: null,
      compactionInProgress: false,
      completedSinceLastView: false,
    })

    await runHydration(store.dispatch, brokenCodec)
    expect(selectHydrationStatus(store.getState())).toBe('ready')
    expect(store.getState().conversation.conversations.ids).not.toContain('c1')
  })
})
