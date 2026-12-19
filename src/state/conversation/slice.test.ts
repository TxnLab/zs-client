import { afterEach, describe, expect, it, vi } from 'vitest'
import reducer, {
  annotationAdded,
  assistantMessageRegenerated,
  assistantMessageStarted,
  assistantNoticeApplied,
  assistantOnDevicePhaseChanged,
  assistantReserveConfirmed,
  compactionCompleted,
  compactionFailed,
  compactionStarted,
  conversationCompacted,
  conversationCreated,
  conversationHistoryRewritten,
  conversationPinned,
  conversationSystemPromptSet,
  conversationConnectorsSet,
  pendingConnectorsSet,
  conversationTitleGenerated,
  conversationUnpinned,
  conversationsAdapter,
  connectorCallSeated,
  conversationsMerged,
  connectorCallDecided,
  conversationConnectorTrusted,
  selectPinnedConversations,
  selectUnpinnedConversationsByUpdatedAtDesc,
  messagesReplacedForConversation,
  currentConversationSet,
  zsToolCallStatusChanged,
  zsImageProgress,
  zsImagePartial,
  imageRouteProgress,
  imageRoutePartial,
  hydrationFailed,
  hydrationStarted,
  hydrationSucceeded,
  messagesAdapter,
  messageSelectors,
  conversationSelectors,
  outputItemOpened,
  outputItemClosed,
  reasoningDeltaAppended,
  selectAnySettlementWindowOpen,
  selectCurrentConversation,
  selectLastAssistantModelForCurrentConversation,
  selectMessagesForCurrentConversation,
  selectOpenSettlementWindowCount,
  sessionCleared,
  settlementWindowAbandoned,
  settlementWindowOpened,
  ticketSettleConfirmed,
  streamErrored,
  chatErrorDismissed,
  streamTerminated,
  textDeltaAppended,
  tokenUsageReported,
  messageReceiptApplied,
  toolCallArgumentsAppended,
  toolCallTimed,
  userMessageEdited,
  userMessageSubmitted,
  type ChatMessage,
  type Conversation,
  type ConversationState,
  type TerminalReason,
} from './slice.ts'
import {
  extractTextContent,
  messagesToWireInput,
  type ZsToolCallItem,
  type ResponseItem,
  type TextItem,
  type ToolCallItem,
  type ReasoningItem,
} from './response-item.ts'
import { makeTextMessage } from './test-helpers.ts'
import { persistedContextTokens } from '../../chat/context-window.ts'
import { payloadFromMessage } from '../../stream/error-catalog.ts'

function emptyState(overrides: Partial<ConversationState> = {}): ConversationState {
  return {
    conversations: conversationsAdapter.getInitialState(),
    messages: messagesAdapter.getInitialState(),
    currentConversationId: null,
    hydrationStatus: 'idle',
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
    ...overrides,
  }
}

function mkConv(id = 'conv-1', extra: Partial<Conversation> = {}): Conversation {
  return {
    id,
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
    ...extra,
  }
}

function mkMsg(over: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    conversationId: 'c1',
    role: 'assistant',
    createdAt: '2026-04-21T00:00:01.000Z',
    terminalReason: null,
    dirty: false,
    items: [],
    microUsdcCharged: null,
    cachedInputCount: null,
    proxyCost: null,
    model: null,
    usageTokens: null,
    contextTokens: null,
    contextWindow: null,
    incompleteReason: null,
    compactedOut: false,
    compactionAnchor: false,
    ...over,
  }
}

function seed(
  conv: Conversation,
  msgs: ChatMessage[],
  overrides: Partial<ConversationState> = {},
): ConversationState {
  return emptyState({
    conversations: conversationsAdapter.upsertOne(conversationsAdapter.getInitialState(), conv),
    messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), msgs),
    currentConversationId: conv.id,
    ...overrides,
  })
}

describe('conversation slice', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('conversationCreated adds a conversation and sets currentConversationId', () => {
    const next = reducer(
      emptyState(),
      conversationCreated({ id: 'c1', createdAt: '2026-04-21T00:00:00.000Z' }),
    )
    expect(next.currentConversationId).toBe('c1')
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv).toMatchObject({ id: 'c1', dirty: true, title: null })
  })

  it('conversationCreated pins a developerContext seed at creation', () => {
    const next = reducer(
      emptyState(),
      conversationCreated({ id: 'c1', createdAt: '2026-04-21T00:00:00.000Z' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    // Default-injected by the prepare callback. The format is asserted in
    // response-item.test.ts; here we only confirm a YYYY-MM-DD seed lands
    // on the conversation entity (post-wire-role-discipline shape).
    expect(conv?.developerContext).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('conversationCreated honours an explicit developerContext payload', () => {
    const next = reducer(
      emptyState(),
      conversationCreated({
        id: 'c1',
        createdAt: '2026-04-21T00:00:00.000Z',
        developerContext: 'The current date is Friday, May 8, 2026 (UTC).',
      }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.developerContext).toBe('The current date is Friday, May 8, 2026 (UTC).')
  })

  it('conversationCreated initializes pinnedAt to null', () => {
    const next = reducer(
      emptyState(),
      conversationCreated({ id: 'c1', createdAt: '2026-04-21T00:00:00.000Z' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.pinnedAt).toBeNull()
  })

  it('conversationCreated defaults systemPrompt to "" and honours an explicit seed', () => {
    const bare = reducer(
      emptyState(),
      conversationCreated({ id: 'c1', createdAt: '2026-04-21T00:00:00.000Z' }),
    )
    expect(conversationSelectors.selectById({ conversation: bare }, 'c1')?.systemPrompt).toBe('')

    const seeded = reducer(
      emptyState(),
      conversationCreated({
        id: 'c2',
        createdAt: '2026-04-21T00:00:00.000Z',
        systemPrompt: 'Answer as a pirate.',
      }),
    )
    expect(conversationSelectors.selectById({ conversation: seeded }, 'c2')?.systemPrompt).toBe(
      'Answer as a pirate.',
    )
  })

  it('conversationPinned stamps pinnedAt, sets dirty, and does not bump updatedAt', () => {
    const seeded = seed(mkConv('c1', { updatedAt: '2026-04-20T00:00:00.000Z', dirty: false }), [])
    const next = reducer(
      seeded,
      conversationPinned({ id: 'c1', pinnedAt: '2026-04-25T12:00:00.000Z' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.pinnedAt).toBe('2026-04-25T12:00:00.000Z')
    expect(conv?.dirty).toBe(true)
    // Pinning is metadata, like rename — the rail order must not shift.
    expect(conv?.updatedAt).toBe('2026-04-20T00:00:00.000Z')
  })

  it('conversationPinned auto-stamps a timestamp when none is supplied', () => {
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(seeded, conversationPinned({ id: 'c1' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.pinnedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('conversationPinned is a no-op when already pinned (does not re-stamp)', () => {
    const seeded = seed(mkConv('c1', { pinnedAt: '2026-04-21T00:00:00.000Z' }), [])
    const next = reducer(
      seeded,
      conversationPinned({ id: 'c1', pinnedAt: '2026-04-25T12:00:00.000Z' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.pinnedAt).toBe('2026-04-21T00:00:00.000Z')
  })

  it('conversationUnpinned clears pinnedAt and sets dirty', () => {
    const seeded = seed(mkConv('c1', { pinnedAt: '2026-04-21T00:00:00.000Z', dirty: false }), [])
    const next = reducer(seeded, conversationUnpinned({ id: 'c1' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.pinnedAt).toBeNull()
    expect(conv?.dirty).toBe(true)
  })

  it('conversationSystemPromptSet stores the override, sets dirty, and does not bump updatedAt', () => {
    const seeded = seed(mkConv('c1', { updatedAt: '2026-04-20T00:00:00.000Z', dirty: false }), [])
    const next = reducer(
      seeded,
      conversationSystemPromptSet({ id: 'c1', systemPrompt: 'Answer as a pirate.' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.systemPrompt).toBe('Answer as a pirate.')
    expect(conv?.dirty).toBe(true)
    // Editing the override is config, like pin — the rail order must not shift.
    expect(conv?.updatedAt).toBe('2026-04-20T00:00:00.000Z')
  })

  it('conversationSystemPromptSet with "" clears the override (falls back to global)', () => {
    const seeded = seed(mkConv('c1', { systemPrompt: 'Answer as a pirate.', dirty: false }), [])
    const next = reducer(seeded, conversationSystemPromptSet({ id: 'c1', systemPrompt: '' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.systemPrompt).toBe('')
    expect(conv?.dirty).toBe(true)
  })

  it('conversationSystemPromptSet is a no-op when the value is unchanged', () => {
    const seeded = seed(mkConv('c1', { systemPrompt: 'same', dirty: false }), [])
    const next = reducer(seeded, conversationSystemPromptSet({ id: 'c1', systemPrompt: 'same' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.dirty).toBe(false)
  })

  // Pending + menu choices are the new chat's, and the profile's that made them.
  it('drops a new chat’s pending connectors on lock and on another profile’s hydration', () => {
    const base = seed(mkConv('c1'), [])
    const pending = reducer(
      { ...base, currentConversationId: null },
      pendingConnectorsSet(['linear']),
    )
    expect(pending.pendingActiveConnectors).toEqual(['linear'])
    expect(reducer(pending, sessionCleared()).pendingActiveConnectors).toBeUndefined()
    expect(
      reducer(
        pending,
        hydrationSucceeded({ conversations: [], messages: [], currentConversationId: null }),
      ).pendingActiveConnectors,
    ).toBeUndefined()
  })

  it('conversationConnectorsSet stores the chat’s connectors, sets dirty, and does not bump updatedAt', () => {
    const seeded = seed(mkConv('c1', { updatedAt: '2026-04-20T00:00:00.000Z', dirty: false }), [])
    const next = reducer(seeded, conversationConnectorsSet({ id: 'c1', vendorIds: ['notion'] }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.activeConnectors).toEqual(['notion'])
    expect(conv?.dirty).toBe(true)
    expect(conv?.updatedAt).toBe('2026-04-20T00:00:00.000Z')
  })

  it('conversationConnectorsSet with none drops the field, and is a no-op when unchanged', () => {
    const seeded = seed(mkConv('c1', { activeConnectors: ['linear'], dirty: false }), [])
    const same = reducer(seeded, conversationConnectorsSet({ id: 'c1', vendorIds: ['linear'] }))
    expect(conversationSelectors.selectById({ conversation: same }, 'c1')?.dirty).toBe(false)
    const cleared = reducer(seeded, conversationConnectorsSet({ id: 'c1', vendorIds: [] }))
    const conv = conversationSelectors.selectById({ conversation: cleared }, 'c1')
    expect(conv).not.toHaveProperty('activeConnectors')
    expect(conv?.dirty).toBe(true)
  })

  it('pinned/unpinned selectors split the rail and order pinned newest-pin-first', () => {
    const seeded = seed(
      mkConv('c1', {
        title: 'Pinned earlier',
        pinnedAt: '2026-04-21T00:00:00.000Z',
        updatedAt: '2026-04-25T00:00:00.000Z',
      }),
      [],
    )
    seeded.conversations = conversationsAdapter.upsertMany(seeded.conversations, [
      mkConv('c2', {
        title: 'Pinned later',
        pinnedAt: '2026-04-23T00:00:00.000Z',
        updatedAt: '2026-04-20T00:00:00.000Z',
      }),
      mkConv('c3', { title: 'Unpinned', updatedAt: '2026-04-24T00:00:00.000Z' }),
    ])

    const pinned = selectPinnedConversations({ conversation: seeded })
    expect(pinned.map((c) => c.id)).toEqual(['c2', 'c1'])
    const unpinned = selectUnpinnedConversationsByUpdatedAtDesc({ conversation: seeded })
    expect(unpinned.map((c) => c.id)).toEqual(['c3'])
  })

  it('currentConversationSet switches the pointer', () => {
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(seeded, currentConversationSet('c2'))
    expect(next.currentConversationId).toBe('c2')
  })

  it('currentConversationSet clears lastActualTokens when switching to a different conversation', () => {
    const seeded = seed(mkConv('c1'), [], { lastActualTokens: 1234 })
    const next = reducer(seeded, currentConversationSet('c2'))
    expect(next.lastActualTokens).toBeNull()
  })

  it('currentConversationSet leaves lastActualTokens alone on a same-id set', () => {
    const seeded = seed(mkConv('c1'), [], { lastActualTokens: 1234 })
    const next = reducer(seeded, currentConversationSet('c1'))
    expect(next.lastActualTokens).toBe(1234)
  })

  it('conversationCreated clears lastActualTokens so the context meter does not leak across conversations', () => {
    const seeded = seed(mkConv('c1'), [], { lastActualTokens: 3124 })
    const next = reducer(
      seeded,
      conversationCreated({ id: 'c2', createdAt: '2026-04-22T00:00:00.000Z' }),
    )
    expect(next.currentConversationId).toBe('c2')
    expect(next.lastActualTokens).toBeNull()
  })

  it('conversationCreated clears a lingering error banner from the previous conversation', () => {
    const seeded = seed(mkConv('c1'), [], {
      error: payloadFromMessage('no chunk received for 30000ms'),
    })
    const next = reducer(
      seeded,
      conversationCreated({ id: 'c2', createdAt: '2026-04-22T00:00:00.000Z' }),
    )
    expect(next.error).toBeNull()
  })

  it('currentConversationSet clears a lingering error banner when switching conversations', () => {
    const seeded = seed(mkConv('c1'), [], { error: payloadFromMessage('boom') })
    const next = reducer(seeded, currentConversationSet('c2'))
    expect(next.error).toBeNull()
  })

  it('currentConversationSet leaves the error alone on a same-id set', () => {
    const seeded = seed(mkConv('c1'), [], { error: payloadFromMessage('boom') })
    const next = reducer(seeded, currentConversationSet('c1'))
    expect(next.error?.copy).toBe('boom')
  })

  it('userMessageSubmitted stamps title on first user message when title is null', () => {
    const seeded = seed(mkConv('c1', { title: null }), [])
    const next = reducer(
      seeded,
      userMessageSubmitted({ content: 'Tell me a joke', conversationId: 'c1' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('Tell me a joke')
  })

  it('userMessageSubmitted does not overwrite an existing title on subsequent messages', () => {
    const seeded = seed(mkConv('c1', { title: 'First ask' }), [])
    const next = reducer(
      seeded,
      userMessageSubmitted({
        content: 'a different follow-up',
        conversationId: 'c1',
      }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('First ask')
  })

  it('userMessageSubmitted truncates titles at 40 chars and trims surrounding whitespace', () => {
    const long = '   ' + 'x'.repeat(50) + '   '
    const seeded = seed(mkConv('c1', { title: null }), [])
    const next = reducer(seeded, userMessageSubmitted({ content: long, conversationId: 'c1' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    // slice(0, 40) of "   xxxxx..." is "   xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
    // (3 spaces + 37 x's); trim() strips leading spaces → 37 x's.
    expect(conv?.title).toBe('x'.repeat(37))
    expect(conv?.title?.length).toBe(37)
  })

  it('userMessageSubmitted leaves title null for whitespace-only content', () => {
    const seeded = seed(mkConv('c1', { title: null }), [])
    const next = reducer(seeded, userMessageSubmitted({ content: '     ', conversationId: 'c1' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBeNull()
  })

  it('conversationTitleGenerated strips the sentinel from stored items and sets the title', () => {
    const assistant = mkMsg({
      id: 'a1',
      conversationId: 'c1',
      role: 'assistant',
      items: [
        {
          type: 'text',
          id: 't1',
          text: 'Here is the answer.\n<<<ZS_TITLE: Paris Weather>>>',
          annotations: [],
        },
      ],
    })
    // title still the heuristic derivation of the first user message
    const seeded = seed(mkConv('c1', { title: 'Whats the weather' }), [assistant])
    const next = reducer(
      seeded,
      conversationTitleGenerated({
        conversationId: 'c1',
        messageId: 'a1',
        title: 'Paris Weather',
        replaceableTitle: 'Whats the weather',
      }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('Paris Weather')
    // sentinel gone from persisted content
    const msg = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(extractTextContent(msg!.items)).toBe('Here is the answer.')
    expect(extractTextContent(msg!.items)).not.toMatch(/ZS_TITLE/)
  })

  it('conversationTitleGenerated strips an unterminated sentinel (missing >>> closer)', () => {
    // Regression for the reported leak: the model dropped the closing `>>>`, so
    // the raw marker survived into stored content and the visible UI.
    const assistant = mkMsg({
      id: 'a1',
      conversationId: 'c1',
      role: 'assistant',
      items: [
        {
          type: 'text',
          id: 't1',
          text: 'Here is the answer.\n<<<ZS_TITLE: Chimney Repointing Touch-Up Costs',
          annotations: [],
        },
      ],
    })
    const seeded = seed(mkConv('c1', { title: 'Whats the weather' }), [assistant])
    const next = reducer(
      seeded,
      conversationTitleGenerated({
        conversationId: 'c1',
        messageId: 'a1',
        title: 'Chimney Repointing Touch-Up Costs',
        replaceableTitle: 'Whats the weather',
      }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('Chimney Repointing Touch-Up Costs')
    const msg = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(extractTextContent(msg!.items)).toBe('Here is the answer.')
    expect(extractTextContent(msg!.items)).not.toMatch(/ZS_TITLE/)
  })

  it('conversationTitleGenerated strips a well-formed sentinel with trailing junk after it', () => {
    // glm-5.2 case: the model closed the sentinel correctly but hallucinated a
    // tool-results block after it, so the whole tail leaked into stored content.
    const assistant = mkMsg({
      id: 'a1',
      conversationId: 'c1',
      role: 'assistant',
      items: [
        {
          type: 'text',
          id: 't1',
          text: 'Me help.\n\n<<<ZS_TITLE: What is ZeroSignal and payment>>>\n\n<function_results>*\n</function_results>',
          annotations: [],
        },
      ],
    })
    const seeded = seed(mkConv('c1', { title: 'Whats the weather' }), [assistant])
    const next = reducer(
      seeded,
      conversationTitleGenerated({
        conversationId: 'c1',
        messageId: 'a1',
        title: 'What is ZeroSignal and payment',
        replaceableTitle: 'Whats the weather',
      }),
    )
    const msg = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(extractTextContent(msg!.items)).toBe('Me help.')
    expect(extractTextContent(msg!.items)).not.toMatch(/ZS_TITLE|function_results/)
  })

  it('conversationTitleGenerated strips a label-less bare sentinel', () => {
    const assistant = mkMsg({
      id: 'a1',
      conversationId: 'c1',
      role: 'assistant',
      items: [
        {
          type: 'text',
          id: 't1',
          text: 'Use the model picker.\n\n<<<Generate calico cat image>>>',
          annotations: [],
        },
      ],
    })
    const seeded = seed(mkConv('c1', { title: 'Whats the weather' }), [assistant])
    const next = reducer(
      seeded,
      conversationTitleGenerated({
        conversationId: 'c1',
        messageId: 'a1',
        title: 'Generate calico cat image',
        replaceableTitle: 'Whats the weather',
      }),
    )
    const msg = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(extractTextContent(msg!.items)).toBe('Use the model picker.')
    expect(extractTextContent(msg!.items)).not.toMatch(/<<<|>>>/)
  })

  it('conversationTitleGenerated does NOT overwrite a user rename, but still strips the sentinel', () => {
    const assistant = mkMsg({
      id: 'a1',
      conversationId: 'c1',
      role: 'assistant',
      items: [
        { type: 'text', id: 't1', text: 'Body.\n<<<ZS_TITLE: Model Title>>>', annotations: [] },
      ],
    })
    // user renamed to something that differs from the replaceable heuristic
    const seeded = seed(mkConv('c1', { title: 'My Custom Name' }), [assistant])
    const next = reducer(
      seeded,
      conversationTitleGenerated({
        conversationId: 'c1',
        messageId: 'a1',
        title: 'Model Title',
        replaceableTitle: 'Whats the weather',
      }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('My Custom Name')
    // even when the title is not replaced, the sentinel is scrubbed from content
    const msg = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(extractTextContent(msg!.items)).toBe('Body.')
  })

  it('conversationTitleGenerated sets the title when it was still null', () => {
    const assistant = mkMsg({
      id: 'a1',
      conversationId: 'c1',
      role: 'assistant',
      items: [
        { type: 'text', id: 't1', text: 'Body.\n<<<ZS_TITLE: Fresh Title>>>', annotations: [] },
      ],
    })
    const seeded = seed(mkConv('c1', { title: null }), [assistant])
    const next = reducer(
      seeded,
      conversationTitleGenerated({
        conversationId: 'c1',
        messageId: 'a1',
        title: 'Fresh Title',
        replaceableTitle: null,
      }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('Fresh Title')
  })

  it('userMessageSubmitted with attachments produces TextItem then ImageItems in order', () => {
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(
      seeded,
      userMessageSubmitted({
        content: 'caption',
        conversationId: 'c1',
        attachments: [
          {
            kind: 'image' as const,
            id: 'img-a',
            mime: 'image/png',
            dataUrl: 'data:image/png;base64,AAAA',
          },
          {
            kind: 'image' as const,
            id: 'img-b',
            mime: 'image/jpeg',
            dataUrl: 'data:image/jpeg;base64,BBBB',
            detail: 'high',
          },
        ],
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs).toHaveLength(1)
    const items = msgs[0].items
    expect(items.map((it) => it.type)).toEqual(['text', 'image', 'image'])
    if (items[0].type === 'text') expect(items[0].text).toBe('caption')
    if (items[1].type === 'image') {
      expect(items[1].id).toBe('img-a')
      expect(items[1].mime).toBe('image/png')
      expect(items[1].detail).toBeUndefined()
    }
    if (items[2].type === 'image') {
      expect(items[2].id).toBe('img-b')
      expect(items[2].mime).toBe('image/jpeg')
      expect(items[2].detail).toBe('high')
    }
  })

  it('userMessageSubmitted with empty content + attachments produces image-only items[]', () => {
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(
      seeded,
      userMessageSubmitted({
        content: '',
        conversationId: 'c1',
        attachments: [
          {
            kind: 'image' as const,
            id: 'img-1',
            mime: 'image/webp',
            dataUrl: 'data:image/webp;base64,WWWW',
          },
        ],
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs).toHaveLength(1)
    const items = msgs[0].items
    expect(items).toHaveLength(1)
    expect(items[0].type).toBe('image')
  })

  it('userMessageSubmitted builds DocumentItems and the title ignores document text', () => {
    const seeded = seed(mkConv('c1', { title: null }), [])
    const next = reducer(
      seeded,
      userMessageSubmitted({
        content: 'summarize',
        conversationId: 'c1',
        attachments: [
          {
            kind: 'document' as const,
            id: 'doc-1',
            name: 'report.pdf',
            mime: 'application/pdf',
            text: 'extracted body',
            bytes: 4096,
          },
        ],
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs).toHaveLength(1)
    const items = msgs[0].items
    expect(items.map((it) => it.type)).toEqual(['text', 'document'])
    if (items[1].type === 'document') {
      expect(items[1].name).toBe('report.pdf')
      expect(items[1].text).toBe('extracted body')
      expect(items[1].bytes).toBe(4096)
    }
    // Title is derived from extractTextContent (text-only) — document framing
    // must not leak into it.
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.title).toBe('summarize')
  })

  it('userMessageSubmitted appends a user message with generated id and bumps conversation.updatedAt', () => {
    const seeded = seed(mkConv('c1', { updatedAt: '2026-04-20T00:00:00.000Z' }), [], {
      error: payloadFromMessage('boom'),
    })
    const next = reducer(seeded, userMessageSubmitted({ content: 'hello', conversationId: 'c1' }))
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      role: 'user',
      conversationId: 'c1',
      terminalReason: null,
    })
    expect(extractTextContent(msgs[0].items)).toBe('hello')
    expect(msgs[0].id).toMatch(/^[0-9a-f-]{36}$/i)
    expect(next.error).toBeNull()
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.updatedAt).not.toBe('2026-04-20T00:00:00.000Z')
  })

  it('assistantMessageStarted pushes an empty assistant row and tracks streamingMessageId', () => {
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(seeded, assistantMessageStarted({ id: 'a1', conversationId: 'c1' }))
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m).toMatchObject({
      id: 'a1',
      role: 'assistant',
      items: [],
      terminalReason: null,
      conversationId: 'c1',
    })
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.streamingMessageId).toBe('a1')
  })

  it('assistantOnDevicePhaseChanged sets and clears the in-flight on-device phase', () => {
    const seeded = seed(mkConv('c1'), [])
    const loading = reducer(
      seeded,
      assistantOnDevicePhaseChanged({ conversationId: 'c1', phase: 'loading-model' }),
    )
    expect(conversationSelectors.selectById({ conversation: loading }, 'c1')?.onDevicePhase).toBe(
      'loading-model',
    )
    const indexing = reducer(
      loading,
      assistantOnDevicePhaseChanged({ conversationId: 'c1', phase: 'indexing' }),
    )
    expect(conversationSelectors.selectById({ conversation: indexing }, 'c1')?.onDevicePhase).toBe(
      'indexing',
    )
    const cleared = reducer(
      indexing,
      assistantOnDevicePhaseChanged({ conversationId: 'c1', phase: null }),
    )
    expect(
      conversationSelectors.selectById({ conversation: cleared }, 'c1')?.onDevicePhase,
    ).toBeNull()
  })

  it('assistantMessageStarted resets a stale on-device phase from a prior turn', () => {
    const seeded = seed(mkConv('c1', { onDevicePhase: 'indexing' }), [])
    const next = reducer(seeded, assistantMessageStarted({ id: 'a1', conversationId: 'c1' }))
    expect(conversationSelectors.selectById({ conversation: next }, 'c1')?.onDevicePhase).toBeNull()
  })

  it('streamTerminated clears the on-device phase', () => {
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1', onDevicePhase: 'indexing' }), [
      mkMsg({ id: 'a1', conversationId: 'c1' }),
    ])
    const next = reducer(seeded, streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    expect(conversationSelectors.selectById({ conversation: next }, 'c1')?.onDevicePhase).toBeNull()
  })

  it('assistantOnDevicePhaseChanged carries the network-side reserving phase', () => {
    const seeded = seed(mkConv('c1'), [])
    const reserving = reducer(
      seeded,
      assistantOnDevicePhaseChanged({ conversationId: 'c1', phase: 'reserving' }),
    )
    expect(conversationSelectors.selectById({ conversation: reserving }, 'c1')?.onDevicePhase).toBe(
      'reserving',
    )
  })

  it('assistantReserveConfirmed clears the phase and stamps the reserve-success time', () => {
    const seeded = seed(mkConv('c1', { onDevicePhase: 'reserving' }), [])
    const at = '2026-04-21T00:00:03.500Z'
    const next = reducer(seeded, assistantReserveConfirmed({ conversationId: 'c1', at }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    // Phase reverts to the normal "Thinking…" and the timer gets its new anchor.
    expect(conv?.onDevicePhase).toBeNull()
    expect(conv?.reserveConfirmedAt).toBe(at)
  })

  it('imageRouteProgress / imageRoutePartial seat transient image-stream state on the conversation', () => {
    const seeded = seed(mkConv('c1'), [])
    let next = reducer(seeded, imageRouteProgress({ conversationId: 'c1', value: 12, max: 20 }))
    next = reducer(
      next,
      imageRoutePartial({ conversationId: 'c1', dataUrl: 'data:image/jpeg;base64,QUJD' }),
    )
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.imageStreamProgress).toEqual({ value: 12, max: 20 })
    expect(conv?.imageStreamPreview).toEqual({ dataUrl: 'data:image/jpeg;base64,QUJD' })
  })

  it('assistantMessageStarted clears stale image-stream progress/preview from a prior turn', () => {
    const seeded = seed(
      mkConv('c1', {
        imageStreamProgress: { value: 5, max: 20 },
        imageStreamPreview: { dataUrl: 'data:image/jpeg;base64,QUJD' },
      }),
      [],
    )
    const next = reducer(seeded, assistantMessageStarted({ id: 'a1', conversationId: 'c1' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.imageStreamProgress).toBeNull()
    expect(conv?.imageStreamPreview).toBeNull()
  })

  it('assistantMessageStarted clears a stale reserve-success stamp from a prior turn', () => {
    const seeded = seed(mkConv('c1', { reserveConfirmedAt: '2026-04-21T00:00:03.500Z' }), [])
    const next = reducer(seeded, assistantMessageStarted({ id: 'a1', conversationId: 'c1' }))
    expect(
      conversationSelectors.selectById({ conversation: next }, 'c1')?.reserveConfirmedAt,
    ).toBeNull()
  })

  it('streamTerminated clears the reserve-success stamp', () => {
    const seeded = seed(
      mkConv('c1', {
        streamingMessageId: 'a1',
        reserveConfirmedAt: '2026-04-21T00:00:03.500Z',
      }),
      [mkMsg({ id: 'a1', conversationId: 'c1' })],
    )
    const next = reducer(seeded, streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    expect(
      conversationSelectors.selectById({ conversation: next }, 'c1')?.reserveConfirmedAt,
    ).toBeNull()
  })

  it('assistantMessageStarted createdAt is strictly greater than afterCreatedAt when they would tie', () => {
    // Pin wall clock to the same millisecond as the user stamp so the two
    // would collide without monotonic-stamping. Tie-breaks in IDB's compound
    // [conversationId, createdAt] index fall back to primary-key (UUID)
    // order, which inverts the turn on hydration — the bug we're guarding.
    const tiedIso = '2026-04-23T12:00:00.000Z'
    vi.useFakeTimers()
    vi.setSystemTime(new Date(tiedIso))
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(
      seeded,
      assistantMessageStarted({
        id: 'a1',
        conversationId: 'c1',
        afterCreatedAt: tiedIso,
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.createdAt).toBe('2026-04-23T12:00:00.001Z')
    expect(m!.createdAt > tiedIso).toBe(true)
  })

  it('assistantMessageStarted createdAt uses wall clock when afterCreatedAt is in the past', () => {
    const nowIso = '2026-04-23T12:00:00.500Z'
    const past = '2026-04-23T11:59:59.000Z'
    vi.useFakeTimers()
    vi.setSystemTime(new Date(nowIso))
    const seeded = seed(mkConv('c1'), [])
    const next = reducer(
      seeded,
      assistantMessageStarted({
        id: 'a1',
        conversationId: 'c1',
        afterCreatedAt: past,
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.createdAt).toBe(nowIso)
  })

  it('textDeltaAppended creates a TextItem on first delta and concatenates on subsequent deltas', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const afterFirst = reducer(
      seeded,
      textDeltaAppended({ messageId: 'a1', itemId: 't0', delta: 'Hel' }),
    )
    const next = reducer(
      afterFirst,
      textDeltaAppended({ messageId: 'a1', itemId: 't0', delta: 'lo' }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items).toHaveLength(1)
    expect(m?.items[0]).toMatchObject({ type: 'text', id: 't0', text: 'Hello' })
    expect(extractTextContent(m!.items)).toBe('Hello')
  })

  it('textDeltaAppended ignores unknown messageIds', () => {
    const existing: TextItem = {
      type: 'text',
      id: 't0',
      text: 'x',
      annotations: [],
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [existing] as ResponseItem[] })])
    const next = reducer(seeded, textDeltaAppended({ messageId: 'nope', itemId: 't0', delta: 'y' }))
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(extractTextContent(m!.items)).toBe('x')
  })

  it('reasoningDeltaAppended creates a ReasoningItem on first delta and concatenates on subsequent', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const next = reducer(
      reducer(
        seeded,
        reasoningDeltaAppended({
          messageId: 'a1',
          itemId: 'r0',
          delta: 'thinking',
        }),
      ),
      reasoningDeltaAppended({
        messageId: 'a1',
        itemId: 'r0',
        delta: ' more',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items).toHaveLength(1)
    expect(m?.items[0]).toMatchObject({
      type: 'reasoning',
      id: 'r0',
      text: 'thinking more',
    })
    // Reasoning is in state but must not surface as renderable text.
    expect(extractTextContent(m!.items)).toBe('')
  })

  it('outputItemOpened adds a new item and is idempotent on repeat ids', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const tool: ToolCallItem = {
      type: 'tool_call',
      id: 'tc0',
      name: 'web_search',
      arguments: '',
    }
    const opened = reducer(seeded, outputItemOpened({ messageId: 'a1', item: tool }))
    const again = reducer(
      opened,
      outputItemOpened({
        messageId: 'a1',
        item: { ...tool, name: 'overwritten' },
      }),
    )
    const m = messageSelectors.selectById({ conversation: again }, 'a1')
    expect(m?.items).toHaveLength(1)
    expect(m?.items[0]).toMatchObject({ id: 'tc0', name: 'web_search' })
  })

  describe('connectorCallDecided', () => {
    it('does not mark another tool’s item that shares the seat id', () => {
      const docs: ToolCallItem = {
        type: 'tool_call',
        id: 'fc_synthetic_0',
        name: 'zerosignal_docs',
        arguments: '',
      }
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [docs] })])
      const next = reducer(
        seeded,
        connectorCallDecided({
          messageId: 'a1',
          seatId: 'fc_synthetic_0',
          name: 'linear__list_issues',
          decision: 'denied',
        }),
      )
      const items = messageSelectors.selectById({ conversation: next }, 'a1')!.items
      expect(items[0]).toEqual(docs)
      expect(items[1]).toMatchObject({ name: 'linear__list_issues', connectorDecision: 'denied' })
    })

    it.each(['limit', 'budget'] as const)('records a %s decision like any other', (decision) => {
      const first: ToolCallItem = {
        type: 'tool_call',
        id: 'fc_1',
        name: 'folder__read',
        arguments: '',
      }
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [first] })])
      const next = reducer(
        seeded,
        connectorCallDecided({ messageId: 'a1', seatId: 'fc_1', name: 'folder__read', decision }),
      )
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.items).toEqual([
        { ...first, connectorDecision: decision },
      ])
    })

    it("marks the call's own item, and only that one", () => {
      const first: ToolCallItem = {
        type: 'tool_call',
        id: 'fc_synthetic_0',
        name: 'linear__list_issues',
        arguments: '',
      }
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [first] })])
      const next = reducer(
        seeded,
        connectorCallDecided({
          messageId: 'a1',
          seatId: 'fc_synthetic_0:call_2',
          name: 'linear__list_issues',
          decision: 'denied',
        }),
      )
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.items).toEqual([
        first,
        {
          type: 'tool_call',
          id: 'fc_synthetic_0:call_2',
          name: 'linear__list_issues',
          arguments: '',
          connectorDecision: 'denied',
        },
      ])
      const own = reducer(
        seeded,
        connectorCallDecided({
          messageId: 'a1',
          seatId: 'fc_synthetic_0',
          name: 'linear__list_issues',
          decision: 'expired',
        }),
      )
      expect(messageSelectors.selectById({ conversation: own }, 'a1')?.items).toEqual([
        { ...first, connectorDecision: 'expired' },
      ])
    })
  })

  it('a sync merge carries the chat’s "always allow" list', () => {
    const seeded = seed(mkConv('c1', { trustedConnectors: ['linear'] }), [])
    const merged = reducer(
      seeded,
      conversationsMerged({ conversations: [mkConv('c1', { trustedConnectors: ['notion'] })] }),
    )
    expect(
      conversationSelectors.selectById({ conversation: merged }, 'c1')?.trustedConnectors,
    ).toEqual(['notion'])
  })

  it('conversationConnectorTrusted adds once, sets dirty, and does not bump updatedAt', () => {
    const seeded = seed(mkConv('c1', { updatedAt: '2026-04-20T00:00:00.000Z', dirty: false }), [])
    const once = reducer(seeded, conversationConnectorTrusted({ id: 'c1', vendorId: 'linear' }))
    const conv = conversationSelectors.selectById({ conversation: once }, 'c1')
    expect(conv?.trustedConnectors).toEqual(['linear'])
    expect(conv?.dirty).toBe(true)
    expect(conv?.updatedAt).toBe('2026-04-20T00:00:00.000Z')
    const clean = { ...once }
    const again = reducer(
      reducer(clean, conversationConnectorTrusted({ id: 'c1', vendorId: 'linear' })),
      conversationConnectorTrusted({ id: 'c1', vendorId: 'notion' }),
    )
    expect(
      conversationSelectors.selectById({ conversation: again }, 'c1')?.trustedConnectors,
    ).toEqual(['linear', 'notion'])
  })

  // The connectors taint (messagesUseConnectors) reads connector-named items.
  describe('connectorCallSeated', () => {
    const seat = {
      messageId: 'a1',
      itemId: 'fc_synthetic_0',
      callId: 'call_2',
      name: 'notion__fetch',
    }

    it('leaves a call that already has its own item alone', () => {
      const own: ToolCallItem = {
        type: 'tool_call',
        id: 'fc_synthetic_0',
        name: 'notion__fetch',
        arguments: '',
      }
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [own] })])
      const next = reducer(seeded, connectorCallSeated(seat))
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.items).toEqual([own])
    })

    // zs-node reuses `fc_synthetic_0` across rounds, so a connector call
    // after a docs call in the same turn never got an item of its own.
    it('gives a call whose item id an earlier round took an item of its own', () => {
      const docs: ToolCallItem = {
        type: 'tool_call',
        id: 'fc_synthetic_0',
        name: 'zerosignal_docs',
        arguments: '{"query":"x"}',
        callId: 'call_1',
        output: 'docs',
      }
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [docs] })])
      const next = reducer(seeded, connectorCallSeated(seat))
      const items = messageSelectors.selectById({ conversation: next }, 'a1')!.items
      expect(items).toEqual([
        docs,
        { type: 'tool_call', id: 'fc_synthetic_0:call_2', name: 'notion__fetch', arguments: '' },
      ])
      // No output and no callId: replay drops it, so the wire is unchanged.
      const wire = JSON.stringify(messagesToWireInput([{ role: 'assistant', items }]))
      expect(wire).not.toContain('notion__fetch')
      expect(wire).toContain('zerosignal_docs')
    })

    it('seats under exactly the seat id it is given', () => {
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
      const next = reducer(seeded, connectorCallSeated({ ...seat, seatId: 'any-seat' }))
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.items).toEqual([
        { type: 'tool_call', id: 'any-seat', name: 'notion__fetch', arguments: '' },
      ])
    })

    // An earlier call of the SAME tool can hold the item id; the seat id says
    // which item is this call's own.
    it('seats a repeat call of the same tool under its seat id', () => {
      const first: ToolCallItem = {
        type: 'tool_call',
        id: 'fc_synthetic_0',
        name: 'notion__fetch',
        arguments: '',
      }
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [first] })])
      const next = reducer(
        seeded,
        connectorCallSeated({ ...seat, seatId: 'fc_synthetic_0:call_2' }),
      )
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.items).toEqual([
        first,
        { type: 'tool_call', id: 'fc_synthetic_0:call_2', name: 'notion__fetch', arguments: '' },
      ])
      const again = reducer(next, connectorCallSeated({ ...seat, seatId: 'fc_synthetic_0:call_2' }))
      expect(messageSelectors.selectById({ conversation: again }, 'a1')?.items).toHaveLength(2)
    })

    it('does not mistake another kind of item for the call', () => {
      const doc = {
        type: 'document',
        id: 'fc_synthetic_0',
        name: 'notion__fetch',
      } as unknown as ResponseItem
      const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [doc] })])
      const next = reducer(seeded, connectorCallSeated(seat))
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.items).toHaveLength(2)
    })

    it('ignores an unknown message', () => {
      const seeded = seed(mkConv('c1'), [])
      expect(reducer(seeded, connectorCallSeated(seat))).toEqual(seeded)
    })
  })

  it('toolCallArgumentsAppended concatenates onto an existing ToolCallItem', () => {
    const tool: ToolCallItem = {
      type: 'tool_call',
      id: 'tc0',
      name: 'web_search',
      arguments: '{"q":',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [tool] as ResponseItem[] })])
    const next = reducer(
      seeded,
      toolCallArgumentsAppended({
        messageId: 'a1',
        itemId: 'tc0',
        delta: '"hello"}',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    const updated = m?.items.find(
      (it): it is ToolCallItem => it.type === 'tool_call' && it.id === 'tc0',
    )
    expect(updated?.arguments).toBe('{"q":"hello"}')
  })

  it('toolCallArgumentsAppended is a no-op when no matching tool_call item exists', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const next = reducer(
      seeded,
      toolCallArgumentsAppended({
        messageId: 'a1',
        itemId: 'tc0',
        delta: '{}',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items).toEqual([])
  })

  it('zsToolCallStatusChanged flips a ZsToolCallItem in_progress → completed in place', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'in_progress',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsToolCallStatusChanged({
        messageId: 'a1',
        itemId: 'hytc_abc',
        status: 'completed',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items[0]).toMatchObject({
      id: 'hytc_abc',
      status: 'completed',
    })
  })

  it('zsToolCallStatusChanged seats the action alongside the status flip', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'in_progress',
      action: { type: 'search', query: 'algorand tps' },
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsToolCallStatusChanged({
        messageId: 'a1',
        itemId: 'hytc_abc',
        status: 'completed',
        toolAction: {
          type: 'search',
          query: 'algorand tps',
          sources: [{ url: 'https://a.example' }],
        },
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items[0]).toMatchObject({
      status: 'completed',
      action: { type: 'search', query: 'algorand tps', sources: [{ url: 'https://a.example' }] },
    })
  })

  // The completed frame is where sources (and a web_read's URL) first land,
  // so the reducer must not bail on an unchanged status — a replayed or
  // duplicated frame would otherwise silently drop them, which reads as a
  // flaky renderer rather than a reducer bug.
  it('zsToolCallStatusChanged merges the action even when the status is unchanged', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'completed',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsToolCallStatusChanged({
        messageId: 'a1',
        itemId: 'hytc_abc',
        status: 'completed',
        toolAction: { type: 'search', query: 'x', sources: [{ url: 'https://a.example' }] },
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect((m?.items[0] as ZsToolCallItem).action?.sources).toEqual([{ url: 'https://a.example' }])
  })

  // The node withholds the action on a FAILED round (the URL/query would
  // assert a fetch that never happened), so its completed frame carries none.
  // The reducer must then keep what in_progress already seated, or a failed
  // search would lose its query and fall back to "Searched the web" — the
  // fallback the node-side comment in executeZsCalls relies on.
  it('zsToolCallStatusChanged keeps the earlier action when the completed frame carries none', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'in_progress',
      action: { type: 'search', query: 'algorand tps' },
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsToolCallStatusChanged({ messageId: 'a1', itemId: 'hytc_abc', status: 'completed' }),
    )
    const got = messageSelectors.selectById({ conversation: next }, 'a1')
      ?.items[0] as ZsToolCallItem
    expect(got.status).toBe('completed')
    expect(got.action).toEqual({ type: 'search', query: 'algorand tps' })
  })

  it('zsToolCallStatusChanged still short-circuits when nothing changes', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_abc',
      callId: 'call_xyz',
      tool: 'zs_web_search',
      status: 'completed',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsToolCallStatusChanged({ messageId: 'a1', itemId: 'hytc_abc', status: 'completed' }),
    )
    expect(next).toEqual(seeded)
  })

  it('zsToolCallStatusChanged is a no-op when no matching zs_tool_call item exists', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const next = reducer(
      seeded,
      zsToolCallStatusChanged({
        messageId: 'a1',
        itemId: 'hytc_missing',
        status: 'completed',
      }),
    )
    expect(next).toEqual(seeded)
  })

  it('zsImageProgress seats value/max/node on the in-flight ZsToolCallItem', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_img',
      callId: 'call_img',
      tool: 'zs_image_generation',
      status: 'in_progress',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsImageProgress({
        messageId: 'a1',
        itemId: 'hytc_img',
        value: 12,
        max: 20,
        node: 'KSampler',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items[0]).toMatchObject({
      id: 'hytc_img',
      status: 'in_progress',
      progress: { value: 12, max: 20, node: 'KSampler' },
    })
  })

  it('zsImageProgress is a no-op once the item has completed', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_img',
      callId: 'call_img',
      tool: 'zs_image_generation',
      status: 'completed',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(
      seeded,
      zsImageProgress({ messageId: 'a1', itemId: 'hytc_img', value: 12, max: 20 }),
    )
    expect(next).toEqual(seeded)
  })

  it('zsImagePartial seats the latest preview dataUrl on the in-flight item', () => {
    const item: ZsToolCallItem = {
      type: 'zs_tool_call',
      id: 'hytc_img',
      callId: 'call_img',
      tool: 'zs_image_generation',
      status: 'in_progress',
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const once = reducer(
      seeded,
      zsImagePartial({
        messageId: 'a1',
        itemId: 'hytc_img',
        dataUrl: 'data:image/jpeg;base64,QUJD',
      }),
    )
    const next = reducer(
      once,
      zsImagePartial({
        messageId: 'a1',
        itemId: 'hytc_img',
        dataUrl: 'data:image/jpeg;base64,REVG',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items[0]).toMatchObject({
      id: 'hytc_img',
      preview: { dataUrl: 'data:image/jpeg;base64,REVG' },
    })
  })

  it('annotationAdded appends to the matching TextItem and preserves arrival order', () => {
    const initial: TextItem = {
      type: 'text',
      id: 't0',
      text: 'hello',
      annotations: [
        {
          url: 'https://existing.example/a',
          title: 'A',
          startIndex: 0,
          endIndex: 0,
        },
      ],
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [initial] as ResponseItem[] })])
    const next = reducer(
      seeded,
      annotationAdded({
        messageId: 'a1',
        itemId: 't0',
        annotation: {
          url: 'https://new.example/b',
          title: 'B',
          startIndex: 0,
          endIndex: 0,
        },
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    const t = m?.items[0] as TextItem
    expect(t.annotations).toHaveLength(2)
    expect(t.annotations[0].url).toBe('https://existing.example/a')
    expect(t.annotations[1]).toMatchObject({
      url: 'https://new.example/b',
      title: 'B',
    })
  })

  it('annotationAdded is a no-op when no TextItem with the given id exists', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const next = reducer(
      seeded,
      annotationAdded({
        messageId: 'a1',
        itemId: 't-missing',
        annotation: {
          url: 'https://x.example',
          title: 'x',
          startIndex: 0,
          endIndex: 0,
        },
      }),
    )
    expect(next).toEqual(seeded)
  })

  it('annotationAdded is a no-op when the messageId is unknown', () => {
    const initial: TextItem = {
      type: 'text',
      id: 't0',
      text: 'hi',
      annotations: [],
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [initial] as ResponseItem[] })])
    const next = reducer(
      seeded,
      annotationAdded({
        messageId: 'unknown',
        itemId: 't0',
        annotation: {
          url: 'https://x.example',
          title: 'x',
          startIndex: 0,
          endIndex: 0,
        },
      }),
    )
    expect(next).toEqual(seeded)
  })

  it('outputItemOpened seats a TextItem with annotations: []', () => {
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [] })])
    const next = reducer(
      seeded,
      outputItemOpened({
        messageId: 'a1',
        item: { type: 'text', id: 't0', text: '', annotations: [] },
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.items[0]).toMatchObject({
      type: 'text',
      id: 't0',
      annotations: [],
    })
  })

  it('outputItemClosed is a no-op on current state (reserved seat)', () => {
    const item: TextItem = {
      type: 'text',
      id: 't0',
      text: 'hi',
      annotations: [],
    }
    const seeded = seed(mkConv('c1'), [mkMsg({ id: 'a1', items: [item] as ResponseItem[] })])
    const next = reducer(seeded, outputItemClosed({ messageId: 'a1', itemId: 't0' }))
    expect(next).toEqual(seeded)
  })

  const terminals: TerminalReason[] = [
    'completed-clean',
    'user-aborted',
    'transport-broken',
    'aead-failed',
    'upstream-errored',
    'timed-out',
  ]

  for (const reason of terminals) {
    it(`streamTerminated stamps message with ${reason} and bumps conversation.updatedAt`, () => {
      const seeded = seed(
        mkConv('c1', {
          updatedAt: '2026-04-20T00:00:00.000Z',
          streamingMessageId: 'a1',
        }),
        [makeTextMessage('assistant', 'partial', { id: 'a1' })],
      )
      const next = reducer(seeded, streamTerminated({ messageId: 'a1', reason }))
      const m = messageSelectors.selectById({ conversation: next }, 'a1')
      expect(m?.terminalReason).toBe(reason)
      expect(extractTextContent(m!.items)).toBe('partial')
      const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
      expect(conv?.updatedAt).not.toBe('2026-04-20T00:00:00.000Z')
      expect(conv?.streamingMessageId).toBeNull()
      // The footer's finish time is the same instant the conversation records.
      expect(m?.finishedAt).toBe(conv?.updatedAt)
    })
  }

  it('streamTerminated pins incompleteReason on a clean-but-truncated turn', () => {
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1' }), [
      makeTextMessage('assistant', 'partial', { id: 'a1' }),
    ])
    const next = reducer(
      seeded,
      streamTerminated({
        messageId: 'a1',
        reason: 'completed-clean',
        incompleteReason: 'max_output_tokens',
      }),
    )
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    // The turn is still a clean completion — billing/meter stay intact — but it
    // carries the truncation reason for the footer's "cut off" notice.
    expect(m?.terminalReason).toBe('completed-clean')
    expect(m?.incompleteReason).toBe('max_output_tokens')
  })

  it('streamTerminated leaves incompleteReason null when none is passed (natural finish)', () => {
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1' }), [
      makeTextMessage('assistant', 'done', { id: 'a1' }),
    ])
    const next = reducer(seeded, streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.incompleteReason).toBeNull()
  })

  it('streamTerminated for unknown messageId is a no-op on messages and on streamingMessageId (no message → no conversation to clear)', () => {
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1' }), [
      makeTextMessage('assistant', 'x', { id: 'a1' }),
    ])
    const next = reducer(
      seeded,
      streamTerminated({ messageId: 'missing', reason: 'completed-clean' }),
    )
    // The reducer keys per-conversation clearing off the target message's
    // conversationId; an unknown messageId can't be resolved, so the prior
    // conversation's streamingMessageId stays intact. Under parallel
    // streams this is the correct behaviour — a stray terminal for an
    // unknown message must not clear another conversation's spinner.
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.streamingMessageId).toBe('a1')
    const m = messageSelectors.selectById({ conversation: next }, 'a1')
    expect(m?.terminalReason).toBeNull()
  })

  // Sidebar "new content since you last looked" affordance.
  // Set
  // by `streamTerminated` only when the terminated conversation is NOT
  // the user's current view; cleared by `currentConversationSet` when
  // the user switches in.
  it('streamTerminated sets completedSinceLastView when the terminated conversation is NOT current', () => {
    const seeded = seed(
      mkConv('c1', { streamingMessageId: 'a1' }),
      [makeTextMessage('assistant', 'partial', { id: 'a1' })],
      { currentConversationId: 'c2' },
    )
    const next = reducer(seeded, streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.completedSinceLastView).toBe(true)
  })

  it('streamTerminated does NOT set completedSinceLastView when the terminated conversation IS current', () => {
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1' }), [
      makeTextMessage('assistant', 'partial', { id: 'a1' }),
    ])
    const next = reducer(seeded, streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.completedSinceLastView).toBe(false)
  })

  it('currentConversationSet clears completedSinceLastView on the newly-selected conversation', () => {
    const seeded = seed(mkConv('c1', { completedSinceLastView: true }), [], {
      currentConversationId: null,
    })
    const next = reducer(seeded, currentConversationSet('c1'))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.completedSinceLastView).toBe(false)
  })

  it('assistantMessageRegenerated removes the prior assistant message and clears lastActualTokens / error', () => {
    const conv = mkConv('c1')
    const userMsg = makeTextMessage('user', 'first', {
      id: 'u1',
      conversationId: 'c1',
    })
    const assistantMsg = makeTextMessage('assistant', 'reply', {
      id: 'a1',
      conversationId: 'c1',
      terminalReason: 'completed-clean',
      microUsdcCharged: 500,
      usageTokens: 42,
    })
    const seeded = seed(conv, [userMsg, assistantMsg], {
      lastActualTokens: 42,
      error: payloadFromMessage('boom'),
    })
    const next = reducer(
      seeded,
      assistantMessageRegenerated({
        messageId: 'a1',
        conversationId: 'c1',
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs.map((m) => m.id)).toEqual(['u1'])
    expect(next.lastActualTokens).toBeNull()
    expect(next.error).toBeNull()
  })

  it('assistantNoticeApplied fills the pre-seated slot with notice text + marker (a real assistant turn)', () => {
    const conv = mkConv('c1', { streamingMessageId: 'a1' })
    const userMsg = makeTextMessage('user', 'draw a cat', { id: 'u1', conversationId: 'c1' })
    // A pre-seated empty assistant slot (model:null), as preDispatch creates.
    const seatedSlot = makeTextMessage('assistant', '', { id: 'a1', conversationId: 'c1' })
    const seeded = seed(conv, [userMsg, seatedSlot])
    const next = reducer(
      seeded,
      assistantNoticeApplied({
        messageId: 'a1',
        conversationId: 'c1',
        notice: 'image-funds',
        text: 'Image generation requires funds. Text chat stays free.',
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    // Both turns stay — the assistant slot is now a real turn carrying text (so
    // the wire alternates and a later question isn't coalesced into the prompt).
    expect(msgs.map((m) => m.id)).toEqual(['u1', 'a1'])
    const filled = msgs.find((m) => m.id === 'a1')
    expect(filled?.notice).toBe('image-funds')
    expect(filled?.items).toEqual([
      {
        type: 'text',
        id: 'a1:notice',
        text: 'Image generation requires funds. Text chat stays free.',
        annotations: [],
      },
    ])
  })

  it('assistantMessageRegenerated clears streamingMessageId only when it matches the removed message', () => {
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1' }), [
      makeTextMessage('assistant', 'partial', { id: 'a1' }),
    ])
    const next = reducer(
      seeded,
      assistantMessageRegenerated({ messageId: 'a1', conversationId: 'c1' }),
    )
    const conv1 = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv1?.streamingMessageId).toBeNull()

    // Different streamingMessageId is left alone
    const seeded2 = seed(mkConv('c1', { streamingMessageId: 'a2' }), [
      makeTextMessage('assistant', 'old', {
        id: 'a1',
        terminalReason: 'completed-clean',
      }),
    ])
    const next2 = reducer(
      seeded2,
      assistantMessageRegenerated({ messageId: 'a1', conversationId: 'c1' }),
    )
    const conv2 = conversationSelectors.selectById({ conversation: next2 }, 'c1')
    expect(conv2?.streamingMessageId).toBe('a2')
  })

  it('assistantMessageRegenerated on a non-tail turn truncates every downstream message', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('user', 'first', {
        id: 'u1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
      makeTextMessage('assistant', 'reply1', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
        terminalReason: 'completed-clean',
      }),
      makeTextMessage('user', 'second', {
        id: 'u2',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:03.000Z',
      }),
      makeTextMessage('assistant', 'reply2', {
        id: 'a2',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:04.000Z',
        terminalReason: 'completed-clean',
      }),
    ])
    const next = reducer(
      seeded,
      assistantMessageRegenerated({
        messageId: 'a1',
        conversationId: 'c1',
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs.map((m) => m.id)).toEqual(['u1'])
  })

  it('assistantMessageRegenerated refuses to evict a compacted-out message', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('user', 'pre', {
        id: 'u1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:01.000Z',
        compactedOut: true,
      }),
      makeTextMessage('assistant', 'pre', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
        terminalReason: 'completed-clean',
        compactedOut: true,
      }),
    ])
    const next = reducer(
      seeded,
      assistantMessageRegenerated({ messageId: 'a1', conversationId: 'c1' }),
    )
    expect(messageSelectors.selectTotal({ conversation: next })).toBe(2)
  })

  it('userMessageEdited replaces the items in place and truncates every downstream message', () => {
    const conv = mkConv('c1')
    const seeded = seed(
      conv,
      [
        makeTextMessage('user', 'first', {
          id: 'u1',
          conversationId: 'c1',
          createdAt: '2026-04-21T00:00:01.000Z',
        }),
        makeTextMessage('assistant', 'reply1', {
          id: 'a1',
          conversationId: 'c1',
          createdAt: '2026-04-21T00:00:02.000Z',
          terminalReason: 'completed-clean',
        }),
        makeTextMessage('user', 'second', {
          id: 'u2',
          conversationId: 'c1',
          createdAt: '2026-04-21T00:00:03.000Z',
        }),
        makeTextMessage('assistant', 'reply2', {
          id: 'a2',
          conversationId: 'c1',
          createdAt: '2026-04-21T00:00:04.000Z',
          terminalReason: 'completed-clean',
        }),
      ],
      { lastActualTokens: 42, error: payloadFromMessage('boom') },
    )
    const next = reducer(
      seeded,
      userMessageEdited({
        messageId: 'u1',
        conversationId: 'c1',
        content: 'first (edited)',
      }),
    )
    const msgs = selectMessagesForCurrentConversation({ conversation: next })
    expect(msgs.map((m) => m.id)).toEqual(['u1'])
    expect(extractTextContent(msgs[0].items)).toBe('first (edited)')
    expect(msgs[0].createdAt).toBe('2026-04-21T00:00:01.000Z')
    expect(next.lastActualTokens).toBeNull()
    expect(next.error).toBeNull()
    expect(selectCurrentConversation({ conversation: next })?.dirty).toBe(true)
  })

  it('userMessageEdited bumps conversation.updatedAt to the editedAt stamp', () => {
    const conv = mkConv('c1', { updatedAt: '2026-04-21T00:00:00.000Z' })
    const seeded = seed(conv, [
      makeTextMessage('user', 'orig', {
        id: 'u1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
    ])
    const before = Date.now()
    const next = reducer(
      seeded,
      userMessageEdited({
        messageId: 'u1',
        conversationId: 'c1',
        content: 'edited',
      }),
    )
    const updated = selectCurrentConversation({ conversation: next })!.updatedAt
    expect(new Date(updated).getTime()).toBeGreaterThanOrEqual(before)
  })

  it('userMessageEdited refuses on an assistant message', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('assistant', 'a', {
        id: 'a1',
        conversationId: 'c1',
        terminalReason: 'completed-clean',
      }),
    ])
    const next = reducer(
      seeded,
      userMessageEdited({
        messageId: 'a1',
        conversationId: 'c1',
        content: 'not allowed',
      }),
    )
    expect(extractTextContent(next.messages.entities['a1']!.items)).toBe('a')
  })

  it('userMessageEdited refuses on a compacted-out message', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('user', 'compacted', {
        id: 'u1',
        conversationId: 'c1',
        compactedOut: true,
      }),
    ])
    const next = reducer(
      seeded,
      userMessageEdited({
        messageId: 'u1',
        conversationId: 'c1',
        content: 'not allowed',
      }),
    )
    expect(extractTextContent(next.messages.entities['u1']!.items)).toBe('compacted')
  })

  it('assistantMessageRegenerated is a no-op when the message is unknown', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [makeTextMessage('user', 'hi', { id: 'u1' })])
    const next = reducer(
      seeded,
      assistantMessageRegenerated({
        messageId: 'missing',
        conversationId: 'c1',
      }),
    )
    expect(messageSelectors.selectTotal({ conversation: next })).toBe(1)
  })

  it('streamErrored stores the error and leaves per-conversation streamingMessageId untouched', () => {
    // Per parallel-in-flight-conversations: streamErrored only owns the
    // slice-root banner-error channel. Clearing the spinner is the
    // responsibility of the paired `streamTerminated` (the main stream
    // path dispatches them together inside `startAssistantTurn`); the
    // persistence-listener `streamErrored` dispatches fire either when
    // no stream is in flight or after a terminal has already cleared
    // the spinner. Clearing in `streamErrored` here would spuriously
    // tear down another conversation's spinner.
    const seeded = seed(mkConv('c1', { streamingMessageId: 'a1' }), [
      makeTextMessage('assistant', 'partial', { id: 'a1' }),
    ])
    const next = reducer(seeded, streamErrored(payloadFromMessage('network')))
    const conv = conversationSelectors.selectById({ conversation: next }, 'c1')
    expect(conv?.streamingMessageId).toBe('a1')
    expect(next.error?.copy).toBe('network')
    expect(messageSelectors.selectTotal({ conversation: next })).toBe(1)
  })

  it('chatErrorDismissed clears the error without touching messages', () => {
    const seeded = seed(mkConv('c1'), [makeTextMessage('assistant', 'partial', { id: 'a1' })], {
      error: payloadFromMessage('boom'),
    })
    const next = reducer(seeded, chatErrorDismissed())
    expect(next.error).toBeNull()
    expect(messageSelectors.selectTotal({ conversation: next })).toBe(1)
  })

  it('tokenUsageReported sums prompt + completion tokens into lastActualTokens', () => {
    const next = reducer(
      emptyState(),
      tokenUsageReported({ promptTokens: 120, completionTokens: 30 }),
    )
    expect(next.lastActualTokens).toBe(150)
  })

  it('tokenUsageReported pins usageTokens onto the assistant message when messageId is provided', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('user', 'hi', {
        id: 'u1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
      makeTextMessage('assistant', 'reply', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
        terminalReason: 'completed-clean',
      }),
    ])
    const next = reducer(
      seeded,
      tokenUsageReported({
        promptTokens: 200,
        completionTokens: 50,
        messageId: 'a1',
        contextWindow: 200_000,
      }),
    )
    expect(next.lastActualTokens).toBe(250)
    expect(next.messages.entities['a1']?.usageTokens).toBe(250)
    // No SDK context figure supplied ⇒ contextTokens falls back to the raw sum.
    expect(next.messages.entities['a1']?.contextTokens).toBe(250)
    // The answering binding's window is pinned for the per-turn meter denominator.
    expect(next.messages.entities['a1']?.contextWindow).toBe(200_000)
  })

  // A turn that runs client tools pays for each round on its own ticket; the
  // footer is the sum of the rounds' receipts, each counted once.
  describe('receipts, one per paid round', () => {
    const receipt = (ticketId: string, microUsdcCharged: number, cached = 0, billed = 0) =>
      messageReceiptApplied({
        messageId: 'a1',
        ticketId,
        microUsdcCharged,
        cachedInputCount: cached,
        billedTokens: billed,
      })
    function seeded() {
      return seed(mkConv('c1'), [
        makeTextMessage('assistant', 'reply', {
          id: 'a1',
          conversationId: 'c1',
          createdAt: '2026-04-21T00:00:02.000Z',
          terminalReason: 'completed-clean',
        }),
      ])
    }

    it('sums every round, starting from none', () => {
      const start = seeded()
      expect(start.messages.entities['a1']?.microUsdcCharged).toBeNull()
      const next = [
        receipt('t1', 1_200, 100, 5_000),
        receipt('t2', 2_300, 0, 9_000),
        receipt('t3', 800, 50, 3_000),
      ].reduce(reducer, start)
      const m = next.messages.entities['a1']!
      expect(m.microUsdcCharged).toBe(4_300)
      expect(m.cachedInputCount).toBe(150)
      expect(m.billedTokens).toBe(17_000)
    })

    it('counts a repeated ticket once', () => {
      const next = [
        receipt('t1', 1_200, 10, 500),
        receipt('t1', 1_200, 10, 500),
        receipt('t2', 1),
      ].reduce(reducer, seeded())
      const m = next.messages.entities['a1']!
      expect(m.microUsdcCharged).toBe(1_201)
      expect(m.cachedInputCount).toBe(10)
      expect(m.billedTokens).toBe(500)
    })

    // The meter and the next turn's projection read contextTokens (and fall
    // back to usageTokens): the billed sum must reach neither.
    it('leaves the context figures alone', () => {
      const withUsage = reducer(
        seeded(),
        tokenUsageReported({
          promptTokens: 900,
          completionTokens: 100,
          contextPromptTokens: 700,
          contextCompletionTokens: 100,
          messageId: 'a1',
        }),
      )
      const next = [receipt('t1', 10, 0, 50_000), receipt('t2', 10, 0, 60_000)].reduce(
        reducer,
        withUsage,
      )
      const m = next.messages.entities['a1']!
      expect(m.billedTokens).toBe(110_000)
      expect(m.usageTokens).toBe(1_000)
      expect(m.contextTokens).toBe(800)
      expect(next.lastActualTokens).toBe(800)
    })

    it('a receipt for a message no longer in the slice is dropped', () => {
      const next = reducer(seeded(), {
        ...receipt('t1', 5),
        payload: { ...receipt('t1', 5).payload, messageId: 'gone' },
      })
      expect(next.messages.entities['a1']?.microUsdcCharged).toBeNull()
    })
  })

  it('tokenUsageReported pins contextWindow null when the binding declared no window', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('assistant', 'reply', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
        terminalReason: 'completed-clean',
        contextWindow: 128_000,
      }),
    ])
    const next = reducer(
      seeded,
      tokenUsageReported({
        promptTokens: 200,
        completionTokens: 50,
        messageId: 'a1',
      }),
    )
    // Omitted contextWindow ⇒ pinned null (not left stale), mirroring how a
    // probe that never declared a window leaves the denominator unknown.
    expect(next.messages.entities['a1']?.contextWindow).toBeNull()
  })

  it('tokenUsageReported sources contextTokens from the SDK figure, not the tool-loop billing aggregate', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('assistant', 'reply', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
        terminalReason: 'completed-clean',
      }),
    ])
    // A built-in tool-loop turn: the receipt billed the cross-iteration
    // AGGREGATE (15_782 in / 483 out — every internal call re-sent its
    // prefix), but the final upstream call (the SDK response.completed.usage,
    // the real conversation size) was only 6_524 in / 483 out.
    const next = reducer(
      seeded,
      tokenUsageReported({
        promptTokens: 15_782,
        completionTokens: 483,
        contextPromptTokens: 6_524,
        contextCompletionTokens: 483,
        messageId: 'a1',
      }),
    )
    // Billing total drives the cost line / hover ("tokens paid for").
    expect(next.messages.entities['a1']?.usageTokens).toBe(16_265)
    // Context occupancy is the real final-call size, NOT the billing aggregate
    // — so the meter / compaction gate don't over-project on tool-loop turns.
    expect(next.messages.entities['a1']?.contextTokens).toBe(7_007)
    expect(next.lastActualTokens).toBe(7_007)
  })

  it('tokenUsageReported pins the persisted-size estimate (not the inflated SDK figure) on a server-side-tool turn', () => {
    const conv = mkConv('c1')
    const userMsg = makeTextMessage('user', 'what is the weather', {
      id: 'u1',
      conversationId: 'c1',
      createdAt: '2026-04-21T00:00:01.000Z',
    })
    // A web-search turn: the assistant items carry a zs_tool_call marker + a
    // cited answer, but the fetched pages the node injected into the final
    // upstream call never reach items[] — so the SDK context figure below
    // (~25k, incl. that transient content) overstates the real persisted size.
    const toolItems: ResponseItem[] = [
      { type: 'zs_tool_call', id: 'z1', callId: 'c', tool: 'zs_web_read', status: 'completed' },
      {
        type: 'text',
        id: 'a1-text',
        text: 'It is sunny.',
        annotations: [{ url: 'https://x', title: 'X', startIndex: 0, endIndex: 3 }],
      },
    ]
    const asstMsg = makeTextMessage('assistant', 'It is sunny.', {
      id: 'a1',
      conversationId: 'c1',
      createdAt: '2026-04-21T00:00:02.000Z',
      terminalReason: 'completed-clean',
      items: toolItems,
    })
    const seeded = seed(conv, [userMsg, asstMsg])
    const next = reducer(
      seeded,
      tokenUsageReported({
        promptTokens: 27_609,
        completionTokens: 1_311,
        contextPromptTokens: 23_925,
        contextCompletionTokens: 1_129,
        messageId: 'a1',
      }),
    )
    const expectedPersisted = persistedContextTokens([userMsg, asstMsg])
    // Billing is untouched — the operator still bills the cross-iteration aggregate.
    expect(next.messages.entities['a1']?.usageTokens).toBe(28_920)
    // Context occupancy is the persisted conversation size, NOT the tool-inflated
    // SDK figure (25_054) — so the meter / projection / compaction gate reflect
    // what actually carries forward next turn.
    expect(next.messages.entities['a1']?.contextTokens).toBe(expectedPersisted)
    expect(next.messages.entities['a1']?.contextTokens).toBeLessThan(100)
    expect(next.lastActualTokens).toBe(expectedPersisted)
  })

  it('tokenUsageReported is a no-op for the per-message field when messageId is missing', () => {
    const conv = mkConv('c1')
    const seeded = seed(conv, [
      makeTextMessage('assistant', 'reply', {
        id: 'a1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:02.000Z',
      }),
    ])
    const next = reducer(seeded, tokenUsageReported({ promptTokens: 200, completionTokens: 50 }))
    expect(next.lastActualTokens).toBe(250)
    expect(next.messages.entities['a1']?.usageTokens).toBeNull()
  })

  it('hydrationStarted → hydrationSucceeded populates entities and flips status', () => {
    const afterStart = reducer(emptyState(), hydrationStarted())
    expect(afterStart.hydrationStatus).toBe('loading')

    const conv = mkConv('c1')
    const msgs: ChatMessage[] = [
      makeTextMessage('user', 'hi', {
        id: 'm1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:00.000Z',
      }),
    ]
    const after = reducer(
      afterStart,
      hydrationSucceeded({
        conversations: [conv],
        messages: msgs,
        currentConversationId: 'c1',
      }),
    )
    expect(after.hydrationStatus).toBe('ready')
    expect(after.currentConversationId).toBe('c1')
    expect(messageSelectors.selectTotal({ conversation: after })).toBe(1)
    expect(selectCurrentConversation({ conversation: after })?.id).toBe('c1')
    expect(selectMessagesForCurrentConversation({ conversation: after })).toHaveLength(1)
  })

  it('hydrationFailed records error and sets status to error', () => {
    const after = reducer(reducer(emptyState(), hydrationStarted()), hydrationFailed('boom'))
    expect(after.hydrationStatus).toBe('error')
    expect(after.error?.copy).toBe('boom')
    expect(after.error?.kind).toBe('developer')
  })

  it('sessionCleared wipes every in-memory cleartext field back to initial state', () => {
    const conv = mkConv('c1', { streamingMessageId: 'm2' })
    const msgs: ChatMessage[] = [
      makeTextMessage('user', 'hi', {
        id: 'm1',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:00.000Z',
      }),
      makeTextMessage('assistant', 'sup', {
        id: 'm2',
        conversationId: 'c1',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
    ]
    const populated = seed(conv, msgs, {
      hydrationStatus: 'ready',
      error: payloadFromMessage('boom', 'developer'),
      lastActualTokens: 42,
    })

    const after = reducer(populated, sessionCleared())

    expect(conversationSelectors.selectTotal({ conversation: after })).toBe(0)
    expect(messageSelectors.selectTotal({ conversation: after })).toBe(0)
    expect(after.currentConversationId).toBeNull()
    expect(after.error).toBeNull()
    expect(after.lastActualTokens).toBeNull()
    expect(after.hydrationStatus).toBe('idle')
  })

  it('sessionCleared on already-empty state is a stable no-op shape match', () => {
    const initial = emptyState()
    const after = reducer(initial, sessionCleared())
    expect(after).toEqual(initial)
  })

  it('sessionCleared carries meta.fromBroadcast=false by default and true when opted-in', () => {
    expect(sessionCleared().meta).toEqual({ fromBroadcast: false })
    expect(sessionCleared({ fromBroadcast: true }).meta).toEqual({
      fromBroadcast: true,
    })
    expect(sessionCleared({ fromBroadcast: false }).meta).toEqual({
      fromBroadcast: false,
    })
  })

  it('selectLastAssistantModelForCurrentConversation returns the most-recent assistant turn model', () => {
    const conv = mkConv('c1')
    const state = seed(conv, [
      makeTextMessage('user', 'q1', {
        id: 'u1',
        createdAt: '2026-05-05T00:00:01.000Z',
      }),
      makeTextMessage('assistant', 'a1', {
        id: 'a1',
        createdAt: '2026-05-05T00:00:02.000Z',
        model: { operatorId: 1n, modelId: 'gemma' },
      }),
      makeTextMessage('user', 'q2', {
        id: 'u2',
        createdAt: '2026-05-05T00:00:03.000Z',
      }),
      makeTextMessage('assistant', 'a2', {
        id: 'a2',
        createdAt: '2026-05-05T00:00:04.000Z',
        model: { operatorId: 2n, modelId: 'qwen' },
      }),
    ])
    expect(selectLastAssistantModelForCurrentConversation({ conversation: state })).toEqual({
      operatorId: 2n,
      modelId: 'qwen',
    })
  })

  it('selectLastAssistantModelForCurrentConversation returns null on a fresh conversation with no assistant turns', () => {
    const conv = mkConv('c1')
    const state = seed(conv, [makeTextMessage('user', 'just asked', { id: 'u1' })])
    expect(selectLastAssistantModelForCurrentConversation({ conversation: state })).toBeNull()
  })

  it('selectLastAssistantModelForCurrentConversation skips legacy assistant turns whose model is null', () => {
    const conv = mkConv('c1')
    const state = seed(conv, [
      makeTextMessage('assistant', 'legacy', {
        id: 'a-legacy',
        createdAt: '2026-04-30T00:00:01.000Z',
        // model defaults to null in the test helper — pre-amendment shape
      }),
      makeTextMessage('assistant', 'new', {
        id: 'a-new',
        createdAt: '2026-05-05T00:00:01.000Z',
        model: { operatorId: 7n, modelId: 'glm-4.6' },
      }),
    ])
    expect(selectLastAssistantModelForCurrentConversation({ conversation: state })).toEqual({
      operatorId: 7n,
      modelId: 'glm-4.6',
    })
  })

  it('selectLastAssistantModelForCurrentConversation walks past a more-recent legacy turn to find the most-recent attributed one', () => {
    // Edge case: a legacy assistant turn (model: null) sits *after*
    // an attributed turn. The selector returns the older attributed
    // pair — falling back to "any attributed turn we know about" is
    // a more useful default for the picker than dropping to the
    // warm-session preference, since the conversation clearly has
    // model context attached. Only relevant for long-lived
    // conversations that span the per-turn attribution ship.
    const conv = mkConv('c1')
    const state = seed(conv, [
      makeTextMessage('assistant', 'old-attributed', {
        id: 'a1',
        createdAt: '2026-05-05T00:00:01.000Z',
        model: { operatorId: 7n, modelId: 'glm-4.6' },
      }),
      makeTextMessage('assistant', 'recent-legacy', {
        id: 'a2',
        createdAt: '2026-05-05T00:00:02.000Z',
      }),
    ])
    expect(selectLastAssistantModelForCurrentConversation({ conversation: state })).toEqual({
      operatorId: 7n,
      modelId: 'glm-4.6',
    })
  })

  it('selectMessagesForCurrentConversation returns messages sorted by createdAt', () => {
    const conv = mkConv('c1')
    const state = seed(conv, [
      makeTextMessage('assistant', 'second', {
        id: 'b',
        createdAt: '2026-04-21T00:00:02.000Z',
      }),
      makeTextMessage('assistant', 'first', {
        id: 'a',
        createdAt: '2026-04-21T00:00:01.000Z',
      }),
    ])
    const msgs = selectMessagesForCurrentConversation({ conversation: state })
    expect(msgs.map((m) => extractTextContent(m.items))).toEqual(['first', 'second'])
  })

  describe('auto-compaction', () => {
    it('compactionStarted toggles the per-conversation indicator on; Completed toggles it off', () => {
      const seeded = seed(mkConv('c1'), [])
      let state = reducer(seeded, compactionStarted({ conversationId: 'c1' }))
      expect(state.conversations.entities['c1']?.compactionInProgress).toBe(true)
      state = reducer(state, compactionCompleted({ conversationId: 'c1' }))
      expect(state.conversations.entities['c1']?.compactionInProgress).toBe(false)
    })

    it('compactionFailed toggles per-conversation indicator off and surfaces an error', () => {
      const seeded = seed(mkConv('c1'), [])
      const state = reducer(
        reducer(seeded, compactionStarted({ conversationId: 'c1' })),
        compactionFailed({
          conversationId: 'c1',
          error: payloadFromMessage('boom'),
        }),
      )
      expect(state.conversations.entities['c1']?.compactionInProgress).toBe(false)
      expect(state.error).toBeTruthy()
    })

    it('a compaction in conv A does not flip conv B mid-compaction', () => {
      const seeded = seed(mkConv('c1'), [])
      const withB = reducer(
        seeded,
        conversationCreated({
          id: 'c2',
          createdAt: '2026-04-22T00:00:00.000Z',
          developerContext: '',
        }),
      )
      const state = reducer(withB, compactionStarted({ conversationId: 'c1' }))
      expect(state.conversations.entities['c1']?.compactionInProgress).toBe(true)
      expect(state.conversations.entities['c2']?.compactionInProgress).toBe(false)
    })

    it('conversationCompacted inserts the developer-role anchor and flips compactedOut on superseded ids', () => {
      const conv = mkConv('c1')
      const m1 = mkMsg({ id: 'm1', role: 'user', conversationId: 'c1' })
      const m2 = mkMsg({ id: 'm2', role: 'assistant', conversationId: 'c1' })
      const seeded = seed(conv, [m1, m2])
      const next = reducer(
        seeded,
        conversationCompacted({
          conversationId: 'c1',
          summary: 'rollup text',
          supersededMessageIds: ['m1', 'm2'],
          anchorCreatedAt: '2026-04-21T00:00:00.500Z',
        }),
      )
      const all = selectMessagesForCurrentConversation({ conversation: next })
      const anchor = all.find((m) => m.compactionAnchor)
      expect(anchor).toBeDefined()
      expect(anchor?.role).toBe('developer')
      const text = anchor?.items[0]
      if (text && text.type === 'text') {
        expect(text.text).toBe('rollup text')
      } else {
        throw new Error('expected anchor text item')
      }
      expect(messageSelectors.selectById({ conversation: next }, 'm1')?.compactedOut).toBe(true)
      expect(messageSelectors.selectById({ conversation: next }, 'm2')?.compactedOut).toBe(true)
      // lastActualTokens carries the post-compaction projection
      // (passed in by the thunk; null when omitted from the
      // payload, i.e. this test's shape).
      expect(next.lastActualTokens).toBeNull()
    })

    it('conversationCompacted pins survivingUsageTokens onto survivingAssistantId and lastActualTokens', () => {
      // The thunk computes a char-walk projection of the post-
      // compaction wire shape and names the turn it belongs to. The
      // reducer pins it on that turn so the per-turn ring drops
      // immediately, and on `lastActualTokens` so the gate's
      // projection uses it as the new floor. Verifies both the
      // manual-path apply shape and that the compacted-out turn is
      // not touched.
      const conv = mkConv('c1')
      const a1 = mkMsg({
        id: 'a1',
        conversationId: 'c1',
        role: 'assistant',
        usageTokens: 500,
        createdAt: '2026-04-21T00:00:01.000Z',
      })
      const a2 = mkMsg({
        id: 'a2',
        conversationId: 'c1',
        role: 'assistant',
        usageTokens: 600,
        createdAt: '2026-04-21T00:00:02.000Z',
      })
      const seeded = seed(conv, [a1, a2])
      const next = reducer(
        seeded,
        conversationCompacted({
          conversationId: 'c1',
          summary: 'rollup',
          supersededMessageIds: ['a1'],
          anchorCreatedAt: '2026-04-21T00:00:00.500Z',
          survivingUsageTokens: 75,
          survivingAssistantId: 'a2',
        }),
      )
      // The named surviving assistant turn (a2) gets the projection
      // pinned.
      expect(messageSelectors.selectById({ conversation: next }, 'a2')?.usageTokens).toBe(75)
      // The projection is a context figure (a char-walk over the post-
      // compaction wire shape), so contextTokens is pinned to it too —
      // otherwise the ring's `contextTokens ?? usageTokens` read would surface
      // the stale pre-compaction contextTokens.
      expect(messageSelectors.selectById({ conversation: next }, 'a2')?.contextTokens).toBe(75)
      // Compacted-out a1 keeps its historical pin untouched.
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.usageTokens).toBe(500)
      // Slice-global floor is also the projection.
      expect(next.lastActualTokens).toBe(75)
    })

    it('conversationCompacted with no survivingAssistantId re-pins no turn (auto path)', () => {
      // The auto path rolls every existing message into the anchor, so
      // no assistant survives and the thunk passes a null id. The
      // reducer must not go looking for a turn of its own: the
      // persistence listener writes only the id it was handed, so a
      // turn pinned here without one would revert on reload.
      const conv = mkConv('c1')
      const a1 = mkMsg({
        id: 'a1',
        conversationId: 'c1',
        role: 'assistant',
        usageTokens: 500,
        contextTokens: 480,
        createdAt: '2026-04-21T00:00:01.000Z',
      })
      const next = reducer(
        seed(conv, [a1]),
        conversationCompacted({
          conversationId: 'c1',
          summary: 'rollup',
          supersededMessageIds: [],
          survivingUsageTokens: 75,
        }),
      )
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.usageTokens).toBe(500)
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.contextTokens).toBe(480)
      expect(messageSelectors.selectById({ conversation: next }, 'a1')?.dirty).toBe(false)
      expect(next.lastActualTokens).toBe(75)
    })

    it('conversationCompacted ignores a survivingAssistantId the cut rolled up or that names no assistant', () => {
      const conv = mkConv('c1')
      const a1 = mkMsg({
        id: 'a1',
        conversationId: 'c1',
        role: 'assistant',
        usageTokens: 500,
        createdAt: '2026-04-21T00:00:01.000Z',
      })
      const u1 = mkMsg({
        id: 'u1',
        conversationId: 'c1',
        role: 'user',
        createdAt: '2026-04-21T00:00:02.000Z',
      })
      const other = mkMsg({
        id: 'x1',
        conversationId: 'c2',
        role: 'assistant',
        usageTokens: 900,
        createdAt: '2026-04-21T00:00:03.000Z',
      })
      const seeded = seed(conv, [a1, u1, other])
      // Rolled up by this same compaction.
      const rolled = reducer(
        seeded,
        conversationCompacted({
          conversationId: 'c1',
          summary: 'r',
          supersededMessageIds: ['a1'],
          survivingUsageTokens: 75,
          survivingAssistantId: 'a1',
        }),
      )
      expect(messageSelectors.selectById({ conversation: rolled }, 'a1')?.usageTokens).toBe(500)
      // A user turn, another conversation's turn, and an unknown id.
      for (const id of ['u1', 'x1', 'gone']) {
        const next = reducer(
          seeded,
          conversationCompacted({
            conversationId: 'c1',
            summary: 'r',
            supersededMessageIds: [],
            survivingUsageTokens: 75,
            survivingAssistantId: id,
          }),
        )
        expect(messageSelectors.selectById({ conversation: next }, 'u1')?.usageTokens).toBeNull()
        expect(messageSelectors.selectById({ conversation: next }, 'x1')?.usageTokens).toBe(900)
      }
    })

    it('conversationCompacted is a no-op for unknown superseded ids and never throws', () => {
      const conv = mkConv('c1')
      const seeded = seed(conv, [mkMsg({ id: 'm1', conversationId: 'c1', role: 'user' })])
      const next = reducer(
        seeded,
        conversationCompacted({
          conversationId: 'c1',
          summary: 'r',
          supersededMessageIds: ['unknown'],
        }),
      )
      // Anchor still inserted; m1 untouched; the unknown id is dropped silently.
      const anchor = selectMessagesForCurrentConversation({
        conversation: next,
      }).find((m) => m.compactionAnchor)
      expect(anchor).toBeDefined()
      expect(messageSelectors.selectById({ conversation: next }, 'm1')?.compactedOut).toBe(false)
    })

    it('conversationHistoryRewritten replaces the conversation tail wholesale (cross-tab apply)', () => {
      const conv = mkConv('c1')
      const seeded = seed(conv, [
        mkMsg({ id: 'old1', conversationId: 'c1', role: 'user' }),
        mkMsg({ id: 'old2', conversationId: 'c1', role: 'assistant' }),
      ])
      const replacement: ChatMessage[] = [
        mkMsg({ id: 'new1', conversationId: 'c1', role: 'user' }),
        mkMsg({
          id: 'new2',
          conversationId: 'c1',
          role: 'developer',
          compactionAnchor: true,
        }),
      ]
      const next = reducer(
        seeded,
        conversationHistoryRewritten({
          conversationId: 'c1',
          messages: replacement,
        }),
      )
      const after = selectMessagesForCurrentConversation({
        conversation: next,
      })
      expect(after.map((m) => m.id)).toEqual(['new1', 'new2'])
    })

    it('sessionCleared wipes conversation entities (including any mid-compaction flag)', () => {
      const seeded = seed(mkConv('c1'), [])
      const mid = reducer(seeded, compactionStarted({ conversationId: 'c1' }))
      expect(mid.conversations.entities['c1']?.compactionInProgress).toBe(true)
      const state = reducer(mid, sessionCleared())
      expect(state.conversations.ids).toHaveLength(0)
    })
  })

  // Regression coverage for the bug uncovered by parallel-streams human
  // test 3 (2026-05-15). Prior implementation used
  // `messagesAdapter.setAll(state.messages, payload.messages)` which
  // wiped every message across every conversation — silently destroying
  // any in-flight assistant message when the user switched conversations
  // mid-stream. The reducer now scopes the replacement to the named
  // conversation, preserves the in-flight assistant for that conversation
  // across the round-trip, AND preserves messages belonging to OTHER
  // conversations that have their own streams in flight.
  describe('messagesReplacedForConversation under parallel streams', () => {
    function mkUser(id: string, conversationId: string, createdAt: string, text = id): ChatMessage {
      return makeTextMessage('user', text, { id, conversationId, createdAt })
    }
    function mkAssistant(
      id: string,
      conversationId: string,
      createdAt: string,
      text = id,
    ): ChatMessage {
      return makeTextMessage('assistant', text, { id, conversationId, createdAt })
    }

    it("replacement is scoped: payload's conversation is the only one upserted", () => {
      // The reducer's name was load-bearing once: the payload shape names
      // a single conversation, and the replacement must read as exactly
      // that. (Pre-fix `setAll` reading violated this on every dispatch.)
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A'),
          mkConv('B', { streamingMessageId: 'b-a1' }),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkAssistant('b-a1', 'B', '2026-05-15T00:00:02.500Z', 'partial-B '),
        ]),
        currentConversationId: 'B',
      })
      const next = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'A',
          messages: [
            mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z'),
            mkAssistant('a-a1', 'A', '2026-05-15T00:00:01.500Z'),
          ],
        }),
      )
      const ids = [...(next.messages.ids as string[])].sort()
      // A's payload is inserted; B's in-flight assistant survives because
      // B has a stream (covered more precisely by the next test).
      expect(ids).toEqual(['a-a1', 'a-u1', 'b-a1'])
    })

    it("preserves the target conversation's in-flight assistant across the round-trip", () => {
      // Conv A is mid-stream: user message persisted, assistant message
      // present in-memory only with partial content. Switching back to A
      // would route-load only the persisted user message; the in-flight
      // assistant must survive.
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A', { streamingMessageId: 'a-a1' }),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z'),
          mkAssistant('a-a1', 'A', '2026-05-15T00:00:01.500Z', 'partial '),
        ]),
        currentConversationId: 'A',
      })
      const next = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'A',
          // Persisted set as it would come from IDB — only the user
          // message, because the assistant is not yet terminated.
          messages: [mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z')],
        }),
      )
      const inFlight = messageSelectors.selectById({ conversation: next }, 'a-a1')
      expect(inFlight).toBeDefined()
      // The in-memory partial content is authoritative — the reducer
      // must not overwrite the in-flight message with the (empty) IDB
      // version, even if the payload accidentally contains one.
      expect(extractTextContent(inFlight!.items)).toBe('partial ')
    })

    it("preserves OTHER conversations' in-flight messages while switching", () => {
      // Conv A is mid-stream. User switches to B. A's in-flight assistant
      // must stay in memory so its SSE deltas can keep landing on it.
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A', { streamingMessageId: 'a-a1' }),
          mkConv('B'),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z'),
          mkAssistant('a-a1', 'A', '2026-05-15T00:00:01.500Z', 'partial-A '),
        ]),
        currentConversationId: 'A',
      })
      const next = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'B',
          messages: [mkUser('b-u1', 'B', '2026-05-15T00:00:02.000Z')],
        }),
      )
      // A's in-flight assistant is still in memory with its partial.
      const aAssist = messageSelectors.selectById({ conversation: next }, 'a-a1')
      expect(aAssist).toBeDefined()
      expect(extractTextContent(aAssist!.items)).toBe('partial-A ')
      // A's persisted user message is also kept (it belongs to a
      // streaming conversation).
      const aUser = messageSelectors.selectById({ conversation: next }, 'a-u1')
      expect(aUser).toBeDefined()
      // B's loaded message is present.
      const bUser = messageSelectors.selectById({ conversation: next }, 'b-u1')
      expect(bUser).toBeDefined()
    })

    it('preserves messages of the conversation that is mid-compaction (compaction-mid-switch race)', () => {
      // Regression: the user triggered a manual compaction in A, then switched to B
      // mid-summariser. The memory-bound prune used to wipe A's messages
      // (A has no `streamingMessageId` — the summariser streams into a
      // local var, not a slice message). `conversationCompacted` then
      // fired with pre-computed `supersededMessageIds` and silently no-
      // op'd because the entities were gone. With per-conversation
      // `compactionInProgress` the reducer preserves only the conversation
      // that actually owns the compaction.
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A', { compactionInProgress: true }),
          mkConv('B'),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z'),
          mkAssistant('a-a1', 'A', '2026-05-15T00:00:02.000Z'),
        ]),
        currentConversationId: 'A',
      })
      const next = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'B',
          messages: [mkUser('b-u1', 'B', '2026-05-15T00:00:03.000Z')],
        }),
      )
      expect(messageSelectors.selectById({ conversation: next }, 'a-u1')).toBeDefined()
      expect(messageSelectors.selectById({ conversation: next }, 'a-a1')).toBeDefined()
      expect(messageSelectors.selectById({ conversation: next }, 'b-u1')).toBeDefined()
    })

    it('does NOT preserve a non-streaming, non-compacting conversation when a different conversation is mid-compaction', () => {
      // Under the old wide preservation,
      // C's messages would have survived just because A was compacting.
      // Per-conversation `compactionInProgress` makes the relaxation
      // targeted — only the owning conversation gets the preservation.
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A', { compactionInProgress: true }),
          mkConv('B'),
          mkConv('C'),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z'),
          mkUser('c-u1', 'C', '2026-05-15T00:00:02.000Z'),
        ]),
        currentConversationId: 'A',
      })
      const next = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'B',
          messages: [mkUser('b-u1', 'B', '2026-05-15T00:00:03.000Z')],
        }),
      )
      // A survives (owns the compaction); C is pruned (no own claim).
      expect(messageSelectors.selectById({ conversation: next }, 'a-u1')).toBeDefined()
      expect(messageSelectors.selectById({ conversation: next }, 'c-u1')).toBeUndefined()
    })

    it('drops messages from non-current, non-streaming conversations (memory bound)', () => {
      // Conv B has no in-flight stream — its messages should be evicted
      // when the user switches to A. Same memory-bounding guarantee the
      // old `setAll` provided, just selective rather than global.
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A'),
          mkConv('B'),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkUser('b-u1', 'B', '2026-05-15T00:00:02.000Z'),
        ]),
        currentConversationId: 'B',
      })
      const next = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'A',
          messages: [mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z')],
        }),
      )
      expect([...(next.messages.ids as string[])].sort()).toEqual(['a-u1'])
    })

    it('streamTerminated after a mid-stream switch finds the in-flight assistant and persists its terminal reason', () => {
      // End-to-end: submit in A → switch to B → switch
      // back to A → A's terminal frame arrives. With the old reducer the
      // assistant message would be gone and `streamTerminated` would no-op;
      // with the fix the assistant survives and gets its terminalReason
      // pinned (the persistence-listener mirrors this to IDB).
      const seeded = emptyState({
        conversations: conversationsAdapter.upsertMany(conversationsAdapter.getInitialState(), [
          mkConv('A', { streamingMessageId: 'a-a1' }),
          mkConv('B'),
        ]),
        messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [
          mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z'),
          mkAssistant('a-a1', 'A', '2026-05-15T00:00:01.500Z', 'partial '),
        ]),
        currentConversationId: 'A',
      })
      // Switch to B then back to A — two route-loader replacements.
      const afterSwitchAway = reducer(
        seeded,
        messagesReplacedForConversation({
          conversationId: 'B',
          messages: [mkUser('b-u1', 'B', '2026-05-15T00:00:02.000Z')],
        }),
      )
      const afterSwitchBack = reducer(
        afterSwitchAway,
        messagesReplacedForConversation({
          conversationId: 'A',
          messages: [mkUser('a-u1', 'A', '2026-05-15T00:00:01.000Z')],
        }),
      )
      // Now the terminal frame arrives for A's stream.
      const final = reducer(
        afterSwitchBack,
        streamTerminated({ messageId: 'a-a1', reason: 'completed-clean' }),
      )
      const assistant = messageSelectors.selectById({ conversation: final }, 'a-a1')
      expect(assistant).toBeDefined()
      expect(assistant?.terminalReason).toBe('completed-clean')
      const convA = conversationSelectors.selectById({ conversation: final }, 'A')
      expect(convA?.streamingMessageId).toBeNull()
    })
  })
})

describe('open settlement window tracking', () => {
  const open = (ticketId: string) => settlementWindowOpened({ ticketId })

  const confirm = (ticketId: string, conversationId = 'c1') =>
    ticketSettleConfirmed({
      conversationId,
      messageId: `${conversationId}-msg`,
      ticketId,
      txid: 'S',
    })

  it('settlementWindowOpened adds the ticket id to the open-window set', () => {
    const next = reducer(emptyState(), open('t1'))
    expect(selectOpenSettlementWindowCount({ conversation: next })).toBe(1)
    expect(selectAnySettlementWindowOpen({ conversation: next })).toBe(true)
  })

  it('ticketSettleConfirmed removes the ticket id (count returns to 0)', () => {
    const opened = reducer(emptyState(), open('t1'))
    const settled = reducer(opened, confirm('t1'))
    expect(selectOpenSettlementWindowCount({ conversation: settled })).toBe(0)
    expect(selectAnySettlementWindowOpen({ conversation: settled })).toBe(false)
  })

  it('settlementWindowAbandoned removes the ticket id (timeout backstop)', () => {
    const opened = reducer(emptyState(), open('t1'))
    const abandoned = reducer(opened, settlementWindowAbandoned({ ticketId: 't1' }))
    expect(selectAnySettlementWindowOpen({ conversation: abandoned })).toBe(false)
  })

  it('tracks parallel windows across conversations; clears only when all close', () => {
    let state = reducer(emptyState(), open('t1'))
    state = reducer(state, open('t2'))
    expect(selectOpenSettlementWindowCount({ conversation: state })).toBe(2)

    // First window confirms — suppression still holds (the other is over-debited).
    state = reducer(state, confirm('t1', 'cA'))
    expect(selectAnySettlementWindowOpen({ conversation: state })).toBe(true)
    expect(selectOpenSettlementWindowCount({ conversation: state })).toBe(1)

    // Last window closes — suppression lifts.
    state = reducer(state, confirm('t2', 'cB'))
    expect(selectAnySettlementWindowOpen({ conversation: state })).toBe(false)
  })

  it('repeated settlementWindowOpened for the same id is idempotent (id-keyed set)', () => {
    let state = reducer(emptyState(), open('t1'))
    state = reducer(state, open('t1'))
    expect(selectOpenSettlementWindowCount({ conversation: state })).toBe(1)
  })

  it('confirming an unknown id is a no-op (e.g. after a prior timeout-abandon)', () => {
    const opened = reducer(emptyState(), open('t1'))
    const abandoned = reducer(opened, settlementWindowAbandoned({ ticketId: 't1' }))
    const lateConfirm = reducer(abandoned, confirm('t1'))
    expect(selectOpenSettlementWindowCount({ conversation: lateConfirm })).toBe(0)
  })

  it('sessionCleared resets the open-window set', () => {
    const opened = reducer(emptyState(), open('t1'))
    const cleared = reducer(opened, sessionCleared())
    expect(selectAnySettlementWindowOpen({ conversation: cleared })).toBe(false)
  })
})

// Per-step stamps (StepTiming): "Thought for 3s" and the run totals.
describe('step timing', () => {
  const T = (s: number) => new Date(Date.UTC(2026, 9, 8, 10, 0, 0) + s * 1000).toISOString()
  const base = () => seed(mkConv('c1', { streamingMessageId: 'm1' }), [mkMsg({})])
  const items = (state: ConversationState) => state.messages.entities.m1!.items
  const reasoning = (state: ConversationState, id = 'r1') =>
    items(state).find((it) => it.id === id) as ReasoningItem

  it('a thought starts when it opens and ends when it closes', () => {
    let st = reducer(
      base(),
      outputItemOpened({
        messageId: 'm1',
        item: { type: 'reasoning', id: 'r1', text: '' },
        at: T(0),
      }),
    )
    st = reducer(
      st,
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(1) }),
    )
    expect(reasoning(st)).toMatchObject({ startedAt: T(0) })
    expect(reasoning(st).endedAt).toBeUndefined()
    st = reducer(st, outputItemClosed({ messageId: 'm1', itemId: 'r1', at: T(3) }))
    expect(reasoning(st)).toMatchObject({ startedAt: T(0), endedAt: T(3) })
  })

  it('a thought with no open event starts at its first delta', () => {
    const st = reducer(
      base(),
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(2) }),
    )
    expect(reasoning(st).startedAt).toBe(T(2))
  })

  it('the model moving on ends a thought whose close never came', () => {
    let st = reducer(
      base(),
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(0) }),
    )
    st = reducer(
      st,
      outputItemOpened({
        messageId: 'm1',
        item: {
          type: 'zs_tool_call',
          id: 'h1',
          callId: 'c',
          tool: 'zs_web_search',
          status: 'in_progress',
        },
        at: T(4),
      }),
    )
    expect(reasoning(st).endedAt).toBe(T(4))
    // …and the tool round it opened starts there.
    expect(items(st).find((it) => it.id === 'h1')).toMatchObject({ startedAt: T(4) })

    let st2 = reducer(
      base(),
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(0) }),
    )
    st2 = reducer(st2, textDeltaAppended({ messageId: 'm1', itemId: 't1', delta: 'hi', at: T(6) }))
    expect(reasoning(st2).endedAt).toBe(T(6))
  })

  // With ids reused across rounds the answer can continue an existing text
  // item, and a tool round can repeat an id: neither may leave a thought open
  // until the turn ends (its duration would swallow the answer).
  it('ends an open thought on a delta to an existing text item, and on a repeated id', () => {
    const thinking = () => {
      let st = seed(mkConv('c1', { streamingMessageId: 'm1' }), [
        mkMsg({ items: [{ type: 'text', id: 't1', text: 'a', annotations: [] }] }),
      ])
      st = reducer(
        st,
        reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(0) }),
      )
      return st
    }
    const viaText = reducer(
      thinking(),
      textDeltaAppended({ messageId: 'm1', itemId: 't1', delta: 'b', at: T(3) }),
    )
    expect(reasoning(viaText).endedAt).toBe(T(3))
    const viaRepeat = reducer(
      thinking(),
      outputItemOpened({
        messageId: 'm1',
        item: { type: 'text', id: 't1', text: '', annotations: [] },
        at: T(4),
      }),
    )
    expect(reasoning(viaRepeat).endedAt).toBe(T(4))
    expect(items(viaRepeat)).toHaveLength(2)
  })

  it('a later thought opening does not end an earlier open one', () => {
    let st = reducer(
      base(),
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(0) }),
    )
    st = reducer(
      st,
      outputItemOpened({
        messageId: 'm1',
        item: { type: 'reasoning', id: 'r2', text: '' },
        at: T(2),
      }),
    )
    expect(reasoning(st).endedAt).toBeUndefined()
  })

  // A node that reuses rs_ ids across rounds appends round 2's thinking to
  // round 1's item; the stamps must still measure thinking, not the tool round.
  it('a closed thought that reopens keeps end − start to the time spent thinking', () => {
    let st = reducer(
      base(),
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'a', at: T(0) }),
    )
    st = reducer(st, outputItemClosed({ messageId: 'm1', itemId: 'r1', at: T(2) }))
    // Ten seconds of tool round, then the same id thinks again for 3s.
    st = reducer(
      st,
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'b', at: T(12) }),
    )
    expect(reasoning(st).endedAt).toBeUndefined()
    st = reducer(st, outputItemClosed({ messageId: 'm1', itemId: 'r1', at: T(15) }))
    const r = reasoning(st)
    expect(r.text).toBe('ab')
    expect(Date.parse(r.endedAt!) - Date.parse(r.startedAt!)).toBe(5000)
  })

  it('a zs_* round ends on its completed frame, once', () => {
    let st = reducer(
      base(),
      outputItemOpened({
        messageId: 'm1',
        item: {
          type: 'zs_tool_call',
          id: 'h1',
          callId: 'c',
          tool: 'zs_web_read',
          status: 'in_progress',
        },
        at: T(0),
      }),
    )
    st = reducer(
      st,
      zsToolCallStatusChanged({ messageId: 'm1', itemId: 'h1', status: 'completed', at: T(2) }),
    )
    st = reducer(
      st,
      zsToolCallStatusChanged({
        messageId: 'm1',
        itemId: 'h1',
        status: 'completed',
        toolAction: { type: 'open_page', url: 'https://a.example' },
        at: T(9),
      }),
    )
    expect(items(st)[0]).toMatchObject({ startedAt: T(0), endedAt: T(2) })
  })

  it('a client tool is stamped on its own item by seat id and name', () => {
    const call: ToolCallItem = { type: 'tool_call', id: 'fc_0', name: 'query_table', arguments: '' }
    const seeded = seed(mkConv('c1'), [mkMsg({ items: [call] })])
    const timed = reducer(
      seeded,
      toolCallTimed({
        messageId: 'm1',
        seatId: 'fc_0',
        name: 'query_table',
        startedAt: T(1),
        endedAt: T(2),
      }),
    )
    expect(items(timed)[0]).toMatchObject({ startedAt: T(1), endedAt: T(2) })
    // Another call's item (same id, different tool) is never stamped.
    const other = reducer(
      seeded,
      toolCallTimed({
        messageId: 'm1',
        seatId: 'fc_0',
        name: 'zerosignal_docs',
        startedAt: T(1),
        endedAt: T(2),
      }),
    )
    expect(items(other)[0]).toEqual(call)
  })

  it('the turn ending ends every step left running, and leaves finished ones alone', () => {
    let st = reducer(
      base(),
      reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x', at: T(0) }),
    )
    st = reducer(st, outputItemClosed({ messageId: 'm1', itemId: 'r1', at: T(1) }))
    st = reducer(
      st,
      outputItemOpened({
        messageId: 'm1',
        item: {
          type: 'zs_tool_call',
          id: 'h1',
          callId: 'c',
          tool: 'zs_web_search',
          status: 'in_progress',
        },
        at: T(2),
      }),
    )
    const ended = reducer(st, streamTerminated({ messageId: 'm1', reason: 'user-aborted' }))
    const finishedAt = ended.messages.entities.m1!.finishedAt!
    expect(reasoning(ended).endedAt).toBe(T(1))
    expect(items(ended).find((it) => it.id === 'h1')).toMatchObject({ endedAt: finishedAt })
  })

  it('without stamps nothing is added, so unstamped dispatches keep items as they were', () => {
    let st = reducer(
      base(),
      outputItemOpened({ messageId: 'm1', item: { type: 'reasoning', id: 'r1', text: '' } }),
    )
    st = reducer(st, reasoningDeltaAppended({ messageId: 'm1', itemId: 'r1', delta: 'x' }))
    st = reducer(st, outputItemClosed({ messageId: 'm1', itemId: 'r1' }))
    expect(items(st)).toEqual([{ type: 'reasoning', id: 'r1', text: 'x' }])
    const ended = reducer(st, streamTerminated({ messageId: 'm1', reason: 'completed-clean' }))
    expect(items(ended)).toEqual([{ type: 'reasoning', id: 'r1', text: 'x' }])
  })
})
