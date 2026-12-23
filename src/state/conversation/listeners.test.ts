import { configureStore, createListenerMiddleware, type Middleware } from '@reduxjs/toolkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setRail } from '../../rail/rail.ts'
import conversationReducer, {
  assistantMessageRegenerated,
  assistantTurnRetried,
  conversationCompacted,
  conversationCreated,
  conversationConnectorsSet,
  conversationConnectorTrusted,
  conversationRenamed,
  manualCompactionRequested,
  messageSelectors,
  messagesReplacedForConversation,
  selectAnySettlementWindowOpen,
  selectMessagesForCurrentConversation,
  sessionCleared,
  streamAbortRequested,
  settlementWindowOpened,
  streamErrored,
  ticketSettleConfirmed,
  userMessageEdited,
  userMessageSubmitted,
  imageEditFromLightboxRequested,
  type ChatMessage,
} from './slice.ts'
import { extractTextContent, IMAGE_HISTORY_NOTE } from './response-item.ts'
import {
  __setDispatchSweepDelayForTests,
  EPHEMERAL_GAP_DELAY_MS,
  EPHEMERAL_GAP_RETRIES,
  mapErrorToReason,
  registerConversationListeners,
} from './listeners.ts'
import {
  ContextWindowExceededError,
  type RunStreamMetrics,
  type RunStreamOptions,
} from '../../stream/pipeline.ts'
import {
  BACKGROUND_INTERRUPTION_CODE,
  ZsServerError,
  SERVER_ERROR_CATALOG,
  fromZsError,
} from '../../stream/error-catalog.ts'
import { __resetPageBackgroundForTests } from '../../lib/page-background.ts'
import { WHOLE_TABLE_TOOL_MIN_ROWS } from '../../rag/config.ts'
import { type Kind, StreamIdleTimeoutError, ZsError } from '@txnlab/zerosignal'
import { PROTO_VERSION } from '@txnlab/zs-proto/wire'
import {
  getActiveOperatorBinding,
  setActiveOperatorBinding,
  setEditRerunResolver,
  type ActiveOperatorBinding,
} from '../../operators/active-binding.ts'
import {
  __resetAutoModeMirrorForTests,
  setAutoModeMirror,
} from '../../operators/auto-mode-binding.ts'
import { setCatalogSnapshot } from '../../operators/dispatch-candidates.ts'
import {
  REQUIRE_TEE_SETTING_LABEL,
  ROUTING_SETTINGS_LABEL,
  setRequireTee,
} from '../../operators/routing-prefs.ts'
import { setDocsToolEnabled } from '../../stream/docs-tool-toggle.ts'
import {
  __resetTargetBackoffForTests,
  recordTargetOutcome,
  targetBackoffRemainingMs,
} from '../../operators/target-backoff.ts'
import type { CatalogRow, Reachability } from '../../operators/catalog.ts'
import type { ModelInfo } from '../../stream/operator-details.ts'
import { __resetTeeAttestationForTests } from '../../operators/tee-attestation.ts'
import { fakeTeeStatus } from '../../test/fake-discovery.ts'
import { serializableCheck } from '../serializable.ts'

// The SDK's idle watchdog ending a turn: stream_interrupted, with the timeout
// as its cause.
const sdkIdleTimeout = () =>
  fromZsError(
    new ZsError({
      kind: 'interrupted',
      code: 'stream_interrupted',
      message: 'stream interrupted',
      cause: new StreamIdleTimeoutError(30_000, 'mid-stream'),
    }),
  )

// The link breaking under an SDK turn, with no timeout behind it.
const sdkLinkBreak = () =>
  fromZsError(
    new ZsError({
      kind: 'interrupted',
      code: 'stream_interrupted',
      message: 'the stream broke before its end',
    }),
  )

// A node mid-restart has no ephemeral key yet; the SDK says so as
// no_ephemeral_capacity once its own re-probe also comes back keyless.
const ephemeralGap = () =>
  fromZsError(
    new ZsError({ kind: 'no_route', code: 'no_ephemeral_capacity', message: 'restarting' }),
  )

// Stub the buffered image clients so image-turn routing can be asserted
// without the envelope/reserve plumbing. listeners.ts imports
// `runImageGeneration` / `runImageEdit` as module defaults (not injectable
// through registerConversationListeners), so the seam is the module mock.
const imageSpies = vi.hoisted(() => ({
  runImageGeneration: vi.fn(),
  runImageEdit: vi.fn(),
}))
vi.mock('../../stream/image-client.ts', () => ({
  runImageGeneration: imageSpies.runImageGeneration,
}))
vi.mock('../../stream/image-edit-client.ts', () => ({
  runImageEdit: imageSpies.runImageEdit,
}))
// Tier-3 docs injection retrieves over the bundled corpus. The default loader
// fetches corpus.json, which doesn't resolve under jsdom — so stub retrieveDocs
// and keep renderInjectedDocsContext real, exercising the injection wiring and
// the rendered block for real without a network/corpus dependency.
const docsSpies = vi.hoisted(() => ({ retrieveDocs: vi.fn() }))
vi.mock('../../docs-corpus/docs-retrieval.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../docs-corpus/docs-retrieval.ts')>()
  return { ...actual, retrieveDocs: docsSpies.retrieveDocs }
})
function buildTestHarness() {
  const listenerMiddleware = createListenerMiddleware()
  const actionLog: string[] = []
  const recorder: Middleware = () => (next) => (action) => {
    if (action && typeof action === 'object' && 'type' in (action as Record<string, unknown>)) {
      actionLog.push((action as { type: string }).type)
    }
    return next(action)
  }
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) =>
      getDefault({ serializableCheck }).prepend(listenerMiddleware.middleware).concat(recorder),
  })
  type RootState = ReturnType<typeof store.getState>
  type AppDispatch = typeof store.dispatch
  const startListening = listenerMiddleware.startListening.withTypes<RootState, AppDispatch>()
  return { store, startListening, actionLog }
}

function stubRun(
  onInit: (opts: RunStreamOptions) => void,
): (opts: RunStreamOptions) => { metricsRef: { current: RunStreamMetrics } } {
  return (opts) => {
    onInit(opts)
    return {
      metricsRef: {
        current: {
          requestStart: 0,
          firstCharAt: null,
          decryptMsP50: null,
          decryptMsP95: null,
          drainMs: null,
          tokensReceived: 0,
          lastFrameAt: null,
        },
      },
    }
  }
}

function dispatchUser(store: ReturnType<typeof buildTestHarness>['store'], content: string) {
  const conv = store.dispatch(conversationCreated())
  const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
  store.dispatch(userMessageSubmitted({ content, conversationId }))
  return conversationId
}

function assistant(store: ReturnType<typeof buildTestHarness>['store']) {
  const msgs = selectMessagesForCurrentConversation(store.getState())
  return msgs.find((m) => m.role === 'assistant') ?? null
}

// Per-conversation streaming id readers — the slice-root field is gone
// since parallel in-flight conversations, so tests that
// asserted against it now read off the current conversation's entity.
function currentStreamingId(store: ReturnType<typeof buildTestHarness>['store']): string | null {
  const state = store.getState().conversation
  const id = state.currentConversationId
  if (!id) return null
  return state.conversations.entities[id]?.streamingMessageId ?? null
}

function abortCurrent(store: ReturnType<typeof buildTestHarness>['store']): void {
  const id = currentStreamingId(store)
  if (id !== null) {
    store.dispatch(streamAbortRequested({ assistantMessageId: id }))
  }
}

describe('conversation listener', () => {
  it('drives started → item opened → text deltas → item closed → completed and strips the assistant placeholder from the outgoing messages', async () => {
    const { store, startListening, actionLog } = buildTestHarness()

    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'ping')

      await vi.waitFor(() => expect(captured).toBeDefined())
      // Index 0 is the composed `system`-role wire-head carrying the
      // ambient-fact date inside a `<current_date>` section; the user turn follows.
      expect(captured.messages[0]).toMatchObject({ role: 'system' })
      // First turn of a new conversation: the composed system head leads with
      // the always-on `<zerosignal_platform>` product-context section, then the
      // `<current_date>` block, and carries the title-generation instruction as
      // a sibling section. No `<active_model>` here — this test sets no binding.
      expect(captured.messages[0].content).toMatch(
        /^<conversation_context>\n<zerosignal_platform>\n[\s\S]*?\n<\/zerosignal_platform>\n<current_date>\d{4}-\d{2}-\d{2}<\/current_date>\n<\/conversation_context>/,
      )
      expect(captured.messages[0].content).not.toMatch(/active_model/)
      expect(captured.messages[0].content).toMatch(/<title_instruction>[\s\S]*<<<ZS_TITLE:/)
      expect(captured.messages.slice(1)).toEqual([{ role: 'user', content: 'ping' }])

      captured.onItemOpened({
        item: { type: 'text', id: 'msg-1', text: '', annotations: [] },
      })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'hel' })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'lo' })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const msgs = selectMessagesForCurrentConversation(store.getState())
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
      const a = msgs[1]
      expect(extractTextContent(a.items)).toBe('hello')
      expect(store.getState().conversation.error).toBeNull()

      const relevant = actionLog.filter((t) =>
        [
          'conversation/userMessageSubmitted',
          'conversation/assistantMessageStarted',
          'conversation/outputItemOpened',
          'conversation/textDeltaAppended',
          'conversation/outputItemClosed',
          'conversation/streamTerminated',
        ].includes(t),
      )
      expect(relevant).toEqual([
        'conversation/userMessageSubmitted',
        'conversation/assistantMessageStarted',
        'conversation/outputItemOpened',
        'conversation/textDeltaAppended',
        'conversation/textDeltaAppended',
        'conversation/outputItemClosed',
        'conversation/streamTerminated',
      ])
      expect(a.terminalReason).toBe('completed-clean')
    } finally {
      unsubscribe()
    }
  })

  it('pins incompleteReason="reasoning-only" when the stream reports an empty clean completion', async () => {
    // Failure (A): a reasoning-only turn closes clean with no answer. The
    // pipeline fires onEmptyCompletion; the listener funnels it into the same
    // incompleteReason channel as the cut-off notice, tagged 'reasoning-only'.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'what about MU')
      await vi.waitFor(() => expect(captured).toBeDefined())

      // Only reasoning arrives, then a clean-but-empty completion.
      captured.onItemOpened({ item: { type: 'reasoning', id: 'rs-1', text: '' } })
      captured.onReasoningDelta({ itemId: 'rs-1', delta: 'thinking, no answer…' })
      captured.onEmptyCompletion?.()
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const msgs = selectMessagesForCurrentConversation(store.getState())
      const a = msgs[1]
      expect(a.terminalReason).toBe('completed-clean')
      expect(a.incompleteReason).toBe('reasoning-only')
    } finally {
      unsubscribe()
    }
  })

  it.each(['docs-unanswered', 'table-unanswered'])(
    'pins the tool’s own incompleteReason (%s) when a tool loop ends with no answer',
    async (reason) => {
      const { store, startListening } = buildTestHarness()
      let captured!: RunStreamOptions
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captured = o
        }),
      )
      try {
        dispatchUser(store, 'total for august')
        await vi.waitFor(() => expect(captured).toBeDefined())
        captured.onToolUnanswered?.(reason)
        captured.onDone()
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
        const a = selectMessagesForCurrentConversation(store.getState())[1]
        expect(a.incompleteReason).toBe(reason)
      } finally {
        unsubscribe()
      }
    },
  )

  it('records a saved client-tool output (and its final arguments) on the call’s item', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, 'total for august')
      await vi.waitFor(() => expect(captured).toBeDefined())
      captured.onItemOpened({
        item: { type: 'tool_call', id: 'fc-1', name: 'query_table', arguments: '' },
      })
      captured.onClientToolOutput?.({
        itemId: 'fc-1',
        callId: 'call_1',
        name: 'query_table',
        arguments: '{"table":"s.csv"}',
        output: 'table "s.csv" — 3 of 3 rows matched',
      })
      captured.onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = selectMessagesForCurrentConversation(store.getState())[1]
      expect(a.items).toContainEqual({
        type: 'tool_call',
        id: 'fc-1',
        name: 'query_table',
        arguments: '{"table":"s.csv"}',
        callId: 'call_1',
        output: 'table "s.csv" — 3 of 3 rows matched',
      })
    } finally {
      unsubscribe()
    }
  })

  it('a later round reusing an item id gets its own saved item instead of overwriting', async () => {
    // zs-node mints `fc_synthetic_0` in every round when the upstream chunk
    // id is empty, so round 2's call is never seated under its own id.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, 'total for august')
      await vi.waitFor(() => expect(captured).toBeDefined())
      const call = {
        type: 'tool_call' as const,
        id: 'fc_synthetic_0',
        name: 'query_table',
        arguments: '',
      }
      captured.onItemOpened({ item: call })
      captured.onClientToolOutput?.({
        itemId: 'fc_synthetic_0',
        callId: 'call_a',
        name: 'query_table',
        arguments: '{"q":1}',
        output: 'first',
      })
      captured.onItemOpened({ item: call })
      captured.onClientToolOutput?.({
        itemId: 'fc_synthetic_0',
        callId: 'call_b',
        name: 'query_table',
        arguments: '{"q":2}',
        output: 'second',
      })
      captured.onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = selectMessagesForCurrentConversation(store.getState())[1]
      const saved = a.items.filter((it) => it.type === 'tool_call')
      expect(saved).toEqual([
        { ...call, arguments: '{"q":1}', callId: 'call_a', output: 'first' },
        {
          type: 'tool_call',
          id: 'fc_synthetic_0:call_b',
          name: 'query_table',
          arguments: '{"q":2}',
          callId: 'call_b',
          output: 'second',
        },
      ])
    } finally {
      unsubscribe()
    }
  })

  it('pins incompleteReason="docs-unanswered" when the docs loop ends with no answer', async () => {
    // The docs loop ran a retrieval but no round produced a real answer (the
    // model kept re-calling zerosignal_docs / returned only reasoning through the
    // recovery round). The pipeline fires onToolUnanswered with the docs tool's
    // reason; the listener funnels it into the incompleteReason channel.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'how does funding work')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onItemOpened({ item: { type: 'reasoning', id: 'rs-1', text: '' } })
      captured.onReasoningDelta({ itemId: 'rs-1', delta: 'let me search again…' })
      captured.onToolUnanswered?.('docs-unanswered')
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = selectMessagesForCurrentConversation(store.getState())[1]
      expect(a.terminalReason).toBe('completed-clean')
      expect(a.incompleteReason).toBe('docs-unanswered')
    } finally {
      unsubscribe()
    }
  })

  it('docs-unanswered replaces a reasoning-only signal from the blank last round', async () => {
    // A tool-loop turn ends unanswered when its last round comes back blank,
    // which also fires onEmptyCompletion; the tool's copy is the one that says why.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'how does funding work')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onEmptyCompletion?.()
      captured.onToolUnanswered?.('docs-unanswered')
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = selectMessagesForCurrentConversation(store.getState())[1]
      expect(a.incompleteReason).toBe('docs-unanswered')
    } finally {
      unsubscribe()
    }
  })

  it('a real truncation reason wins over a later docs-unanswered signal (??= guard)', async () => {
    // If the last round both truncates and produces no answer, max_output_tokens
    // is the more specific truth and must not be clobbered by 'docs-unanswered'.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'long docs one')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onIncomplete?.({ reason: 'max_output_tokens' })
      captured.onToolUnanswered?.('docs-unanswered')
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = selectMessagesForCurrentConversation(store.getState())[1]
      expect(a.incompleteReason).toBe('max_output_tokens')
    } finally {
      unsubscribe()
    }
  })

  it('a real truncation reason wins over a later empty-completion signal (??= guard)', async () => {
    // If both fire in one round, the upstream max_output_tokens reason is the
    // more specific truth and must not be clobbered by the synthetic
    // 'reasoning-only'.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'long one')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onIncomplete?.({ reason: 'max_output_tokens' })
      captured.onEmptyCompletion?.()
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = selectMessagesForCurrentConversation(store.getState())[1]
      expect(a.incompleteReason).toBe('max_output_tokens')
    } finally {
      unsubscribe()
    }
  })

  it('renders <active_model> from the resolved binding, ordered after platform and before current_date', async () => {
    // The compose path reads the same `binding` the dispatch resolved — the
    // Auto-mode-routed override when auto is on — so the section describes the
    // model actually answering this turn. Here we pin a binding carrying a full
    // modelInfo and assert its declared shape lands in the composed head.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    setActiveOperatorBinding({
      operatorId: 1n,
      nodeId: 0n,
      modelId: 'qwen3-vl-30b',
      baseUrl: 'http://op',
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      outputModalities: ['text'],
      inputModalities: ['text', 'image'],
      modelInfo: {
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        contextWindow: 262_144,
        maxOutputTokens: 32_768,
        inputUsdPer1m: 0.3,
        outputUsdPer1m: 0.9,
        reasoning: { supported: true },
        toolUse: true,
        // Classification tags must NOT reach the wire section.
        tags: ['nsfw', 'uncensored'],
      },
    })
    try {
      dispatchUser(store, 'ping')
      await vi.waitFor(() => expect(captured).toBeDefined())
      const body =
        typeof captured.messages[0].content === 'string' ? captured.messages[0].content : ''
      // Ordering: platform → active_model → current_date.
      expect(body).toMatch(
        /<zerosignal_platform>[\s\S]*<\/zerosignal_platform>\n<active_model>\n[\s\S]*<\/active_model>\n<current_date>/,
      )
      expect(body).toContain('the active model as `qwen3-vl-30b`')
      expect(body).toContain('- Context window: 262,144 tokens')
      expect(body).toContain('- Capabilities: vision, reasoning, tools')
      expect(body).toContain('$0.30 per 1M input tokens, $0.90 per 1M output tokens')
      // Content-classification tags never ride the wire.
      expect(body).not.toMatch(/nsfw/i)
      expect(body).not.toMatch(/uncensored/i)
    } finally {
      setActiveOperatorBinding(null)
      unsubscribe()
    }
  })

  it('extracts a first-turn ZS_TITLE sentinel, upgrades the title, and strips it from persisted content', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'what is the weather in paris')
      await vi.waitFor(() => expect(captured).toBeDefined())
      // Heuristic title stamped instantly at submit time.
      expect(store.getState().conversation.conversations.entities[conversationId]?.title).toBe(
        'what is the weather in paris',
      )

      captured.onItemOpened({
        item: { type: 'text', id: 'msg-1', text: '', annotations: [] },
      })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'It is sunny in Paris today.' })
      captured.onTextDelta({ itemId: 'msg-1', delta: '\n<<<ZS_TITLE: Paris Weather Today>>>' })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      // Title upgraded to the model title; sentinel scrubbed from the message.
      expect(store.getState().conversation.conversations.entities[conversationId]?.title).toBe(
        'Paris Weather Today',
      )
      const a = assistant(store)!
      expect(extractTextContent(a.items)).toBe('It is sunny in Paris today.')
      expect(extractTextContent(a.items)).not.toMatch(/ZS_TITLE/)
    } finally {
      unsubscribe()
    }
  })

  it('leaves the heuristic title intact when the first turn emits no sentinel', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'tell me a joke')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onItemOpened({
        item: { type: 'text', id: 'msg-1', text: '', annotations: [] },
      })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'Why did the chicken cross the road?' })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      expect(store.getState().conversation.conversations.entities[conversationId]?.title).toBe(
        'tell me a joke',
      )
      expect(extractTextContent(assistant(store)!.items)).toBe(
        'Why did the chicken cross the road?',
      )
    } finally {
      unsubscribe()
    }
  })

  it('does not overwrite a user rename that lands mid-stream, but still strips the sentinel', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'draft an email')
      await vi.waitFor(() => expect(captured).toBeDefined())

      // User renames the conversation while the answer is still streaming.
      store.dispatch(conversationRenamed({ id: conversationId, title: 'Important Email' }))

      captured.onItemOpened({
        item: { type: 'text', id: 'msg-1', text: '', annotations: [] },
      })
      captured.onTextDelta({
        itemId: 'msg-1',
        delta: 'Here is a draft.\n<<<ZS_TITLE: Email Draft>>>',
      })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()

      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      // Rename wins; the model title is discarded — but the sentinel is gone.
      expect(store.getState().conversation.conversations.entities[conversationId]?.title).toBe(
        'Important Email',
      )
      expect(extractTextContent(assistant(store)!.items)).toBe('Here is a draft.')
    } finally {
      unsubscribe()
    }
  })

  it('appends the title instruction on the first turn only, not on the second', async () => {
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'first prompt')
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      const firstHead =
        typeof captures[0].messages[0].content === 'string' ? captures[0].messages[0].content : ''
      expect(firstHead).toMatch(/<title_instruction>/)

      // Complete the first turn (with a model title) so the conversation is titled.
      captures[0].onItemOpened({ item: { type: 'text', id: 'msg-1', text: '', annotations: [] } })
      captures[0].onTextDelta({
        itemId: 'msg-1',
        delta: 'Reply one.\n<<<ZS_TITLE: Chosen Title>>>',
      })
      captures[0].onItemClosed({ itemId: 'msg-1' })
      captures[0].onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      // Second turn on the same conversation — no instruction.
      store.dispatch(userMessageSubmitted({ content: 'second prompt', conversationId }))
      await vi.waitFor(() => expect(captures).toHaveLength(2))
      const secondHead =
        typeof captures[1].messages[0].content === 'string' ? captures[1].messages[0].content : ''
      expect(secondHead).not.toMatch(/title_instruction/)
    } finally {
      unsubscribe()
    }
  })

  it('records a shape-only request:title-generation journal breadcrumb on the first turn', async () => {
    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, 'summarize the treaty of versailles')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onItemOpened({ item: { type: 'text', id: 'msg-1', text: '', annotations: [] } })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'Body.\n<<<ZS_TITLE: Versailles Treaty>>>' })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      const events = journalStore.snapshot().filter((e) => e.type === 'request:title-generation')
      expect(events).toHaveLength(1)
      expect(events[0].payload).toMatchObject({
        outcome: 'generated',
        sawMarker: true,
        titleLength: 'Versailles Treaty'.length,
      })
      // Shape-only: the breadcrumb must never carry the title text itself.
      expect(JSON.stringify(events[0].payload)).not.toContain('Versailles Treaty')
    } finally {
      unsubscribe()
    }
  })

  it('breadcrumb marks outcome=missing with sawMarker=false when the model omits the sentinel', async () => {
    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, 'tell me a joke')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onItemOpened({ item: { type: 'text', id: 'msg-1', text: '', annotations: [] } })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'A joke with no title line.' })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      const events = journalStore.snapshot().filter((e) => e.type === 'request:title-generation')
      expect(events).toHaveLength(1)
      expect(events[0].payload).toMatchObject({
        outcome: 'missing',
        sawMarker: false,
        titleLength: null,
      })
    } finally {
      unsubscribe()
    }
  })

  it('routes reasoning deltas alongside text deltas under the correct item ids', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'think')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onItemOpened({
        item: { type: 'reasoning', id: 'rs-1', text: '' },
      })
      captured.onReasoningDelta({ itemId: 'rs-1', delta: 'because ' })
      captured.onReasoningDelta({ itemId: 'rs-1', delta: 'reasons' })
      captured.onItemClosed({ itemId: 'rs-1' })
      captured.onItemOpened({
        item: { type: 'text', id: 'msg-1', text: '', annotations: [] },
      })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'done' })
      captured.onItemClosed({ itemId: 'msg-1' })
      captured.onDone()

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      const items = a!.items
      const reasoning = items.find((it) => it.type === 'reasoning')
      const text = items.find((it) => it.type === 'text')
      expect(reasoning).toMatchObject({ id: 'rs-1', text: 'because reasons' })
      expect(text).toMatchObject({ id: 'msg-1', text: 'done' })
    } finally {
      unsubscribe()
    }
  })

  it('assistant createdAt is strictly greater than user createdAt even when both stamp in the same millisecond', async () => {
    // Pin the wall clock to a single instant so the two prepare calls both
    // see the same ms — reproduces the IDB compound-index tie-break that
    // inverts the turn on hydration.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-23T12:00:00.000Z'))

    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'ping')
      await vi.waitFor(() => expect(captured).toBeDefined())

      const msgs = selectMessagesForCurrentConversation(store.getState())
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
      expect(msgs[1].createdAt > msgs[0].createdAt).toBe(true)
    } finally {
      unsubscribe()
      vi.useRealTimers()
    }
  })

  it('aborts the stream controller when streamAbortRequested is dispatched', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'hang')
      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(captured.signal.aborted).toBe(false)

      abortCurrent(store)
      await vi.waitFor(() => expect(captured.signal.aborted).toBe(true))
    } finally {
      unsubscribe()
    }
  })

  it('forwards onUsage into tokenUsageReported after a clean completion', async () => {
    const { store, startListening } = buildTestHarness()
    // Pin a probe-declared window on the active binding so the completion
    // pins it onto the message. Guards the per-turn ContextMeter denominator's
    // reload survival: the value rides `attempt.contextWindow`, NOT
    // `attempt.binding` (which is null on the single-attempt path).
    setActiveOperatorBinding({
      operatorId: 1n,
      nodeId: 0n,
      modelId: 'test-model',
      baseUrl: 'http://test.invalid',
      contextWindow: 64_000,
      maxOutputTokens: null,
      outputModalities: [],
      inputModalities: [],
    })
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'ping')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onUsage!({
        promptTokens: 100,
        completionTokens: 25,
        totalTokens: 125,
      })
      // The listener buffers onUsage and dispatches it only after the
      // completed-clean terminal, so the global + per-message pin stay
      // dormant until onDone fires.
      expect(store.getState().conversation.lastActualTokens).toBeNull()
      expect(assistant(store)?.usageTokens).toBeNull()

      captured.onDone()

      await vi.waitFor(() => {
        expect(store.getState().conversation.lastActualTokens).toBe(125)
      })
      expect(assistant(store)?.usageTokens).toBe(125)
      // The binding's declared window is pinned for the per-turn meter.
      expect(assistant(store)?.contextWindow).toBe(64_000)
    } finally {
      unsubscribe()
    }
  })

  it('pins contextTokens from the SDK usage and usageTokens from the later billing source', async () => {
    // Tool-loop turn: the SDK `response.completed.usage` (final-iteration
    // context) arrives first, then the receipt's cross-iteration billing
    // aggregate overwrites for billing. The context meter must keep the SDK
    // figure; only the cost line follows the aggregate.
    const { store, startListening } = buildTestHarness()
    setActiveOperatorBinding({
      operatorId: 1n,
      nodeId: 0n,
      modelId: 'test-model',
      baseUrl: 'http://test.invalid',
      contextWindow: 1_000_000,
      maxOutputTokens: null,
      outputModalities: [],
      inputModalities: [],
    })
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'research with tools')
      await vi.waitFor(() => expect(captured).toBeDefined())

      // SDK terminal first (real final-call context), then the receipt's
      // billing aggregate — mirrors the on-wire frame order.
      captured.onUsage!({ promptTokens: 6_524, completionTokens: 483, totalTokens: 7_007 }, 'sdk')
      captured.onUsage!(
        { promptTokens: 15_782, completionTokens: 483, totalTokens: 16_265 },
        'receipt',
      )
      captured.onDone()

      await vi.waitFor(() => {
        expect(store.getState().conversation.lastActualTokens).toBe(7_007)
      })
      const a = assistant(store)
      // Cost line bills the aggregate; context meter reads the SDK figure.
      expect(a?.usageTokens).toBe(16_265)
      expect(a?.contextTokens).toBe(7_007)
    } finally {
      unsubscribe()
    }
  })

  // A client-tool turn pays for
  // each round on its own ticket, so the footer is the sum of the receipts,
  // a repeat counted once, the last one landing after the turn ended.
  it('sums every paid round’s receipt into the footer, each ticket once', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    const receipt = (ticketId: string, microUsdcCharged: number, tokens: number) => ({
      ticketId,
      actualInputTokens: tokens - 100,
      actualOutputTokens: 100,
      cachedInputTokens: 10,
      microUsdcCharged,
    })
    try {
      dispatchUser(store, 'summarize my vault')
      await vi.waitFor(() => expect(captured).toBeDefined())
      captured.onReceipt!(receipt('t1', 1_200, 5_000))
      captured.onReceipt!(receipt('t2', 2_300, 9_000))
      captured.onReceipt!(receipt('t2', 2_300, 9_000))
      captured.onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      // The final round's receipt lands after the stream ended.
      captured.onReceipt!(receipt('t3', 800, 3_000))
      const a = assistant(store)!
      expect(a.microUsdcCharged).toBe(1_200 + 2_300 + 800)
      expect(a.billedTokens).toBe(5_000 + 9_000 + 3_000)
      expect(a.cachedInputCount).toBe(30)
    } finally {
      unsubscribe()
    }
  })

  it('leaves usageTokens null on the assistant message when the turn errors with a zero-token receipt', async () => {
    // Pinning `usageTokens: 0` from the operator-signed zero-token receipt of
    // an errored turn collapses the gate's pinnedActualOnTail floor on the
    // next turn. With the fix, errored turns leave the pin null so the
    // gate's `usageTokens !== null` walk falls through to the prior valid pin
    // (or the char-walk fallback).
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'boom')
      await vi.waitFor(() => expect(captured).toBeDefined())

      // Receipt for the errored turn carries zeros.
      captured.onUsage!({
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      })
      captured.onError(new Error('transport blew up'))

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).not.toBe('completed-clean')
      expect(a?.usageTokens).toBeNull()
      expect(a?.contextTokens).toBeNull()
      // The slice-root global stays at its prior value (initial null here) —
      // the dev meter must not be poisoned by the zero-token receipt either.
      expect(store.getState().conversation.lastActualTokens).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('records terminalReason=user-aborted when the user stops a healthy stream and preserves the partial content', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'write me a story')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onTextDelta({ itemId: 'msg-1', delta: 'Once ' })
      captured.onTextDelta({ itemId: 'msg-1', delta: 'upon ' })

      abortCurrent(store)

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('user-aborted')
      expect(extractTextContent(a!.items)).toBe('Once upon ')
      expect(store.getState().conversation.error).toBeNull()
      expect(captured.signal.aborted).toBe(true)
    } finally {
      unsubscribe()
    }
  })

  it('records terminalReason=upstream-errored for ContextWindowExceededError', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'too long')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onError(new ContextWindowExceededError())

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('upstream-errored')
      expect(store.getState().conversation.error).toBeTruthy()
    } finally {
      unsubscribe()
    }
  })

  it('records terminalReason=upstream-errored for a generic thrown Error', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'go')
      await vi.waitFor(() => expect(captured).toBeDefined())

      const err = new Error('boom')
      captured.onError(err)

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('upstream-errored')
      expect(store.getState().conversation.error?.copy).toContain('boom')
    } finally {
      unsubscribe()
    }
  })

  it('does not overwrite terminalReason when pipeline onDone fires after a user abort', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'write')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onTextDelta({ itemId: 'msg-1', delta: 'par' })

      abortCurrent(store)
      await vi.waitFor(() => expect(captured.signal.aborted).toBe(true))

      captured.onDone()

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('user-aborted')
      expect(extractTextContent(a!.items)).toBe('par')
      expect(store.getState().conversation.error).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('mapErrorToReason maps an error it has no reading for to upstream-errored', () => {
    expect(mapErrorToReason(new ContextWindowExceededError())).toBe('upstream-errored')
    expect(mapErrorToReason(new Error('boom'))).toBe('upstream-errored')
    expect(mapErrorToReason('string error')).toBe('upstream-errored')
    expect(mapErrorToReason(undefined)).toBe('upstream-errored')
  })

  it('mapErrorToReason routes transport/timeout branches', () => {
    expect(mapErrorToReason(new StreamIdleTimeoutError(30_000, 'mid-stream'))).toBe('timed-out')
    expect(mapErrorToReason(new TypeError('Failed to fetch'))).toBe('transport-broken')
    expect(mapErrorToReason(new TypeError('NetworkError when attempting to fetch resource.'))).toBe(
      'transport-broken',
    )
    // Body-read failure path throws the literal `network error` (with space) —
    // node-kill mid-stream surfaces here, must classify as transport-broken.
    // Class varies by browser/SDK path: TypeError for the initial fetch,
    // plain Error for some body-read propagations.
    expect(mapErrorToReason(new TypeError('network error'))).toBe('transport-broken')
    expect(mapErrorToReason(new Error('network error'))).toBe('transport-broken')
    // A non-network error message must fall through rather than get mis-labelled.
    expect(mapErrorToReason(new TypeError('cannot read properties of undefined'))).toBe(
      'upstream-errored',
    )
    expect(mapErrorToReason(new Error('boom'))).toBe('upstream-errored')
    // A wrapped network error under `.cause`, as a caller may surface the raw
    // fetch failure rather than the bare error.
    const wrappedNet = new Error('upstream wrapper')
    ;(wrappedNet as { cause?: unknown }).cause = new TypeError('network error')
    expect(mapErrorToReason(wrappedNet)).toBe('transport-broken')
  })

  it('mapErrorToReason reads an SDK turn’s error: its idle timeout, then an interrupted link', () => {
    const sdkErr = (kind: Kind, code: string, cause?: unknown) =>
      new ZsServerError({
        code,
        message: 'sdk',
        zs: new ZsError({ kind, code, message: 'sdk', cause }),
      })
    // The SDK's idle watchdog sits two causes deep (ZsServerError → ZsError
    // → timeout), and it outranks the interrupted kind it rides under.
    expect(
      mapErrorToReason(
        sdkErr(
          'interrupted',
          'stream_interrupted',
          new StreamIdleTimeoutError(30_000, 'mid-stream'),
        ),
      ),
    ).toBe('timed-out')
    for (const code of [
      'upstream_unreachable',
      'read_upstream',
      'stream_interrupted',
      'unverified_response',
    ]) {
      expect(mapErrorToReason(sdkErr('interrupted', code))).toBe('transport-broken')
    }
    // A node's paid refusal is interrupted too, but the node answered.
    expect(mapErrorToReason(sdkErr('interrupted', 'payment_verification_failed'))).toBe(
      'upstream-errored',
    )
    expect(mapErrorToReason(sdkErr('busy', 'operators_busy'))).toBe('upstream-errored')
  })

  it('records terminalReason=timed-out when the SDK’s idle watchdog ends the turn', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'stall')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onTextDelta({ itemId: 'msg-1', delta: 'partial' })
      captured.onError(sdkIdleTimeout())

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('timed-out')
      expect(extractTextContent(a!.items)).toBe('partial')
      expect(store.getState().conversation.error?.copy).toBe(
        SERVER_ERROR_CATALOG.stream_interrupted.copy,
      )
    } finally {
      unsubscribe()
    }
  })

  it('records terminalReason=transport-broken for a network-shape TypeError', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'disconnect')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onError(new TypeError('Failed to fetch'))

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('transport-broken')
      expect(store.getState().conversation.error?.copy).toContain('Failed to fetch')
    } finally {
      unsubscribe()
    }
  })

  describe('a turn the page was backgrounded through', () => {
    // Sends a turn, hides the page under it, fails the stream with `err`, and
    // returns the store for the test to read.
    const failWhileHidden = async (err: unknown, hide = true) => {
      const { store, startListening } = buildTestHarness()
      let captured!: RunStreamOptions
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captured = o
        }),
      )
      const visibility = vi.spyOn(document, 'visibilityState', 'get')
      try {
        dispatchUser(store, 'switch apps')
        await vi.waitFor(() => expect(captured).toBeDefined())
        captured.onPaymentCommitted?.()
        captured.onTextDelta({ itemId: 'msg-1', delta: 'partial' })
        if (hide) {
          visibility.mockReturnValue('hidden')
          document.dispatchEvent(new Event('visibilitychange'))
        }
        captured.onError(err)
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
        return store
      } finally {
        visibility.mockRestore()
        __resetPageBackgroundForTests()
        unsubscribe()
      }
    }

    it('says so when the link broke, and keeps the reason and the partial reply', async () => {
      const store = await failWhileHidden(sdkLinkBreak())
      const a = assistant(store)
      expect(a?.terminalReason).toBe('transport-broken')
      expect(extractTextContent(a!.items)).toBe('partial')
      expect(store.getState().conversation.error).toEqual({
        ...SERVER_ERROR_CATALOG[BACKGROUND_INTERRUPTION_CODE],
        code: BACKGROUND_INTERRUPTION_CODE,
      })
    })

    it('says so for the idle timeout a suspended page’s timers raise on return', async () => {
      const store = await failWhileHidden(sdkIdleTimeout())
      expect(assistant(store)?.terminalReason).toBe('timed-out')
      expect(store.getState().conversation.error?.code).toBe(BACKGROUND_INTERRUPTION_CODE)
    })

    it('leaves a failure that is not the link’s with its own copy', async () => {
      const store = await failWhileHidden(
        new ZsServerError({ code: 'provider_error', message: 'mid', status: 200 }),
      )
      expect(assistant(store)?.terminalReason).toBe('upstream-errored')
      expect(store.getState().conversation.error).toMatchObject({
        ...SERVER_ERROR_CATALOG.provider_error,
        code: 'provider_error',
      })
    })

    it('leaves a reply a relay could not show to be the node’s with its own copy', async () => {
      const code = 'unverified_response'
      const store = await failWhileHidden(
        fromZsError(new ZsError({ kind: 'interrupted', code, message: 'raw' })),
      )
      expect(assistant(store)?.terminalReason).toBe('transport-broken')
      expect(store.getState().conversation.error).toMatchObject({
        ...SERVER_ERROR_CATALOG[code],
        code,
      })
    })

    it('leaves a link break on a page that stayed in front with the ordinary copy', async () => {
      const store = await failWhileHidden(sdkLinkBreak(), false)
      expect(assistant(store)?.terminalReason).toBe('transport-broken')
      expect(store.getState().conversation.error).toMatchObject({
        ...SERVER_ERROR_CATALOG.stream_interrupted,
        code: 'stream_interrupted',
      })
    })
  })

  it('does not overwrite terminalReason when a watchdog timeout races a user abort (user-abort wins)', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'race')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onTextDelta({ itemId: 'msg-1', delta: 'half ' })

      // User hits Stop first; the watchdog fires moments later before the
      // SDK iterator's rejection actually reaches the catch.
      abortCurrent(store)
      await vi.waitFor(() => expect(captured.signal.aborted).toBe(true))

      captured.onError(sdkIdleTimeout())

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const a = assistant(store)
      expect(a?.terminalReason).toBe('user-aborted')
      expect(extractTextContent(a!.items)).toBe('half ')
      expect(store.getState().conversation.error).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  // Exercise every catalog entry rather than a hard-coded subset, so new
  // SERVER_ERROR_CATALOG codes get listener coverage for free. Expected kind
  // and copy are derived from the catalog itself.
  it.each(Object.keys(SERVER_ERROR_CATALOG))(
    'routes a ZsServerError(%s) through the catalog and lands the right payload on the slice',
    async (code) => {
      // A code that reads as weather (reserve_unreachable) re-sweeps before it
      // surfaces, so every attempt fails alike and the sweeps wait 2ms, not 4s+.
      __setDispatchSweepDelayForTests(2)
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          queueMicrotask(() =>
            o.onError(
              new ZsServerError({
                code,
                message: `proxy says ${code}`,
                status: code === 'no_operator' ? 503 : 400,
              }),
            ),
          )
        }),
      )

      try {
        dispatchUser(store, 'go')

        await vi.waitFor(() => {
          expect(store.getState().conversation.error).not.toBeNull()
          expect(currentStreamingId(store)).toBeNull()
        })

        const payload = store.getState().conversation.error
        expect(payload).not.toBeNull()
        expect(payload?.kind).toBe(SERVER_ERROR_CATALOG[code].kind)
        expect(payload?.code).toBe(code)
        expect(payload?.copy).toBe(SERVER_ERROR_CATALOG[code].copy)
      } finally {
        __setDispatchSweepDelayForTests(null)
        unsubscribe()
      }
    },
  )

  it('falls through to the default copy when a ZsServerError carries an unknown code', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'go')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onError(
        new ZsServerError({
          code: 'something_we_have_not_seen',
          message: 'novel failure',
        }),
      )

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const payload = store.getState().conversation.error
      expect(payload?.kind).toBe('user')
      expect(payload?.copy).toBe('An error occurred: novel failure')
      expect(payload?.code).toBe('something_we_have_not_seen')
    } finally {
      unsubscribe()
    }
  })

  it('assistantMessageRegenerated kicks off a fresh stream against the prior user tail and replaces the old assistant id', async () => {
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    try {
      const conversationId = dispatchUser(store, 'first prompt')
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      const firstCapture = captures[0]
      firstCapture.onTextDelta({ itemId: 'msg-1', delta: 'old reply' })
      firstCapture.onDone()

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const oldAssistant = assistant(store)
      expect(oldAssistant).not.toBeNull()
      const oldAssistantId = oldAssistant!.id
      expect(oldAssistant?.terminalReason).toBe('completed-clean')

      // Trigger regenerate for the most-recent assistant turn.
      store.dispatch(
        assistantMessageRegenerated({
          messageId: oldAssistantId,
          conversationId,
        }),
      )

      // Old assistant evicted, new stream kicked off.
      await vi.waitFor(() => expect(captures).toHaveLength(2))
      const secondCapture = captures[1]
      // The wire input passed to the new stream contains the user message
      // alone — the empty assistant placeholder is stripped, and the prior
      // assistant turn was already removed by the reducer. (Index 0 is the
      // composed system-role wire-head with `<current_date>`.)
      expect(secondCapture.messages[0]).toMatchObject({ role: 'system' })
      expect(secondCapture.messages.slice(1)).toEqual([{ role: 'user', content: 'first prompt' }])

      // The slice now has [user, new-assistant-placeholder] and the new
      // assistant id is different from the old one.
      const msgs = selectMessagesForCurrentConversation(store.getState())
      expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
      expect(msgs[1].id).not.toBe(oldAssistantId)
      expect(currentStreamingId(store)).toBe(msgs[1].id)

      // Stream completes; replacement assistant carries the fresh content.
      secondCapture.onItemOpened({
        item: { type: 'text', id: 'msg-2', text: '', annotations: [] },
      })
      secondCapture.onTextDelta({ itemId: 'msg-2', delta: 'new reply' })
      secondCapture.onDone()

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })
      const finalMsgs = selectMessagesForCurrentConversation(store.getState())
      expect(finalMsgs).toHaveLength(2)
      expect(extractTextContent(finalMsgs[1].items)).toBe('new reply')
      expect(finalMsgs[1].terminalReason).toBe('completed-clean')

      // Action log includes a regenerate before the new assistantMessageStarted.
      const relevant = actionLog.filter((t) =>
        [
          'conversation/assistantMessageRegenerated',
          'conversation/assistantMessageStarted',
          'conversation/streamTerminated',
        ].includes(t),
      )
      expect(relevant).toEqual([
        // first turn
        'conversation/assistantMessageStarted',
        'conversation/streamTerminated',
        // regenerate
        'conversation/assistantMessageRegenerated',
        'conversation/assistantMessageStarted',
        'conversation/streamTerminated',
      ])
    } finally {
      unsubscribe()
    }
  })

  it('assistantTurnRetried clears state.error and streams a fresh turn against the existing user tail', async () => {
    // Pre-seat retry: the prior failure surfaced before any assistant
    // turn was seated (the conversation tail is the user message that
    // triggered the failure). The retry action clears the lingering
    // error and the listener kicks off a fresh assistant turn — no
    // duplicate user message is appended.
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    try {
      // Seed conversation with a single user message via
      // messagesReplacedForConversation (no listener attached), so the
      // tail-is-user precondition holds without first kicking off a
      // listener-driven stream.
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(
        messagesReplacedForConversation({
          conversationId,
          messages: [
            {
              id: 'u1',
              conversationId,
              role: 'user',
              createdAt: new Date(Date.now() - 1000).toISOString(),
              terminalReason: null,
              dirty: false,
              items: [
                {
                  type: 'text',
                  id: 't1',
                  text: 'first prompt',
                  annotations: [],
                },
              ],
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
            },
          ],
        }),
      )
      store.dispatch(
        streamErrored({
          kind: 'user',
          copy: "Couldn't reach the node.",
          code: 'reserve_unreachable',
        }),
      )
      expect(store.getState().conversation.error).not.toBeNull()
      expect(captures).toHaveLength(0)

      store.dispatch(assistantTurnRetried({ conversationId }))

      await vi.waitFor(() => expect(captures).toHaveLength(1))
      const retryCapture = captures[0]
      expect(retryCapture.messages[0]).toMatchObject({ role: 'system' })
      expect(retryCapture.messages.slice(1)).toEqual([{ role: 'user', content: 'first prompt' }])

      // No duplicate user message — still exactly one user turn.
      const after = selectMessagesForCurrentConversation(store.getState())
      const userMsgs = after.filter((m) => m.role === 'user')
      expect(userMsgs).toHaveLength(1)
      expect(userMsgs[0].id).toBe('u1')
      expect(store.getState().conversation.error).toBeNull()

      // The retry path dispatched an assistantMessageStarted after the
      // assistantTurnRetried action.
      const relevant = actionLog.filter((t) =>
        ['conversation/assistantTurnRetried', 'conversation/assistantMessageStarted'].includes(t),
      )
      const retryIdx = relevant.indexOf('conversation/assistantTurnRetried')
      expect(retryIdx).toBeGreaterThanOrEqual(0)
      expect(relevant[retryIdx + 1]).toBe('conversation/assistantMessageStarted')
    } finally {
      unsubscribe()
    }
  })

  it('assistantTurnRetried is a no-op when the conversation tail is not a user turn', async () => {
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(assistantTurnRetried({ conversationId }))
      await Promise.resolve()
      await Promise.resolve()
      expect(captures).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })

  it('assistantMessageRegenerated is a no-op when the conversation tail is not a user turn', async () => {
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    try {
      // Empty conversation — no user turn to regenerate against.
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(
        assistantMessageRegenerated({
          messageId: 'never-existed',
          conversationId,
        }),
      )

      // Give the listener microtask a chance to run.
      await Promise.resolve()
      await Promise.resolve()
      expect(captures).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })

  it('userMessageEdited replaces the user message in place, truncates downstream, and streams a fresh assistant turn against the edited tail', async () => {
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    // Wall-clock between dispatches: `userMessageSubmitted.prepare`
    // stamps `createdAt = new Date().toISOString()` with no monotonicity
    // check, so a same-millisecond second dispatch ties with the prior
    // assistant turn and the selector's sort falls back to insertion
    // order. Sleep enough to guarantee separate stamps.
    const tick = () => new Promise<void>((r) => setTimeout(r, 5))

    try {
      // Seed: user → assistant → user → assistant.
      const conversationId = dispatchUser(store, 'first prompt')
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      captures[0].onTextDelta({ itemId: 'msg-1', delta: 'first reply' })
      captures[0].onDone()
      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      await tick()
      store.dispatch(userMessageSubmitted({ content: 'second prompt', conversationId }))
      await vi.waitFor(() => expect(captures).toHaveLength(2))
      captures[1].onTextDelta({ itemId: 'msg-2', delta: 'second reply' })
      captures[1].onDone()
      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const beforeEdit = selectMessagesForCurrentConversation(store.getState())
      expect(beforeEdit.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
      const firstUserId = beforeEdit[0].id

      await tick()

      // Edit the first user message. The reducer truncates everything
      // after it; the listener fires a fresh assistant turn against the
      // now-tail edited message.
      store.dispatch(
        userMessageEdited({
          messageId: firstUserId,
          conversationId,
          content: 'first prompt (edited)',
        }),
      )

      await vi.waitFor(() => expect(captures).toHaveLength(3))
      const third = captures[2]
      // The wire input passed to the new stream contains the edited user
      // message alone (index 0 is the composed system-role wire-head).
      expect(third.messages[0]).toMatchObject({ role: 'system' })
      expect(third.messages.slice(1)).toEqual([{ role: 'user', content: 'first prompt (edited)' }])

      const after = selectMessagesForCurrentConversation(store.getState())
      expect(after).toHaveLength(2)
      expect(after[0].id).toBe(firstUserId)
      expect(extractTextContent(after[0].items)).toBe('first prompt (edited)')
      expect(after[1].role).toBe('assistant')
      expect(currentStreamingId(store)).toBe(after[1].id)

      const relevant = actionLog.filter((t) =>
        [
          'conversation/userMessageEdited',
          'conversation/assistantMessageStarted',
          'conversation/streamTerminated',
        ].includes(t),
      )
      expect(relevant).toEqual([
        'conversation/assistantMessageStarted',
        'conversation/streamTerminated',
        'conversation/assistantMessageStarted',
        'conversation/streamTerminated',
        'conversation/userMessageEdited',
        'conversation/assistantMessageStarted',
      ])
    } finally {
      unsubscribe()
    }
  })

  it('userMessageEdited is a no-op when the target is not a user message', async () => {
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    try {
      const conversationId = dispatchUser(store, 'prompt')
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      captures[0].onDone()
      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })
      const assistantId = assistant(store)!.id

      store.dispatch(
        userMessageEdited({
          messageId: assistantId,
          conversationId,
          content: 'not allowed',
        }),
      )

      await Promise.resolve()
      await Promise.resolve()
      // No new stream fired; assistant content untouched.
      expect(captures).toHaveLength(1)
      expect(messageSelectors.selectById(store.getState(), assistantId)).toBeDefined()
    } finally {
      unsubscribe()
    }
  })

  it('the regenerated stream observes streamTerminated without disturbing the user message', async () => {
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )

    try {
      const conversationId = dispatchUser(store, 'keep me')
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      captures[0].onDone()
      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const oldAssistantId = assistant(store)!.id
      store.dispatch(
        assistantMessageRegenerated({
          messageId: oldAssistantId,
          conversationId,
        }),
      )

      await vi.waitFor(() => expect(captures).toHaveLength(2))

      // Confirm streamTerminated still resolves cleanly through the helper.
      captures[1].onDone()
      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      const msgs = selectMessagesForCurrentConversation(store.getState())
      expect(msgs[0].role).toBe('user')
      expect(extractTextContent(msgs[0].items)).toBe('keep me')
      // streamTerminated path actually populated the new assistant.
      expect(msgs[1].terminalReason).toBe('completed-clean')
      // The dispatched streamTerminated is for the new id, not the old.
      expect(msgs[1].id).not.toBe(oldAssistantId)
    } finally {
      unsubscribe()
    }
  })

  it('streamErrored records the error and keeps the partial assistant message', async () => {
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      dispatchUser(store, 'go')
      await vi.waitFor(() => expect(captured).toBeDefined())

      captured.onTextDelta({ itemId: 'msg-1', delta: 'par' })
      captured.onError(new Error('kaboom'))

      await vi.waitFor(() => {
        expect(currentStreamingId(store)).toBeNull()
      })

      expect(store.getState().conversation.error?.copy).toContain('kaboom')
      const a = assistant(store)
      expect(extractTextContent(a!.items)).toBe('par')
      expect(messageSelectors.selectTotal(store.getState())).toBe(2)
    } finally {
      unsubscribe()
    }
  })
})

describe('conversation listener — composed system-role wire-head', () => {
  it("ships TODAY's date (computed at send), not the conversation's pinned creation-day, and shares the system message across messages and postActualMessages", async () => {
    // Pin the wall clock to a day LATER than the conversation's creation day
    // to prove the wire `<current_date>` tracks "now", not the value pinned
    // into developerContext when the chat was created. This is the
    // resume-on-a-later-day regression: a chat born 2026-05-08 and reopened
    // 2026-05-30 must tell the model it's the 30th.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-30T08:00:00.000Z'))

    const { store, startListening } = buildTestHarness()

    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      // developerContext is the creation-day record; it must NOT reach the wire.
      const conv = store.dispatch(conversationCreated({ developerContext: '2026-05-08' }))
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'hi', conversationId }))

      await vi.waitFor(() => expect(captured).toBeDefined())
      // First turn: the context block ships today's date (not the pinned
      // developerContext) and leads the composed head; the title instruction
      // rides as a sibling section after it.
      expect(captured.messages[0]).toMatchObject({ role: 'system' })
      const headContent =
        typeof captured.messages[0].content === 'string' ? captured.messages[0].content : ''
      expect(headContent).toMatch(
        /^<conversation_context>\n<zerosignal_platform>\n[\s\S]*?\n<\/zerosignal_platform>\n<current_date>2026-05-30<\/current_date>\n<\/conversation_context>/,
      )
      expect(headContent).toMatch(/<title_instruction>/)
      // postActualMessages carries the same instance reference as messages[0]
      // — the listener builds the system message once and reuses it,
      // eliminating any risk of midnight rollover between the two
      // computations.
      expect(captured.postActualMessages).toBeDefined()
      expect(captured.postActualMessages![0]).toBe(captured.messages[0])
    } finally {
      unsubscribe()
      vi.useRealTimers()
    }
  })

  it("falls back to a wire-time computed YYYY-MM-DD date when the conversation's developerContext is empty (legacy hydration)", async () => {
    const { store, startListening } = buildTestHarness()

    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      // Empty string simulates a legacy conversation hydrated pre-feature.
      const conv = store.dispatch(conversationCreated({ developerContext: '' }))
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'hi', conversationId }))

      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(captured.messages[0]).toMatchObject({ role: 'system' })
      // First turn: platform section then context block lead (dropped `$` —
      // title instruction follows).
      expect(captured.messages[0].content).toMatch(
        /^<conversation_context>\n<zerosignal_platform>\n[\s\S]*?\n<\/zerosignal_platform>\n<current_date>\d{4}-\d{2}-\d{2}<\/current_date>\n<\/conversation_context>/,
      )
    } finally {
      unsubscribe()
    }
  })
})

describe('conversation listener — document retrieval (rung 2)', () => {
  it('sends excerpts flagged on the wire, never stores the flag, and anchors a follow-up to the prior question', async () => {
    // BM25-only: the embedder is unavailable, so retrieval degrades without
    // loading transformers.js.
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        embed: () => Promise.reject(new Error('no worker in tests')),
        embedDtype: () => Promise.resolve(null),
        upgradeEmbedder: () => Promise.resolve(),
      }),
    }))
    // Over the trigger, with the answer near the end so the no-overlap
    // fallback (opening chunks) can't reach it on "are you sure?" alone.
    const paras = Array.from(
      { length: 600 },
      (_, i) => `Paragraph number ${i} discusses assorted topic ${i} with filler words.`,
    )
    paras.splice(590, 0, 'The secret password is opensesame in this clause.')
    const full = paras.join('\n\n')

    try {
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )
      const userWire = (o: RunStreamOptions) =>
        JSON.stringify(o.messages.filter((m) => m.role === 'user'))

      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          userMessageSubmitted({
            content: 'what is the secret password?',
            conversationId,
            attachments: [
              {
                kind: 'document',
                id: 'doc-1',
                name: 'big.txt',
                mime: 'text/plain',
                text: full,
                bytes: full.length,
              },
            ],
          }),
        )
        await vi.waitFor(() => expect(captures.length).toBe(1))
        expect(userWire(captures[0])).toContain('view=\\"reference\\"')
        expect(userWire(captures[0])).toContain('view=\\"excerpts\\"')
        // The gate's projection is built from the same retrieved slice, so it
        // prices the excerpts — not the full text the store still holds.
        const gateWire = JSON.stringify(captures[0].postActualMessages)
        expect(gateWire).toContain('view=\\"excerpts\\"')
        expect(gateWire).not.toContain('Paragraph number 599 ')
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

        store.dispatch(userMessageSubmitted({ content: 'are you sure?', conversationId }))
        await vi.waitFor(() => expect(captures.length).toBe(2))
        // The first turn's parts are rebuilt byte-identical (the stub stream's
        // empty answer lets the wire mapper merge the two user turns, so the
        // second request's user content STARTS with the first's), and the
        // follow-up's block, windowed over the earlier question, finds the answer.
        const userParts = (o: RunStreamOptions) =>
          o.messages.filter((m) => m.role === 'user').flatMap((m) => m.content as unknown[])
        const first = userParts(captures[0])
        const second = userParts(captures[1])
        expect(second.slice(0, first.length)).toEqual(first)
        expect(JSON.stringify(second.at(-1))).toContain('opensesame')

        // The stored attachment is the original: full text, no flag.
        const stored = selectMessagesForCurrentConversation(store.getState())
          .flatMap((m) => m.items)
          .filter((it) => it.type === 'document')
        expect(stored).toHaveLength(1)
        expect(stored[0]).not.toHaveProperty('view')
        expect(stored[0]).toMatchObject({ text: full })
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
    }
  })
})

describe('conversation listener — whole-table query_table', () => {
  it('offers query_table over a whole CSV at the row threshold, and not below it', async () => {
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        embed: () => Promise.reject(new Error('no worker in tests')),
        embedDtype: () => Promise.resolve(null),
        upgradeEmbedder: () => Promise.resolve(),
      }),
    }))
    const csv = (rows: number) =>
      ['item,amount', ...Array.from({ length: rows }, (_, i) => `item_${i},${i}.50`)].join('\n')
    try {
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )
      const send = async (name: string, text: string) => {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          userMessageSubmitted({
            content: 'total?',
            conversationId,
            attachments: [
              { kind: 'document', id: name, name, mime: 'text/csv', text, bytes: text.length },
            ],
          }),
        )
        const n = captures.length + 1
        await vi.waitFor(() => expect(captures.length).toBe(n))
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
        return captures[n - 1]
      }
      try {
        const big = await send('spend.csv', csv(WHOLE_TABLE_TOOL_MIN_ROWS))
        expect(big.tables?.map((t) => t.id)).toEqual(['spend.csv'])
        expect(JSON.stringify(big.messages)).toContain('[query_table table id: \\"spend.csv\\".')

        const small = await send('few.csv', csv(WHOLE_TABLE_TOOL_MIN_ROWS - 1))
        expect(small.tables ?? []).toEqual([])
        expect(JSON.stringify(small.messages)).not.toContain('query_table')
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
    }
  })
})

describe('conversation listener — compactedOut wire filter', () => {
  it("elides compactedOut messages from the wire payload and folds the most-recent anchor's rollup into the composed system message", async () => {
    const { store, startListening } = buildTestHarness()

    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      // Seed a compacted history: two compactedOut user/assistant
      // pairs, an anchor, then a fresh user message that triggers the
      // listener.
      store.dispatch({
        type: 'conversation/hydrationSucceeded',
        payload: {
          conversations: [
            {
              id: conversationId,
              createdAt: '2026-04-21T00:00:00.000Z',
              updatedAt: '2026-04-21T00:00:00.000Z',
              dirty: false,
              title: null,
              systemPrompt: '',
              developerContext: 'today is the day',
            },
          ],
          messages: [
            {
              id: 'old-u',
              conversationId,
              role: 'user',
              createdAt: '2026-04-21T00:00:01.000Z',
              terminalReason: null,
              dirty: false,
              items: [
                {
                  type: 'text',
                  id: 'old-u-t',
                  text: 'old user',
                  annotations: [],
                },
              ],
              microUsdcCharged: null,
              cachedInputCount: null,
              proxyCost: null,
              model: null,
              usageTokens: null,
              compactedOut: true,
              compactionAnchor: false,
            },
            {
              id: 'old-a',
              conversationId,
              role: 'assistant',
              createdAt: '2026-04-21T00:00:02.000Z',
              terminalReason: 'completed-clean',
              dirty: false,
              items: [
                {
                  type: 'text',
                  id: 'old-a-t',
                  text: 'old reply',
                  annotations: [],
                },
              ],
              microUsdcCharged: null,
              cachedInputCount: null,
              proxyCost: null,
              model: null,
              // Pinned-zero usage on a now-compacted-out turn must
              // not poison the projection floor — the listener only
              // looks at non-compactedOut messages.
              usageTokens: 0,
              compactedOut: true,
              compactionAnchor: false,
            },
            {
              id: 'anchor-1',
              conversationId,
              role: 'developer',
              createdAt: '2026-04-21T00:00:02.500Z',
              terminalReason: 'completed-clean',
              dirty: false,
              items: [
                {
                  type: 'text',
                  id: 'anchor-1-t',
                  text: 'rollup of earlier turns',
                  annotations: [],
                },
              ],
              microUsdcCharged: null,
              cachedInputCount: null,
              proxyCost: null,
              model: null,
              usageTokens: null,
              compactedOut: false,
              compactionAnchor: true,
            },
          ],
          currentConversationId: conversationId,
        },
      })

      store.dispatch(userMessageSubmitted({ content: 'fresh', conversationId }))

      await vi.waitFor(() => expect(captured).toBeDefined())

      // Wire shape: [composed system (date + rollup), fresh user]. The
      // anchor's developer-role record is no longer emitted as a separate
      // wire message; its text rides inside `<previous_conversation_summary>`.
      const roles = captured.messages.map((m) => m.role)
      expect(roles).toEqual(['system', 'user'])
      const systemBody = captured.messages[0].content
      // `<current_date>` now ships today's date (computed at send), not the
      // conversation's pinned developerContext — assert its YYYY-MM-DD shape
      // and that the most-recent anchor's rollup is folded into the summary
      // section.
      expect(typeof systemBody === 'string' ? systemBody : '').toMatch(
        /^<conversation_context>\n<zerosignal_platform>\n[\s\S]*?\n<\/zerosignal_platform>\n<current_date>\d{4}-\d{2}-\d{2}<\/current_date>\n<previous_conversation_summary>\nrollup of earlier turns\n<\/previous_conversation_summary>\n<\/conversation_context>$/,
      )
      const userPart = captured.messages[1].content
      expect(typeof userPart === 'string' ? userPart : '').toBe('fresh')

      // Pinned-zero on a compactedOut turn does not surface as a
      // floor for the projection — `lastActualTokens` lookup walks
      // only the filtered set.
      expect(captured.lastActualTokens).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('uses the per-message contextTokens floor so a prior image turn does not poison the pipeline gate', async () => {
    const { store, startListening } = buildTestHarness()

    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )

    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch({
        type: 'conversation/hydrationSucceeded',
        payload: {
          conversations: [
            {
              id: conversationId,
              createdAt: '2026-04-21T00:00:00.000Z',
              updatedAt: '2026-04-21T00:00:00.000Z',
              dirty: false,
              title: null,
              systemPrompt: '',
              developerContext: '',
            },
          ],
          messages: [
            {
              id: 'u0',
              conversationId,
              role: 'user',
              createdAt: '2026-04-21T00:00:01.000Z',
              terminalReason: null,
              dirty: false,
              items: [{ type: 'text', id: 'u0-t', text: 'image of a corgi', annotations: [] }],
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
            },
            {
              id: 'a0',
              conversationId,
              role: 'assistant',
              createdAt: '2026-04-21T00:00:02.000Z',
              terminalReason: 'completed-clean',
              dirty: false,
              items: [{ type: 'text', id: 'a0-t', text: '[generated an image]', annotations: [] }],
              microUsdcCharged: null,
              cachedInputCount: null,
              proxyCost: null,
              model: null,
              // Billed ~100k (a tool-loop cross-iteration aggregate); the real
              // conversation context it leaves behind is tiny.
              usageTokens: 100_000,
              contextTokens: 50,
              contextWindow: null,
              incompleteReason: null,
              compactedOut: false,
              compactionAnchor: false,
            },
          ],
          currentConversationId: conversationId,
        },
      })

      store.dispatch(userMessageSubmitted({ content: 'fresh text turn', conversationId }))

      await vi.waitFor(() => expect(captured).toBeDefined())

      // The gate floor is the context figure (50), not the billing
      // usageTokens (100000) — otherwise the next text turn would be
      // spuriously projected over the window.
      expect(captured.lastActualTokens).toBe(50)
    } finally {
      unsubscribe()
    }
  })

  it('capability-gates the generated-image carry: a text-only-input binding drops the input_image bytes from the wire', async () => {
    // Real session: a text model with an image tool generated an image, then a
    // plain-text follow-up lands on the SAME binding (inputModalities ['text']).
    // The carried input_image bytes would hard-reject, so the resolved binding's
    // capability must reach the wire build and suppress them — degrading to the
    // [generated an image] marker + a text-only IMAGE_HISTORY_NOTE.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'glm-4.5-flash',
      nodeId: 0n,
      baseUrl: 'http://op',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      // Text-output model with an image tool: it GENERATED an image but its
      // input modalities positively exclude 'image'.
      outputModalities: ['text'],
      inputModalities: ['text'],
    })
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch({
        type: 'conversation/hydrationSucceeded',
        payload: {
          conversations: [
            {
              id: conversationId,
              createdAt: '2026-04-21T00:00:00.000Z',
              updatedAt: '2026-04-21T00:00:00.000Z',
              dirty: false,
              title: null,
              systemPrompt: '',
              developerContext: '',
            },
          ],
          messages: [
            {
              id: 'u0',
              conversationId,
              role: 'user',
              createdAt: '2026-04-21T00:00:01.000Z',
              terminalReason: null,
              dirty: false,
              items: [{ type: 'text', id: 'u0-t', text: 'an image of a corgi', annotations: [] }],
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
            },
            {
              id: 'a0',
              conversationId,
              role: 'assistant',
              createdAt: '2026-04-21T00:00:02.000Z',
              terminalReason: 'completed-clean',
              dirty: false,
              items: [
                {
                  type: 'image',
                  id: 'a0-img',
                  mime: 'image/png',
                  dataUrl: 'data:image/png;base64,CORGI',
                  source: 'generated',
                },
              ],
              microUsdcCharged: null,
              cachedInputCount: null,
              proxyCost: null,
              model: null,
              usageTokens: 100_000,
              contextTokens: 50,
              contextWindow: null,
              incompleteReason: null,
              compactedOut: false,
              compactionAnchor: false,
            },
          ],
          currentConversationId: conversationId,
        },
      })

      store.dispatch(userMessageSubmitted({ content: 'give him a hat', conversationId }))

      await vi.waitFor(() => expect(captured).toBeDefined())

      // The bytes never reach the wire — no input_image part anywhere.
      expect(JSON.stringify(captured.messages)).not.toContain('input_image')
      // The image turn degrades to the marker...
      expect(captured.messages).toContainEqual(
        expect.objectContaining({
          role: 'assistant',
          content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
        }),
      )
      // ...plus the text-only regenerate framing (no bytes), coalesced with the
      // follow-up question into one user turn so the roles alternate (no
      // standalone note message adjacent to the next user turn).
      expect(captured.messages).toContainEqual({
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_text', text: 'give him a hat' },
        ],
      })
    } finally {
      setActiveOperatorBinding(null)
      unsubscribe()
    }
  })

  it('glm-5.2 repro: a binding with EMPTY input modalities also suppresses the carry (opt-in gate)', async () => {
    // The reopened content-type crash (code 1210): glm-5.2 shipped without
    // input-modality metadata, so its binding reports `inputModalities: []`.
    // The carry gate is opt-in — bytes ride only on a POSITIVE image-input
    // declaration — so empty modalities degrade to the marker + text-only note
    // instead of inlining bytes that glm-5.2's text-only endpoint hard-rejects.
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'glm-5.2',
      nodeId: 0n,
      baseUrl: 'http://op',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: ['text'],
      // No declared input modalities — the metadata hole that opened the crash.
      inputModalities: [],
    })
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch({
        type: 'conversation/hydrationSucceeded',
        payload: {
          conversations: [
            {
              id: conversationId,
              createdAt: '2026-04-21T00:00:00.000Z',
              updatedAt: '2026-04-21T00:00:00.000Z',
              dirty: false,
              title: null,
              systemPrompt: '',
              developerContext: '',
            },
          ],
          messages: [
            {
              id: 'u0',
              conversationId,
              role: 'user',
              createdAt: '2026-04-21T00:00:01.000Z',
              terminalReason: null,
              dirty: false,
              items: [
                { type: 'text', id: 'u0-t', text: 'draw an editorial cartoon', annotations: [] },
              ],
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
            },
            {
              id: 'a0',
              conversationId,
              role: 'assistant',
              createdAt: '2026-04-21T00:00:02.000Z',
              terminalReason: 'completed-clean',
              dirty: false,
              items: [
                {
                  type: 'image',
                  id: 'a0-img',
                  mime: 'image/png',
                  dataUrl: 'data:image/png;base64,CARTOON',
                  source: 'generated',
                },
              ],
              microUsdcCharged: null,
              cachedInputCount: null,
              proxyCost: null,
              model: null,
              usageTokens: 100_000,
              contextTokens: 50,
              contextWindow: null,
              incompleteReason: null,
              compactedOut: false,
              compactionAnchor: false,
            },
          ],
          currentConversationId: conversationId,
        },
      })

      store.dispatch(userMessageSubmitted({ content: 'what does it mean?', conversationId }))

      await vi.waitFor(() => expect(captured).toBeDefined())

      // No bytes on the wire — the 1210 trigger is gone.
      expect(JSON.stringify(captured.messages)).not.toContain('input_image')
      expect(captured.messages).toContainEqual(
        expect.objectContaining({
          role: 'assistant',
          content: [{ type: 'output_text', text: '[generated an image]', annotations: [] }],
        }),
      )
      expect(captured.messages).toContainEqual({
        role: 'user',
        content: [
          { type: 'input_text', text: IMAGE_HISTORY_NOTE },
          { type: 'input_text', text: 'what does it mean?' },
        ],
      })
    } finally {
      setActiveOperatorBinding(null)
      unsubscribe()
    }
  })
})

describe('conversation listener — auto-compaction trigger (post-submit flow)', () => {
  it('runs compaction after userMessageSubmitted when the projection trips the threshold', async () => {
    const { setActiveOperatorBinding, __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'test',
      nodeId: 0n,
      baseUrl: 'http://op',
      // Tiny window so even a short conversation trips the
      // 80% threshold.
      contextWindow: 200,
      maxOutputTokens: 100,
      outputModalities: [],
      inputModalities: [],
    })

    try {
      const { store, startListening } = buildTestHarness()

      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          // First call is the compaction stream; second call is
          // the assistant turn. Both need to "complete" to drive
          // the listener forward. Use the same stub for both —
          // text deltas + onDone.
          queueMicrotask(() => {
            o.onTextDelta({ itemId: 't', delta: 'rolled-up' })
            o.onDone()
          })
        }),
      )

      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id

        // Seed a long conversation: 4 user turns + 4 assistant
        // turns with chars high enough that the next submit's
        // projection trips the 80% threshold against the 200-token
        // window.
        store.dispatch({
          type: 'conversation/hydrationSucceeded',
          payload: {
            conversations: [
              {
                id: conversationId,
                createdAt: '2026-04-21T00:00:00.000Z',
                updatedAt: '2026-04-21T00:00:00.000Z',
                dirty: false,
                title: null,
                systemPrompt: '',
                developerContext: 'today is the day',
              },
            ],
            messages: [
              ...[0, 1, 2, 3].flatMap((i) => [
                {
                  id: `u${i}`,
                  conversationId,
                  role: 'user' as const,
                  createdAt: `2026-04-21T00:00:0${2 * i + 1}.000Z`,
                  terminalReason: null,
                  dirty: false,
                  items: [
                    {
                      type: 'text' as const,
                      id: `u${i}-t`,
                      text: 'x'.repeat(100),
                      annotations: [],
                    },
                  ],
                  microUsdcCharged: null,
                  proxyCost: null,
                  model: null,
                  usageTokens: null,
                  compactedOut: false,
                  compactionAnchor: false,
                },
                {
                  id: `a${i}`,
                  conversationId,
                  role: 'assistant' as const,
                  createdAt: `2026-04-21T00:00:0${2 * i + 2}.000Z`,
                  terminalReason: 'completed-clean' as const,
                  dirty: false,
                  items: [
                    {
                      type: 'text' as const,
                      id: `a${i}-t`,
                      text: 'y'.repeat(100),
                      annotations: [],
                    },
                  ],
                  microUsdcCharged: null,
                  proxyCost: null,
                  model: null,
                  usageTokens: null,
                  compactedOut: false,
                  compactionAnchor: false,
                },
              ]),
            ],
            currentConversationId: conversationId,
          },
        })

        // Submit a new user message. The listener should detect the
        // threshold trip, dispatch compactionStarted, run the
        // rollup stream, dispatch conversationCompacted, then
        // finally start the assistant turn.
        store.dispatch(userMessageSubmitted({ content: 'fresh follow-up', conversationId }))

        // Wait for both runStream invocations (compaction +
        // assistant) to land.
        await vi.waitFor(() => expect(captures.length).toBeGreaterThanOrEqual(2))

        // First runStream call is the compaction stream — its
        // wire-shape input ends with the SUMMARY_PROMPT
        // (user-role) and does NOT include the just-submitted
        // user message.
        const compactionCall = captures[0]
        const compactionTail = compactionCall.messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join(' ')
        expect(compactionTail).not.toContain('fresh follow-up')

        // After both streams complete, the slice has an anchor
        // and the new pending user message stays uncompacted.
        const final = store.getState().conversation
        const all = Object.values(final.messages.entities).filter(
          (m): m is NonNullable<typeof m> => !!m,
        )
        const anchor = all.find((m) => m.compactionAnchor)
        expect(anchor).toBeDefined()
        const pending = all.find((m) => m.role === 'user' && !m.compactedOut)
        expect(pending).toBeDefined()
        // The just-submitted message must NOT be flagged compactedOut.
        expect(pending?.compactedOut).toBe(false)
        // compactionInProgress flipped back off after the rollup
        // stream completed.
        expect(final.conversations.entities[conversationId]?.compactionInProgress).toBe(false)
      } finally {
        unsubscribe()
      }
    } finally {
      __resetActiveOperatorBindingForTests()
    }
  })
})

// MARK: parallel in-flight conversations
describe('conversation listener — manual-trigger compaction (phase 2)', () => {
  it('runs the rollup with K=2 on manualCompactionRequested and never fires an assistant turn', async () => {
    const { setActiveOperatorBinding, __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'test',
      nodeId: 0n,
      baseUrl: 'http://op',
      contextWindow: 8192,
      maxOutputTokens: 1024,
      outputModalities: [],
      inputModalities: [],
    })

    try {
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => {
            o.onTextDelta({ itemId: 't', delta: 'rolled-up' })
            o.onDone()
          })
        }),
      )

      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id

        // Seed three completed exchanges. K=2 should keep u2/a2
        // intact and roll u0/a0/u1/a1 into the anchor.
        store.dispatch({
          type: 'conversation/hydrationSucceeded',
          payload: {
            conversations: [
              {
                id: conversationId,
                createdAt: '2026-04-21T00:00:00.000Z',
                updatedAt: '2026-04-21T00:00:00.000Z',
                dirty: false,
                title: null,
                systemPrompt: '',
                developerContext: 'today is the day',
              },
            ],
            messages: [0, 1, 2].flatMap((i) => [
              {
                id: `u${i}`,
                conversationId,
                role: 'user' as const,
                createdAt: `2026-04-21T00:00:0${2 * i + 1}.000Z`,
                terminalReason: null,
                dirty: false,
                items: [
                  {
                    type: 'text' as const,
                    id: `u${i}-t`,
                    text: `user-${i}`,
                    annotations: [],
                  },
                ],
                microUsdcCharged: null,
                proxyCost: null,
                model: null,
                usageTokens: null,
                compactedOut: false,
                compactionAnchor: false,
              },
              {
                id: `a${i}`,
                conversationId,
                role: 'assistant' as const,
                createdAt: `2026-04-21T00:00:0${2 * i + 2}.000Z`,
                terminalReason: 'completed-clean' as const,
                dirty: false,
                items: [
                  {
                    type: 'text' as const,
                    id: `a${i}-t`,
                    text: `assistant-${i}`,
                    annotations: [],
                  },
                ],
                microUsdcCharged: null,
                proxyCost: null,
                model: null,
                usageTokens: null,
                compactedOut: false,
                compactionAnchor: false,
              },
            ]),
            currentConversationId: conversationId,
          },
        })

        store.dispatch(manualCompactionRequested({ conversationId }))

        await vi.waitFor(() => expect(captures.length).toBe(1))

        // Exactly one runStream call — the rollup. No follow-up
        // assistant turn fires for the manual path.
        const compactionTail = captures[0].messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join(' ')
        // Summary input contains u0/u1/a0/a1; u2/a2 are the
        // surviving exchange.
        expect(compactionTail).toContain('user-0')
        expect(compactionTail).toContain('user-1')
        expect(compactionTail).not.toContain('user-2')
        expect(compactionTail).not.toContain('assistant-2')

        // Anchor inserted; u0..a1 flipped to compactedOut; u2/a2
        // visible.
        const final = store.getState().conversation
        const all = Object.values(final.messages.entities).filter(
          (m): m is NonNullable<typeof m> => !!m,
        )
        const anchor = all.find((m) => m.compactionAnchor)
        expect(anchor).toBeDefined()
        const compactedIds = all
          .filter((m) => m.compactedOut)
          .map((m) => m.id)
          .sort()
        expect(compactedIds).toEqual(['a0', 'a1', 'u0', 'u1'])
        expect(messageSelectors.selectById(store.getState(), 'u2')?.compactedOut).toBe(false)
        expect(messageSelectors.selectById(store.getState(), 'a2')?.compactedOut).toBe(false)
        expect(final.conversations.entities[conversationId]?.compactionInProgress).toBe(false)

        // Wait a microtask in case any spurious follow-up listener
        // would dispatch an assistant turn — it shouldn't.
        await new Promise((r) => queueMicrotask(() => r(undefined)))
        expect(captures.length).toBe(1)
      } finally {
        unsubscribe()
      }
    } finally {
      __resetActiveOperatorBindingForTests()
    }
  })

  it('degrades to K=1 when a single exchange offers no K=2 cut', async () => {
    const { setActiveOperatorBinding, __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'test',
      nodeId: 0n,
      baseUrl: 'http://op',
      contextWindow: 8192,
      maxOutputTokens: 1024,
      outputModalities: [],
      inputModalities: [],
    })

    try {
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => {
            o.onTextDelta({ itemId: 't', delta: 'rolled-up' })
            o.onDone()
          })
        }),
      )

      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id

        // Single completed exchange — K=2 finds no cut (needs a prior
        // user turn to keep intact), so the effect degrades to K=1 and
        // rolls the whole exchange into the anchor.
        store.dispatch({
          type: 'conversation/hydrationSucceeded',
          payload: {
            conversations: [
              {
                id: conversationId,
                createdAt: '2026-04-21T00:00:00.000Z',
                updatedAt: '2026-04-21T00:00:00.000Z',
                dirty: false,
                title: null,
                systemPrompt: '',
                developerContext: 'today is the day',
              },
            ],
            messages: [
              {
                id: 'u0',
                conversationId,
                role: 'user' as const,
                createdAt: '2026-04-21T00:00:01.000Z',
                terminalReason: null,
                dirty: false,
                items: [{ type: 'text' as const, id: 'u0-t', text: 'user-0', annotations: [] }],
                microUsdcCharged: null,
                proxyCost: null,
                model: null,
                usageTokens: null,
                compactedOut: false,
                compactionAnchor: false,
              },
              {
                id: 'a0',
                conversationId,
                role: 'assistant' as const,
                createdAt: '2026-04-21T00:00:02.000Z',
                terminalReason: 'completed-clean' as const,
                dirty: false,
                items: [
                  { type: 'text' as const, id: 'a0-t', text: 'assistant-0', annotations: [] },
                ],
                microUsdcCharged: null,
                proxyCost: null,
                model: null,
                usageTokens: null,
                compactedOut: false,
                compactionAnchor: false,
              },
            ],
            currentConversationId: conversationId,
          },
        })

        store.dispatch(manualCompactionRequested({ conversationId }))

        // The K=2 attempt bails as no-cut before touching runStream; only the
        // K=1 fallback streams a rollup.
        await vi.waitFor(() => expect(captures.length).toBe(1))
        const compactionTail = captures[0].messages
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join(' ')
        expect(compactionTail).toContain('user-0')

        const all = Object.values(store.getState().conversation.messages.entities).filter(
          (m): m is NonNullable<typeof m> => !!m,
        )
        expect(all.some((m) => m.compactionAnchor)).toBe(true)
        expect(messageSelectors.selectById(store.getState(), 'u0')?.compactedOut).toBe(true)
        expect(messageSelectors.selectById(store.getState(), 'a0')?.compactedOut).toBe(true)
      } finally {
        unsubscribe()
      }
    } finally {
      __resetActiveOperatorBindingForTests()
    }
  })
})

// Pinned behaviour: two conversations can stream concurrently and an
// abort dispatched against one assistant id only tears down that one
// fork. Load-bearing assumptions for parallel in-flight conversations:
//   - Per-conversation `streamingMessageId` lives on the Conversation
//     entity (slice-root singleton retired).
//   - `streamAbortRequested.payload.assistantMessageId` scopes the
//     abort fork's filter so a Stop in conv A doesn't abort conv B.
//   - `createListenerMiddleware`'s default invocation model
//     (concurrent, per-action effect invocations with their own
//     `fork` lifetimes) supports the above without bespoke wiring.
describe('conversation listener — parallel in-flight conversations', () => {
  it('lets two conversations stream concurrently without cross-talk', async () => {
    const { store, startListening } = buildTestHarness()
    const captured: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured.push(o)
      }),
    )
    try {
      const convA = store.dispatch(conversationCreated())
      const idA = (convA as ReturnType<typeof conversationCreated>).payload.id
      const convB = store.dispatch(conversationCreated())
      const idB = (convB as ReturnType<typeof conversationCreated>).payload.id

      store.dispatch(userMessageSubmitted({ content: 'A', conversationId: idA }))
      store.dispatch(userMessageSubmitted({ content: 'B', conversationId: idB }))

      await vi.waitFor(() => expect(captured.length).toBe(2))
      const ids = captured.map((o) => o.conversationId)
      expect(new Set(ids)).toEqual(new Set([idA, idB]))

      const state = store.getState().conversation
      const convAEntity = state.conversations.entities[idA]!
      const convBEntity = state.conversations.entities[idB]!
      expect(convAEntity.streamingMessageId).not.toBeNull()
      expect(convBEntity.streamingMessageId).not.toBeNull()
      expect(convAEntity.streamingMessageId).not.toBe(convBEntity.streamingMessageId)
    } finally {
      unsubscribe()
    }
  })

  it('streamAbortRequested filters by assistantMessageId — abort in A leaves B running', async () => {
    const { store, startListening } = buildTestHarness()
    const captured: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured.push(o)
      }),
    )
    try {
      const convA = store.dispatch(conversationCreated())
      const idA = (convA as ReturnType<typeof conversationCreated>).payload.id
      const convB = store.dispatch(conversationCreated())
      const idB = (convB as ReturnType<typeof conversationCreated>).payload.id

      store.dispatch(userMessageSubmitted({ content: 'A', conversationId: idA }))
      store.dispatch(userMessageSubmitted({ content: 'B', conversationId: idB }))

      await vi.waitFor(() => expect(captured.length).toBe(2))
      const aFork = captured.find((o) => o.conversationId === idA)!
      const bFork = captured.find((o) => o.conversationId === idB)!

      const assistantIdA =
        store.getState().conversation.conversations.entities[idA]?.streamingMessageId
      expect(assistantIdA).toBeDefined()

      store.dispatch(streamAbortRequested({ assistantMessageId: assistantIdA! }))

      await vi.waitFor(() => expect(aFork.signal.aborted).toBe(true))
      // The other conversation's controller must NOT have been aborted
      // by A's stop click — defining behaviour for parallel streams.
      expect(bFork.signal.aborted).toBe(false)

      const after = store.getState().conversation
      expect(after.conversations.entities[idA]?.streamingMessageId).toBeNull()
      // B's entity still names its in-flight assistant id.
      expect(after.conversations.entities[idB]?.streamingMessageId).not.toBeNull()
    } finally {
      unsubscribe()
    }
  })
})

// Edit-vs-generate routing for image-output models. Mirrors ui/'s
// resolveSendMode: attach an image → edit; otherwise generate; an edit-only
// model with no attachment seeds from the most-recent conversation image.
describe('conversation listener — image edit routing', () => {
  const SEED = 'data:image/png;base64,aGk='

  function bindImageModel(factors: { gen: number | null; edit: number | null }): void {
    setActiveOperatorBinding({
      operatorId: 7n,
      modelId: 'flux',
      nodeId: 0n,
      baseUrl: 'http://op.invalid',
      contextWindow: null,
      maxOutputTokens: null,
      outputModalities: ['image'],
      inputModalities: [],
      imageRateMicroUsdc: factors.gen,
      imageEditRateMicroUsdc: factors.edit,
      servesImageGen: (factors.gen ?? 0) > 0,
      servesImageEdit: (factors.edit ?? 0) > 0,
    })
  }

  function newConversation(store: ReturnType<typeof buildTestHarness>['store']): string {
    const conv = store.dispatch(conversationCreated())
    return (conv as ReturnType<typeof conversationCreated>).payload.id
  }

  beforeEach(() => {
    imageSpies.runImageGeneration.mockReset()
    imageSpies.runImageEdit.mockReset()
    imageSpies.runImageGeneration.mockResolvedValue({
      images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,GEN' }],
    })
    imageSpies.runImageEdit.mockResolvedValue({
      images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,EDIT' }],
    })
  })

  it('gen+edit model + attachment → edits the attached image', async () => {
    bindImageModel({ gen: 100000, edit: 200000 })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(
        userMessageSubmitted({
          content: 'make it red',
          attachments: [{ kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED }],
          conversationId,
        }),
      )
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      const opts = imageSpies.runImageEdit.mock.calls[0][0]
      expect(opts.seedDataUrl).toBe(SEED)
      expect(opts.seedMime).toBe('image/png')
      expect(opts.prompt).toBe('make it red')
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('gen+edit model + no attachment → generates', async () => {
    bindImageModel({ gen: 100000, edit: 200000 })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageEdit).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('opens the settlement window on payment and closes it at the settle submit', async () => {
    bindImageModel({ gen: 100000, edit: null })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1))
      const opts = imageSpies.runImageGeneration.mock.calls[0][0]

      vi.useFakeTimers()
      opts.onTicketPaid('img-t1')
      expect(actionLog).toContain('conversation/settlementWindowOpened')
      expect(selectAnySettlementWindowOpen(store.getState())).toBe(true)

      opts.onSettleSubmitted({ ticketId: 'img-t1', txId: 'SETTLETX' })
      expect(actionLog).toContain('conversation/ticketSettleConfirmed')
      expect(selectAnySettlementWindowOpen(store.getState())).toBe(false)

      // A request whose settle never comes: its end starts the 40s bound.
      opts.onTicketPaid('img-t2')
      opts.onRoundEnded('img-t2')
      vi.advanceTimersByTime(39_999)
      expect(actionLog).not.toContain('conversation/settlementWindowAbandoned')
      vi.advanceTimersByTime(1)
      expect(actionLog).toContain('conversation/settlementWindowAbandoned')
      expect(selectAnySettlementWindowOpen(store.getState())).toBe(false)
    } finally {
      store.dispatch(sessionCleared())
      unsubscribe()
      vi.useRealTimers()
    }
  })

  it('edit-only model + no attachment → seeds from the most-recent conversation image', async () => {
    bindImageModel({ gen: null, edit: 200000 })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      // Turn 1: attach an image — edits it, then splices the result
      // ('...,EDIT') into the assistant message.
      store.dispatch(
        userMessageSubmitted({
          content: 'make it red',
          attachments: [{ kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED }],
          conversationId,
        }),
      )
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageEdit.mock.calls[0][0].seedDataUrl).toBe(SEED)
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      // Turn 2: no attachment — seeds from the generated image of turn 1.
      store.dispatch(userMessageSubmitted({ content: 'now bluer', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(2))
      expect(imageSpies.runImageEdit.mock.calls[1][0].seedDataUrl).toBe(
        'data:image/png;base64,EDIT',
      )
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('edit-only model + no image anywhere → fails closed without calling the edit client', async () => {
    bindImageModel({ gen: null, edit: 200000 })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'make it red', conversationId }))
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      expect(imageSpies.runImageEdit).not.toHaveBeenCalled()
      const a = assistant(store)
      expect(a?.terminalReason).toBe('upstream-errored')
      expect(store.getState().conversation.error).not.toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('threads the edit client receipt onto the assistant message (microUsdcCharged)', async () => {
    bindImageModel({ gen: null, edit: 200000 })
    // Invoke the receipt callback the listener wires in, the same way the
    // real client does on a verified X-Zs-Receipt — proves the
    // onReceipt → messageReceiptApplied seam, not just the image splice.
    imageSpies.runImageEdit.mockImplementation(
      async (opts: { onReceipt?: (values: { microUsdcCharged: number }) => void }) => {
        opts.onReceipt?.({ microUsdcCharged: 4242 })
        return {
          images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,EDIT' }],
        }
      },
    )
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(
        userMessageSubmitted({
          content: 'make it red',
          attachments: [{ kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED }],
          conversationId,
        }),
      )
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      expect(assistant(store)?.microUsdcCharged).toBe(4242)
    } finally {
      unsubscribe()
    }
  })
})

describe('conversation listener — lightbox image-edit', () => {
  const SEED = 'data:image/png;base64,c2VlZA=='
  const EDIT_BINDING = {
    operatorId: 42n,
    modelId: 'flux-edit',
    nodeId: 0n,
    baseUrl: 'http://op42.invalid',
    contextWindow: null,
    maxOutputTokens: null,
    outputModalities: ['image'],
    inputModalities: [],
    imageRateMicroUsdc: 100_000,
    servesImageGen: true,
    imageEditRateMicroUsdc: 200_000,
    servesImageEdit: true,
  }

  beforeEach(() => {
    imageSpies.runImageGeneration.mockReset()
    imageSpies.runImageEdit.mockReset()
    imageSpies.runImageEdit.mockResolvedValue({
      images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,EDITED' }],
    })
  })

  it('dispatches runImageEdit with the explicit binding + seed (no auto-mode resolution, no active binding read)', async () => {
    const { __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')
    const { __resetAutoModeMirrorForTests } = await import('../../operators/auto-mode-binding.ts')
    __resetActiveOperatorBindingForTests()
    __resetAutoModeMirrorForTests()

    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(
        imageEditFromLightboxRequested({
          prompt: 'make it nighttime',
          conversationId,
          seed: { id: 'img-1', dataUrl: SEED, mime: 'image/png' },
          binding: EDIT_BINDING,
        }),
      )
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      const opts = imageSpies.runImageEdit.mock.calls[0][0]
      expect(opts.seedDataUrl).toBe(SEED)
      expect(opts.seedMime).toBe('image/png')
      expect(opts.model).toBe('flux-edit')
      expect(opts.prompt).toBe('make it nighttime')
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()

      // Assistant slot was seated with the explicit binding's attribution
      // — never `null`, since we already know the binding at dispatch time.
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      const a = assistant(store)
      expect(a?.model).toEqual({
        operatorId: 42n,
        nodeId: 0n,
        modelId: 'flux-edit',
        rail: 'algorand',
      })
    } finally {
      unsubscribe()
    }
  })

  it('appends the prompt as a text-only user turn (no attachment on the user message)', async () => {
    const { __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')
    const { __resetAutoModeMirrorForTests } = await import('../../operators/auto-mode-binding.ts')
    __resetActiveOperatorBindingForTests()
    __resetAutoModeMirrorForTests()

    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(
        imageEditFromLightboxRequested({
          prompt: 'add a dragon',
          conversationId,
          seed: { id: 'img-1', dataUrl: SEED, mime: 'image/png' },
          binding: EDIT_BINDING,
        }),
      )
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalled())
      const msgs = selectMessagesForCurrentConversation(store.getState())
      const user = msgs.find((m) => m.role === 'user')
      expect(user).toBeDefined()
      // Text-only user turn — no image item attached. (The seed lives on
      // the upstream call, not in the slice.)
      expect(user!.items.filter((it) => it.type === 'image')).toHaveLength(0)
      expect(extractTextContent(user!.items)).toBe('add a dragon')
    } finally {
      unsubscribe()
    }
  })

  // The SDK picks an edit's node itself, so the binding's pin is the only
  // thing keeping the seed and prompt on an attested node.
  it.each([true, false])(
    'routes the edit attested-only when the binding carries the pin (%s)',
    async (requireTee) => {
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          imageEditFromLightboxRequested({
            prompt: 'add a dragon',
            conversationId,
            seed: { id: 'img-1', dataUrl: SEED, mime: 'image/png' },
            binding: { ...EDIT_BINDING, requireTee },
          }),
        )
        await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalled())
        expect(imageSpies.runImageEdit.mock.calls[0][0].requireTee).toBe(requireTee)
      } finally {
        unsubscribe()
      }
    },
  )

  // The picture may show what a connector returned, whichever message holds the
  // call, so the edit carries the whole conversation's taint.
  it('tells the edit whether the chat used connectors', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        queueMicrotask(() => {
          o.onItemOpened({
            item: { type: 'tool_call', id: 'fc_1', name: 'linear__list_issues', arguments: '' },
          })
          o.onDone()
        })
      }),
    )
    const edit = (conversationId: string) =>
      store.dispatch(
        imageEditFromLightboxRequested({
          prompt: 'add a dragon',
          conversationId,
          seed: { id: 'img-1', dataUrl: SEED, mime: 'image/png' },
          binding: EDIT_BINDING,
        }),
      )
    try {
      const conv = store.dispatch(conversationCreated())
      const clean = (conv as ReturnType<typeof conversationCreated>).payload.id
      edit(clean)
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageEdit.mock.calls[0][0].connectorTainted).toBe(false)
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      store.dispatch(userMessageSubmitted({ content: 'my issues?', conversationId: clean }))
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      edit(clean)
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(2))
      expect(imageSpies.runImageEdit.mock.calls[1][0].connectorTainted).toBe(true)
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      // Folded into a summary, the call is off the wire but its results aren't
      // out of the pictures.
      const sent = selectMessagesForCurrentConversation(store.getState())
      store.dispatch(
        conversationCompacted({
          conversationId: clean,
          summary: 'earlier turns',
          supersededMessageIds: sent.map((m) => m.id),
          anchorCreatedAt: new Date().toISOString(),
        }),
      )
      edit(clean)
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(3))
      expect(imageSpies.runImageEdit.mock.calls[2][0].connectorTainted).toBe(true)
    } finally {
      unsubscribe()
      vi.unstubAllEnvs()
    }
  })

  it('says the page was in the background when the edit’s link broke under it', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    imageSpies.runImageEdit.mockImplementation(async () => {
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      throw sdkLinkBreak()
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(
        imageEditFromLightboxRequested({
          prompt: 'add a dragon',
          conversationId,
          seed: { id: 'img-1', dataUrl: SEED, mime: 'image/png' },
          binding: EDIT_BINDING,
        }),
      )
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('transport-broken'))
      expect(store.getState().conversation.error?.code).toBe(BACKGROUND_INTERRUPTION_CODE)
    } finally {
      visibility.mockRestore()
      __resetPageBackgroundForTests()
      unsubscribe()
    }
  })

  // The prompt alone says nothing about a picture: sent as an ordinary turn it
  // would go to the selected text model, or to Auto's guess at the latest one.
  describe('run again', () => {
    const EDITED = 'data:image/png;base64,b2xkZXI='
    const LATEST = 'data:image/png;base64,bGF0ZXN0'

    const message = (over: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role'>) =>
      ({
        conversationId: 'set-below',
        createdAt: '2026-04-20T00:00:00.000Z',
        terminalReason: over.role === 'assistant' ? 'completed-clean' : null,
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
      }) satisfies ChatMessage
    const picture = (id: string, dataUrl: string) =>
      ({ type: 'image', id, mime: 'image/png', dataUrl, source: 'generated' }) as const
    /** Two pictures, so editing the latest one instead shows. */
    const pictures = (over: Partial<ChatMessage> = {}) => [
      message({ id: 'a1', role: 'assistant', items: [picture('img-edited', EDITED)], ...over }),
      message({
        id: 'a2',
        role: 'assistant',
        createdAt: '2026-04-20T00:00:01.000Z',
        items: [picture('img-latest', LATEST)],
      }),
    ]
    const editPrompt = (imageId: string) => [
      message({
        id: 'u3',
        role: 'user',
        createdAt: '2026-04-20T00:00:02.000Z',
        items: [{ type: 'text', id: 't3', text: 'add a dragon', annotations: [] }],
        viewerEdit: { imageId, requireTee: false },
      }),
      message({
        id: 'a3',
        role: 'assistant',
        createdAt: '2026-04-20T00:00:03.000Z',
        terminalReason: 'upstream-errored',
      }),
    ]

    const runText = vi.fn()
    let harness: ReturnType<typeof buildTestHarness>
    let unsubscribe: () => void
    let conversationId: string

    const load = (...messages: ChatMessage[]) =>
      harness.store.dispatch(
        messagesReplacedForConversation({
          conversationId,
          messages: messages.map((m) => ({ ...m, conversationId })),
        }),
      )
    const regenerate = (messageId: string) =>
      harness.store.dispatch(assistantMessageRegenerated({ messageId, conversationId }))
    const last = () => selectMessagesForCurrentConversation(harness.store.getState()).at(-1)!
    const settled = () => vi.waitFor(() => expect(last().terminalReason).not.toBeNull())

    beforeEach(() => {
      runText.mockReset()
      harness = buildTestHarness()
      unsubscribe = registerConversationListeners(harness.startListening, stubRun(runText))
      const conv = harness.store.dispatch(conversationCreated())
      conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      setEditRerunResolver((requireTee) => ({
        ...EDIT_BINDING,
        modelId: 'edits-now',
        requireTee,
      }))
    })
    afterEach(() => {
      unsubscribe()
      setEditRerunResolver(null)
      __resetAutoModeMirrorForTests()
    })

    // An edit held to attested nodes stays held, whatever is selected by then.
    it.each([
      { name: 'Regenerate on one that worked', fails: false, auto: false, requireTee: false },
      { name: 'Retry on one that failed', fails: true, auto: false, requireTee: true },
      { name: 'Retry under Auto', fails: true, auto: true, requireTee: false },
    ])(
      'edits the same picture, where a new edit would go: $name',
      async ({ fails, auto, requireTee }) => {
        const resolveRoute = vi.fn(() => null)
        setAutoModeMirror({ enabled: auto, resolveRoute })
        if (fails) imageSpies.runImageEdit.mockRejectedValueOnce(new Error('busy'))
        load(...pictures())
        harness.store.dispatch(
          imageEditFromLightboxRequested({
            prompt: 'add a dragon',
            conversationId,
            seed: { id: 'img-edited', dataUrl: EDITED, mime: 'image/png' },
            binding: { ...EDIT_BINDING, requireTee },
          }),
        )
        await settled()
        expect(last().terminalReason).toBe(fails ? 'upstream-errored' : 'completed-clean')

        regenerate(last().id)
        await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(2))
        expect(imageSpies.runImageEdit.mock.calls[1][0]).toMatchObject({
          prompt: 'add a dragon',
          seedDataUrl: EDITED,
          seedMime: 'image/png',
          model: 'edits-now',
          requireTee,
        })
        await vi.waitFor(() => expect(last().terminalReason).toBe('completed-clean'))
        expect(harness.store.getState().conversation.error).toBeNull()
        expect(runText).not.toHaveBeenCalled()
        expect(resolveRoute).not.toHaveBeenCalled()
      },
    )

    it('edits the same picture when its prompt is rewritten', async () => {
      load(...pictures(), ...editPrompt('img-edited'))
      harness.store.dispatch(
        userMessageEdited({ messageId: 'u3', conversationId, content: 'add a castle' }),
      )
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageEdit.mock.calls[0][0]).toMatchObject({
        prompt: 'add a castle',
        seedDataUrl: EDITED,
      })
      expect(runText).not.toHaveBeenCalled()
    })

    // Once it has run attested-only it stays so: the pin it ran under is gone
    // when the chat is reopened. A re-run that wasn't held records nothing.
    it.each([true, false])('remembers running under attested-only (%s)', async (held) => {
      setEditRerunResolver((requireTee) => ({ ...EDIT_BINDING, requireTee: requireTee || held }))
      load(...pictures(), ...editPrompt('img-edited'))
      regenerate('a3')
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageEdit.mock.calls[0][0].requireTee).toBe(held)
      expect(messageSelectors.selectById(harness.store.getState(), 'u3')?.viewerEdit).toEqual({
        imageId: 'img-edited',
        requireTee: held,
      })
    })

    it('finds the picture in a turn folded into a summary', async () => {
      load(...pictures({ compactedOut: true }), ...editPrompt('img-edited'))
      regenerate('a3')
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageEdit.mock.calls[0][0].seedDataUrl).toBe(EDITED)
    })

    // Never another picture, and never the prompt on its own.
    it.each([
      ['the picture is gone', 'img-gone', false, /no longer in this chat/],
      ['nothing can edit', 'img-edited', true, /No model your settings allow/],
    ])('sends nothing and says so when %s', async (_label, edits, noEditor, copy) => {
      if (noEditor) setEditRerunResolver(null)
      load(...pictures(), ...editPrompt(edits))
      regenerate('a3')
      await vi.waitFor(() => expect(last().id).not.toBe('u3'))
      await settled()
      expect(last().terminalReason).toBe('upstream-errored')
      expect(harness.store.getState().conversation.error?.copy).toMatch(copy)
      expect(currentStreamingId(harness.store)).toBeNull()
      expect(imageSpies.runImageEdit).not.toHaveBeenCalled()
      expect(runText).not.toHaveBeenCalled()
    })
  })
})

// When auto-mode is enabled, `userMessageSubmitted` should route the prompt
// through the CompositeRouter, resolve the route's representative
// model id against the catalog, and pass the resulting binding into
// runStream as a per-turn override. A `router:decision` journal event
// is recorded for every auto-mode invocation.
describe('auto-mode dispatch', () => {
  it('routes the turn through CompositeRouter and dispatches against the resolved override binding', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')

    // Stub the router module so the test doesn't have to load
    // transformers.js — the listener dynamically imports
    // `../../router/router.ts` so vitest's auto-mock applies.
    const routeFn = vi.fn().mockResolvedValue({
      route: 'text-general',
      confidence: 0.95,
      path: 'heuristic',
      matched: 'auto-mode test',
      durationMs: 1.2,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    const overrideBinding = {
      operatorId: 7n,
      modelId: 'gpt-4o-mini',
      nodeId: 0n,
      baseUrl: 'http://op7.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: [],
      inputModalities: [],
    }
    const resolveRoute = vi.fn().mockReturnValue({
      route: 'text-general',
      binding: overrideBinding,
      exactMatch: true,
      representativeModelId: 'gpt-4o-mini',
    })
    setAutoModeMirror({ enabled: true, resolveRoute })

    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    try {
      const { store, startListening, actionLog } = buildTestHarness()

      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )

      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id

        store.dispatch(
          userMessageSubmitted({
            content: 'tell me a joke',
            conversationId,
          }),
        )

        await vi.waitFor(() => expect(captures.length).toBe(1))

        // Router was consulted with the user's latest prompt + a
        // conversation-state shape (heuristic input).
        expect(routeFn).toHaveBeenCalledTimes(1)
        const [prompt, context] = routeFn.mock.calls[0]
        expect(prompt).toBe('tell me a joke')
        expect(context).toEqual(
          expect.objectContaining({
            hasAttachedImage: false,
            hasRecentGeneratedImage: false,
          }),
        )

        // The override binding (resolved via the auto-mode mirror) is
        // forwarded into runStream so the per-turn dispatch hits the
        // router-picked operator rather than the persisted-pair binding.
        expect(resolveRoute).toHaveBeenCalledWith('text-general')
        expect(captures[0].bindingOverride).toEqual(overrideBinding)

        // Pre-dispatch ordering: the
        // assistantMessageStarted action must precede assistantMessage-
        // ModelAttributed in the action log. The pre-dispatch carries
        // `model: null` so the pending indicator shows immediately;
        // the attribution patch fires once routing resolves.
        const startIdx = actionLog.indexOf('conversation/assistantMessageStarted')
        const attribIdx = actionLog.indexOf('conversation/assistantMessageModelAttributed')
        expect(startIdx).toBeGreaterThanOrEqual(0)
        expect(attribIdx).toBeGreaterThanOrEqual(0)
        expect(startIdx).toBeLessThan(attribIdx)
        // After the stream completes, the assistant message carries
        // the router-resolved model attribution. Find it by scanning
        // conversation messages (streamingMessageId is null post-
        // termination).
        const allMessages = selectMessagesForCurrentConversation(store.getState() as never)
        const assistantMsg = allMessages.find((m) => m.role === 'assistant')
        expect(assistantMsg?.model).toEqual({
          operatorId: 7n,
          nodeId: 0n,
          modelId: 'gpt-4o-mini',
          rail: 'algorand',
        })

        // The journal carries a router:decision breadcrumb that
        // /debug can surface.
        const journal = journalStore.snapshot()
        const routerEvents = journal.filter(
          (e) => e.category === 'router' && e.type === 'router:decision',
        )
        expect(routerEvents).toHaveLength(1)
        expect(routerEvents[0].payload).toEqual(
          expect.objectContaining({
            route: 'text-general',
            path: 'heuristic',
            confidence: 0.95,
            modelId: 'gpt-4o-mini',
            representativeModelId: 'gpt-4o-mini',
            exactMatch: true,
          }),
        )
        expect(routerEvents[0].conversationId).toBe(conversationId)
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
    }
  })

  // The one path that reaches dispatch WITHOUT passing through
  // `resolveDispatchCandidates`. Its fallback exists for "no catalog snapshot to
  // resolve against" and hands the turn to a binding that cleared no gate —
  // harmless for every other restriction, because an empty candidate list is
  // abnormal under those. Under "attested nodes only" an empty list is the
  // ROUTINE outcome and is the gate's own answer, so taking the override anyway
  // sent the prompt to an unattested node by way of the single branch that
  // skips the check. Manual mode cannot reach this: it has no override, so the
  // fallback is already null and fails closed on its own.
  it('never falls back to the auto-mode override when attested-only is on', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')
    const routeFn = vi.fn().mockResolvedValue({
      route: 'text-general',
      confidence: 0.95,
      path: 'heuristic',
      matched: 'auto-mode test',
      durationMs: 1.2,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))
    // The router's pick. Nothing has attested it — it is simply the model the
    // route resolved to.
    setAutoModeMirror({
      enabled: true,
      resolveRoute: vi.fn().mockReturnValue({
        route: 'text-general',
        binding: {
          operatorId: 7n,
          modelId: 'gpt-4o-mini',
          nodeId: 0n,
          baseUrl: 'http://op7.example',
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          outputModalities: [],
          inputModalities: [],
        },
        exactMatch: true,
        representativeModelId: 'gpt-4o-mini',
      }),
    })
    try {
      const { store, startListening } = buildTestHarness()
      setRequireTee(true)
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )
      try {
        dispatchUser(store, 'tell me a joke')
        // NOTHING IS SENT. This asserted `captures[0].bindingOverride`
        // was null, which was the wrong question twice over: it required
        // a stream to have STARTED, and a null override is not a
        // no-destination sentinel on the way down — `getStreamEndpointConfig`
        // does `bindingOverride ?? getActiveOperatorBinding()`, so `null`
        // resolves right back to the module mirror and the prompt went to
        // the selected node with the gate never consulted. The stub never
        // reaches that resolution, so the old assertion passed over the
        // bug it was written to catch.
        await vi.waitFor(() => {
          const msgs = Object.values(store.getState().conversation.messages.entities).filter(
            (m) => m && m.role === 'assistant',
          )
          expect(msgs.length).toBeGreaterThan(0)
          // A terminal, not a silent no-op: an empty attempt list falls
          // straight through the dispatch loop, so "refused" and "hung"
          // are the same shape unless the terminal is asserted.
          expect(msgs[0]!.terminalReason).toBeTruthy()
        })
        expect(captures).toHaveLength(0)
      } finally {
        unsubscribe()
      }
    } finally {
      setRequireTee(false)
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
    }
  })

  // The image twin of the case above, and until it existed the entire
  // `getRequireTee()` arm in `buildImageCandidates` — plus the terminal that
  // speaks its refusal — was dead with respect to the suite: every
  // attested-only test drove the TEXT path. An image turn ships a prompt
  // exactly like a text one, so the gate has to hold on both.
  it('sends no image request when attested-only is on and nothing is attested', async () => {
    const { __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')
    const { store, startListening } = buildTestHarness()
    setRequireTee(true)
    imageSpies.runImageGeneration.mockReset()
    // Resolves, so a candidate list that reached it would dispatch. That is
    // the point: the assertion below has to be about the gate, not about a
    // mock that would have failed anyway.
    imageSpies.runImageGeneration.mockResolvedValue({
      images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,GENERATED' }],
    })
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    // An image-output model with no attestation anywhere — the ordinary
    // fleet case, not a contrived one.
    setActiveOperatorBinding({
      operatorId: 42n,
      modelId: 'flux-1',
      nodeId: 0n,
      baseUrl: 'http://op42.invalid',
      contextWindow: null,
      maxOutputTokens: null,
      outputModalities: ['image'],
      inputModalities: [],
      imageRateMicroUsdc: 100_000,
      servesImageGen: true,
    })
    try {
      dispatchUser(store, 'draw a cat')
      await vi.waitFor(() => {
        const msgs = Object.values(store.getState().conversation.messages.entities).filter(
          (m) => m && m.role === 'assistant',
        )
        expect(msgs.length).toBeGreaterThan(0)
        // Refused, not hung — an empty candidate list otherwise falls
        // straight through `i < candidates.length` and the composer waits
        // on a turn that will never resolve.
        expect(msgs[0]!.terminalReason).toBeTruthy()
      })
      // The load-bearing half: no prompt left the browser, by either route.
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
      expect(captures).toHaveLength(0)
    } finally {
      unsubscribe()
      setRequireTee(false)
      __resetActiveOperatorBindingForTests()
    }
  })

  it('does not invoke the router when auto-mode is disabled (the mirror reports enabled=false)', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')

    const routeFn = vi.fn()
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    setAutoModeMirror({ enabled: false, resolveRoute: () => null })

    // Manual (non-auto) selection: one operator serving the model. The dispatch
    // resolves this single candidate and forwards it as the run's binding — the
    // SAME manual pair, never a router-chosen one (the router isn't consulted at
    // all with auto-mode off).
    setCatalogSnapshot([])
    setActiveOperatorBinding({
      operatorId: 5n,
      modelId: 'manual-model',
      nodeId: 0n,
      baseUrl: 'http://op5.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: [],
      inputModalities: [],
    })

    try {
      const { store, startListening } = buildTestHarness()

      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )

      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(userMessageSubmitted({ content: 'hi', conversationId }))
        await vi.waitFor(() => expect(captures.length).toBe(1))
        // Router was never consulted; the manual selection (op5) is what dispatched
        // — not a router override.
        expect(routeFn).not.toHaveBeenCalled()
        expect(captures[0].bindingOverride?.operatorId).toBe(5n)
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('emits router:catalog-miss when the route has no row in the catalog family and falls back to the persisted-pair binding', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')
    const { setActiveOperatorBinding, __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')

    // Stub the router to classify as image-generation-new — a route
    // that, in a text-only catalog, has no eligible binding to
    // resolve against.
    const routeFn = vi.fn().mockResolvedValue({
      route: 'image-generation-new',
      confidence: 0.92,
      path: 'heuristic',
      matched: 'image-gen-heuristic',
      durationMs: 0.6,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    // Mirror reports auto-mode is on but the catalog has no
    // image-output row → resolveRoute returns null. The listener
    // should fall back to the persisted-pair binding (set via the
    // active-binding module mirror) and emit a catalog-miss event.
    setAutoModeMirror({
      enabled: true,
      resolveRoute: () => null,
    })
    const persistedBinding = {
      operatorId: 9n,
      modelId: 'glm-4.5-flash',
      nodeId: 0n,
      baseUrl: 'http://op9.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: [],
      inputModalities: [],
    }
    // Empty snapshot ⇒ resolveDispatchCandidates returns just the persisted pair,
    // so the single candidate the listener dispatches is that op9 fallback.
    setCatalogSnapshot([])
    setActiveOperatorBinding(persistedBinding)

    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    try {
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )
      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          userMessageSubmitted({
            content: 'draw me a cat',
            conversationId,
          }),
        )
        await vi.waitFor(() => expect(captures.length).toBe(1))

        // Listener fell back to the persisted-pair binding (op9) for dispatch —
        // the router produced no image binding, so the manual pair is what runs.
        expect(captures[0].bindingOverride?.operatorId).toBe(9n)

        // A catalog-miss event is in the journal — the path the
        // tester would inspect at /debug to see why the
        // turn dispatched against a text model.
        const journal = journalStore.snapshot()
        const missEvents = journal.filter(
          (e) => e.category === 'router' && e.type === 'router:catalog-miss',
        )
        expect(missEvents).toHaveLength(1)
        expect(missEvents[0].payload).toEqual(
          expect.objectContaining({
            route: 'image-generation-new',
            path: 'heuristic',
            confidence: 0.92,
          }),
        )
        // No router:decision event fires when the resolver couldn't
        // produce a binding — decision and miss are mutually exclusive.
        const decisionEvents = journal.filter(
          (e) => e.category === 'router' && e.type === 'router:decision',
        )
        expect(decisionEvents).toHaveLength(0)
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
      __resetActiveOperatorBindingForTests()
      setCatalogSnapshot([])
    }
  })

  it('blocks a $0 trial user (freeOnly) image route with an in-thread notice turn instead of dispatching', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')
    const { __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')

    const routeFn = vi.fn().mockResolvedValue({
      route: 'image-generation-new',
      confidence: 0.92,
      path: 'heuristic',
      matched: 'image-gen-heuristic',
      durationMs: 0.6,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    // freeOnly $0 user: the image route has no free model, so resolveRoute
    // returns null and the mirror reports freeOnly → the turn must be blocked
    // with the add-funds error, NOT dispatched against the persisted text pair.
    setAutoModeMirror({
      enabled: true,
      freeOnly: true,
      resolveRoute: () => null,
    })
    setActiveOperatorBinding({
      operatorId: 9n,
      modelId: 'free-text',
      nodeId: 0n,
      baseUrl: 'http://op9.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: [],
      inputModalities: [],
    })
    setCatalogSnapshot([])

    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    try {
      const { store, startListening, actionLog } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )
      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(userMessageSubmitted({ content: 'draw me a cat', conversationId }))

        await vi.waitFor(() => expect(actionLog).toContain('conversation/assistantNoticeApplied'))

        // The turn was NOT dispatched — no runStream, no text answer on the free model.
        expect(captures).toHaveLength(0)
        // No composer error banner — the in-thread notice card is the sole surface.
        expect(store.getState().conversation.error).toBeNull()
        // The pre-seated slot became a purpose-built NOTICE assistant turn: it
        // carries the funds marker + real text (so the wire alternates and a
        // later question isn't coalesced into the blocked prompt), and it
        // terminated clean. The user's prompt stays.
        const msgs = selectMessagesForCurrentConversation(store.getState())
        const assistant = msgs.find((m) => m.role === 'assistant')
        expect(assistant?.notice).toBe('image-funds')
        expect(assistant?.terminalReason).toBe('completed-clean')
        expect(assistant?.items.some((it) => it.type === 'text')).toBe(true)
        expect(msgs.some((m) => m.role === 'user')).toBe(true)
        // A funds-blocked breadcrumb is recorded (distinct from a plain catalog-miss).
        const journal = journalStore.snapshot()
        expect(
          journal.filter((e) => e.category === 'router' && e.type === 'router:funds-blocked'),
        ).toHaveLength(1)
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
      __resetActiveOperatorBindingForTests()
      setCatalogSnapshot([])
    }
  })

  it('dispatches the image-edit surface when the classifier picks image-generation-edit and the resolved binding can edit', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')

    const routeFn = vi.fn().mockResolvedValue({
      route: 'image-generation-edit',
      confidence: 0.94,
      path: 'heuristic',
      matched: 'attached-image-context',
      durationMs: 0.4,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    const editBinding = {
      operatorId: 11n,
      modelId: 'flux-edit',
      nodeId: 0n,
      baseUrl: 'http://op11.example',
      contextWindow: null,
      maxOutputTokens: null,
      outputModalities: ['image'],
      inputModalities: [],
      imageEditRateMicroUsdc: 200_000,
      servesImageEdit: true,
    }
    setAutoModeMirror({
      enabled: true,
      resolveRoute: () => ({
        route: 'image-generation-edit',
        binding: editBinding,
        exactMatch: false,
        representativeModelId: null,
      }),
    })

    try {
      imageSpies.runImageEdit.mockReset()
      imageSpies.runImageEdit.mockImplementation(async () => ({
        images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,OK' }],
      }))
      imageSpies.runImageGeneration.mockReset()
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          userMessageSubmitted({
            content: 'make it more vibrant',
            attachments: [
              {
                kind: 'image' as const,
                id: 'att-1',
                mime: 'image/png',
                dataUrl: 'data:image/png;base64,aGk=',
              },
            ],
            conversationId,
          }),
        )
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
        // The edit surface was hit, not generation.
        expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1)
        expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
    }
  })

  it('fails closed when the classifier picks image-generation-edit but the resolved binding cannot edit', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')

    const routeFn = vi.fn().mockResolvedValue({
      route: 'image-generation-edit',
      confidence: 0.9,
      path: 'heuristic',
      matched: 'attached-image-context',
      durationMs: 0.5,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    // Env-var pinning misconfig: an image-output model that hasn't
    // priced the edit surface gets returned by step-1 exact match.
    // The listener must fail closed rather than silently routing to
    // the generation surface (which would produce a confusing result).
    const genOnlyBinding = {
      operatorId: 12n,
      modelId: 'flux-gen-only',
      nodeId: 0n,
      baseUrl: 'http://op12.example',
      contextWindow: null,
      maxOutputTokens: null,
      outputModalities: ['image'],
      inputModalities: [],
      imageRateMicroUsdc: 200_000,
      servesImageGen: true,
    }
    setAutoModeMirror({
      enabled: true,
      resolveRoute: () => ({
        route: 'image-generation-edit',
        binding: genOnlyBinding,
        exactMatch: true,
        representativeModelId: 'flux-gen-only',
      }),
    })

    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    try {
      imageSpies.runImageEdit.mockReset()
      imageSpies.runImageGeneration.mockReset()
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          userMessageSubmitted({
            content: 'edit this',
            attachments: [
              {
                kind: 'image' as const,
                id: 'att-1',
                mime: 'image/png',
                dataUrl: 'data:image/png;base64,aGk=',
              },
            ],
            conversationId,
          }),
        )
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
        // Neither surface should have been called.
        expect(imageSpies.runImageEdit).not.toHaveBeenCalled()
        expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
        // The turn ended in an upstream-errored state with the
        // capability-mismatch error message.
        const allMessages = selectMessagesForCurrentConversation(store.getState() as never)
        const a = allMessages.find((m) => m.role === 'assistant')
        expect(a?.terminalReason).toBe('upstream-errored')
        // A catalog-miss event with `path: 'capability-mismatch'`
        // surfaces the gap to /debug.
        const missEvents = journalStore
          .snapshot()
          .filter((e) => e.category === 'router' && e.type === 'router:catalog-miss')
        expect(missEvents).toHaveLength(1)
        expect(missEvents[0].payload).toEqual(
          expect.objectContaining({
            path: 'capability-mismatch',
            modelId: 'flux-gen-only',
          }),
        )
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
    }
  })

  it('preserves image-generation-new route on a resolver miss so an edit-only persisted binding fails closed instead of silently editing', async () => {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')
    const { setActiveOperatorBinding, __resetActiveOperatorBindingForTests } =
      await import('../../operators/active-binding.ts')

    const routeFn = vi.fn().mockResolvedValue({
      route: 'image-generation-new',
      confidence: 0.93,
      path: 'heuristic',
      matched: 'image-gen-heuristic',
      durationMs: 0.5,
    })
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: routeFn,
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))

    // No gen-capable model in the catalog → resolveRoute returns null for the
    // new-image route (the tightened family filter excludes an edit-only model).
    setAutoModeMirror({ enabled: true, resolveRoute: () => null })

    // The persisted-pair binding is an edit-only image model (the flux-edit
    // shape): it emits image output and serves edits, but cannot generate.
    // Without the route-preserving fallback the dispatch tree would silently
    // seed an edit from the last image; with it, the preserved new-image route
    // makes the capability check fail closed.
    const editOnlyBinding = {
      operatorId: 15n,
      modelId: 'flux-edit',
      nodeId: 0n,
      baseUrl: 'http://op15.example',
      contextWindow: null,
      maxOutputTokens: null,
      outputModalities: ['image'],
      inputModalities: [],
      imageEditRateMicroUsdc: 200_000,
      servesImageEdit: true,
      servesImageGen: false,
    }
    setCatalogSnapshot([])
    setActiveOperatorBinding(editOnlyBinding)

    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()

    try {
      imageSpies.runImageEdit.mockReset()
      imageSpies.runImageGeneration.mockReset()
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conv = store.dispatch(conversationCreated())
        const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
        store.dispatch(
          userMessageSubmitted({ content: 'make a picture of a castle', conversationId }),
        )
        await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

        // Fail closed: the fresh new-image request is NOT silently edited into
        // the last image, and generation is impossible on this model.
        expect(imageSpies.runImageEdit).not.toHaveBeenCalled()
        expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
        const allMessages = selectMessagesForCurrentConversation(store.getState() as never)
        const a = allMessages.find((m) => m.role === 'assistant')
        expect(a?.terminalReason).toBe('upstream-errored')

        // Two catalog-miss breadcrumbs: the resolver miss (route preserved) and
        // the dispatch-time capability mismatch on the edit-only model.
        const missPayloads = journalStore
          .snapshot()
          .filter((e) => e.category === 'router' && e.type === 'router:catalog-miss')
          .map((e) => e.payload as { path?: string; route?: string; modelId?: string } | undefined)
        expect(
          missPayloads.some((p) => p?.path === 'heuristic' && p?.route === 'image-generation-new'),
        ).toBe(true)
        expect(
          missPayloads.some((p) => p?.path === 'capability-mismatch' && p?.modelId === 'flux-edit'),
        ).toBe(true)
      } finally {
        unsubscribe()
      }
    } finally {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
      __resetActiveOperatorBindingForTests()
      setCatalogSnapshot([])
    }
  })
})

describe('conversation listener — operator failover', () => {
  beforeEach(() => {
    setActiveOperatorBinding(null)
    setCatalogSnapshot([])
    __resetTargetBackoffForTests()
  })

  // Two version-compatible operators serving the same model, with operator 1
  // the selected (active-binding) one. Gives the failover loop a candidate list
  // of length 2. `op1Reachability` lets a test mark the selected operator
  // catalog-down to exercise the reachability-ordering demotion (default 'ok').
  function twoOperatorCatalog(model: string, op1Reachability: Reachability = 'ok'): void {
    const mk = (id: bigint, reachability: Reachability): CatalogRow => ({
      operator: {
        id,
        nodeId: 0n,
        ownerAddr: `O${id}`,
        signingAddr: `S${id}`,
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: `https://op${id}.example`,
      },
      models: [model],
      modelInfos: new Map<string, ModelInfo>([
        [model, { inputModalities: ['text'], outputModalities: ['text'], contextWindow: 128_000 }],
      ]),
      builtinTools: [],
      reachability,
      protoVersion: PROTO_VERSION,
      ephemeralRecipient: 'age1ephemeraltestkey',
      ephemeralExpiry: 9999999999,
      lastResolvedAt: Date.now(),
    })
    setCatalogSnapshot([mk(1n, op1Reachability), mk(2n, 'ok')])
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: model,
      nodeId: 0n,
      baseUrl: 'https://op1.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: ['text'],
      inputModalities: [],
    })
  }

  // The cost line adds the fee of the rail on the message; the node that
  // answered is re-attributed after the start, and must carry it too.
  it('attributes a turn paid on Solana to the node that answered, on Solana', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    setRail('solana', null)
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    let attempt = 0
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        attempt += 1
        const n = attempt
        queueMicrotask(() =>
          n === 1
            ? o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
            : o.onDone(),
        )
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(assistant(store)?.model).toEqual({
        operatorId: 2n,
        nodeId: 0n,
        modelId: 'm1',
        rail: 'solana',
      })
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
      localStorage.clear()
      vi.unstubAllEnvs()
    }
  })

  it('retries the next operator when the first fails before payment, then succeeds (no error surfaced)', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          // Attempt 1 fails BEFORE payment (onPaymentCommitted never fires) with
          // an operator-availability error → retryable. Attempt 2 succeeds.
          if (attempt === 1) {
            o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
          } else {
            o.onDone()
          }
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(2))
      // Selected operator (1) is tried first; failover lands on operator 2.
      expect(captures[0].bindingOverride?.operatorId).toBe(1n)
      expect(captures[1].bindingOverride?.operatorId).toBe(2n)
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      // The first attempt's failure was swallowed by failover — the user sees
      // a clean turn, not an error.
      expect(actionLog).not.toContain(streamErrored.type)
      // The turn is attributed to the operator/node that ANSWERED (operator 2 via
      // failover), not the submit-time selected operator (1). Regression for the
      // (i) hover naming the seed instead of the node that served.
      expect(assistant(store)?.model).toEqual({
        operatorId: 2n,
        nodeId: 0n,
        modelId: 'm1',
        rail: 'algorand',
      })
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // Drives one failover pass where op1 fails pre-payment with `err` and op2
  // serves, then hands back op1's backoff window. The three cases below are the
  // capacity gate's two edges and must be read together: "a 429 records nothing"
  // alone would also pass against a gate that records nothing at all, and "a
  // 5xx records something" alone would pass against a gate that strikes
  // everything.
  async function backoffAfterFailover(err: ZsServerError): Promise<number> {
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          if (attempt === 1) o.onError(err)
          else o.onDone()
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(captures.length).toBe(2)
      return targetBackoffRemainingMs(1, 0)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  }

  // Lower edge — a 429 is the node refusing on load, not failing to serve. It
  // answers its details probe normally the whole time. Striking it would demote
  // a healthy node for 30s AND freeze its catalog row to zero models for 3
  // minutes (the probe cooldown reads this same Map), dropping the model out of
  // the picker for one busy turn. The gate keys on the STATUS, so an uncoded
  // 429 and a code the client has never heard of are covered alongside the four
  // the node emits today.
  it.each([
    ['no_capacity', 'no_capacity'],
    ['payer_slot_cap', 'payer_slot_cap'],
    ['uncoded (null)', null],
    ['uncoded (empty string)', ''],
    ['an unrecognised future code', 'some_future_429'],
  ])('records NO target-backoff strike on a %s 429', async (_label, code) => {
    const remaining = await backoffAfterFailover(
      new ZsServerError({ code, message: 'busy', status: 429 }),
    )
    expect(remaining).toBe(0)
  })

  // Upper edge — weather must still strike, or a sick node is never demoted and
  // never routed around: status 0 (a pre-payment transport failure) is the
  // original reason target backoff exists at all, and a code-less 5xx is a node's
  // own gateway failing when no relay is in the path.
  it.each([0, 500, 502, 503, 504])('still records a strike on a code-less %i', async (status) => {
    const remaining = await backoffAfterFailover(
      new ZsServerError({ code: null, message: 'gateway', status }),
    )
    expect(remaining).toBeGreaterThan(0)
  })

  // Only weather strikes, as in the proxy: a 4xx is the node answering, which
  // fails over but says nothing about whether it is up.
  it.each([400, 401, 402, 403, 404, 451, 499])(
    'records NO strike on a code-less %i refusal',
    async (status) => {
      const remaining = await backoffAfterFailover(
        new ZsServerError({ code: null, message: 'refused', status }),
      )
      expect(remaining).toBe(0)
    },
  )

  // A throw with NO status at all, such as a plain Error, is no weather either,
  // so it fails over without a strike, as an error of no known type does in the
  // proxy.
  it('records NO strike on a failure carrying no status at all', async () => {
    const remaining = await backoffAfterFailover(new Error('boom') as ZsServerError)
    expect(remaining).toBe(0)
  })

  it('records NO strike when the LAST candidate is the busy one', async () => {
    // Every case above fails a non-last candidate, so the gate is only ever
    // evaluated with somewhere left to go. The whole-pool-busy shape is the one
    // that actually reaches a user, and it is where a "only exempt it while we
    // still have a peer" tidy-up would reinstate the 3-minute picker blackout.
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() =>
          o.onError(new ZsServerError({ code: 'no_capacity', message: 'busy', status: 429 })),
        )
      }),
    )
    try {
      dispatchUser(store, 'hi')
      // Both candidates refuse, so the turn ends in an error rather than clean.
      // Wait on the SECOND attempt, not on the terminal: the first candidate's
      // failure settles a terminal reason that a terminal-only wait would race.
      await vi.waitFor(() => expect(captures.length).toBe(2))
      await vi.waitFor(() => expect(store.getState().conversation.error?.code).toBe('no_capacity'))
      expect(targetBackoffRemainingMs(1, 0)).toBe(0)
      expect(targetBackoffRemainingMs(2, 0)).toBe(0)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The connectors attested-only refusal (connectors/guardrails.ts): the CLIENT
  // declined to send a connector-tainted conversation to a node outside an
  // attested node. It never contacted the node, so no strike; and it must
  // fail over, since another candidate may be attested.
  // Judged not attested, or the node's key not checked yet: both are the
  // client's refusal, never the node's fault.
  describe.each(['connector_attested_required', 'connector_attestation_pending'])(
    'the connectors attested-only refusal (%s)',
    (code) => {
      const refusal = () =>
        new ZsServerError({
          code,
          message: 'This conversation used connectors. Start a new conversation to use this node.',
        })

      it('fails over without striking the node it refused', async () => {
        vi.stubEnv('VITE_ZS_CONNECTORS', '1')
        const remaining = await backoffAfterFailover(refusal())
        expect(remaining).toBe(0)
      })

      // No exemption needed: like any status-less refusal it isn't weather, so
      // it never strikes, build flag or not.
      it('is an ordinary status-less refusal without the build flag', async () => {
        vi.stubEnv('VITE_ZS_CONNECTORS', '')
        const remaining = await backoffAfterFailover(refusal())
        expect(remaining).toBe(0)
      })

      it('surfaces its own copy once no candidate is left', async () => {
        vi.stubEnv('VITE_ZS_CONNECTORS', '1')
        twoOperatorCatalog('m1')
        const { store, startListening } = buildTestHarness()
        const captures: RunStreamOptions[] = []
        const unsubscribe = registerConversationListeners(
          startListening,
          stubRun((o) => {
            captures.push(o)
            queueMicrotask(() => o.onError(refusal()))
          }),
        )
        try {
          dispatchUser(store, 'hi')
          await vi.waitFor(() => expect(captures.length).toBe(2))
          await vi.waitFor(() =>
            expect(store.getState().conversation.error).toMatchObject({
              code,
              copy: refusal().message,
            }),
          )
          expect(targetBackoffRemainingMs(1, 0)).toBe(0)
          expect(targetBackoffRemainingMs(2, 0)).toBe(0)
        } finally {
          unsubscribe()
          setActiveOperatorBinding(null)
          setCatalogSnapshot([])
        }
      })

      // Every attempt of a turn is judged on the same history, which is how a
      // failover to another node can still refuse.
      it('hands every attempt the conversation’s connector taint', async () => {
        vi.stubEnv('VITE_ZS_CONNECTORS', '1')
        twoOperatorCatalog('m1')
        const { store, startListening } = buildTestHarness()
        const captures: RunStreamOptions[] = []
        const unsubscribe = registerConversationListeners(
          startListening,
          stubRun((o) => {
            captures.push(o)
            const attempt = captures.length
            queueMicrotask(() => {
              if (attempt === 1) {
                // Turn 1 calls a connector tool and answers.
                o.onItemOpened({
                  item: {
                    type: 'tool_call',
                    id: 'fc_1',
                    name: 'linear__list_issues',
                    arguments: '',
                  },
                })
                o.onDone()
              } else if (attempt === 2) {
                o.onError(refusal())
              } else {
                o.onDone()
              }
            })
          }),
        )
        try {
          const conversationId = dispatchUser(store, 'what is assigned to me?')
          await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
          expect(captures[0].connectorTainted).toBe(false)
          store.dispatch(userMessageSubmitted({ content: 'and after that?', conversationId }))
          await vi.waitFor(() => expect(captures.length).toBe(3))
          expect(captures[1].connectorTainted).toBe(true)
          expect(captures[2].connectorTainted).toBe(true)
        } finally {
          unsubscribe()
          setActiveOperatorBinding(null)
          setCatalogSnapshot([])
        }
      })
    },
  )

  // The chat's chips reach the pipeline only through here: every attempt of a
  // turn carries the conversation's connectors.
  it('hands every attempt the connectors on in the chat', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() =>
          attempt === 1
            ? o.onError(
                new ZsServerError({ code: 'connector_attested_required', message: 'refused' }),
              )
            : o.onDone(),
        )
      }),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(conversationConnectorsSet({ id: conversationId, vendorIds: ['notion'] }))
      store.dispatch(userMessageSubmitted({ content: 'find the page', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(2))
      expect(captures.map((c) => c.activeConnectors)).toEqual([['notion'], ['notion']])
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The history line (guardrails.ts) says earlier connector answers were
  // grounded: only a call that ran counts, where the taint counts any call.
  it('tells the pipeline whether a connector call actually ran earlier', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const turn = captures.length
        queueMicrotask(() => {
          const id = `fc_${turn}`
          o.onItemOpened({
            item: { type: 'tool_call', id, name: 'linear__list_issues', arguments: '' },
          })
          // Turn 1's only call is denied; turn 2's runs.
          if (turn === 1) {
            o.onConnectorCallDecided!({
              seatId: id,
              name: 'linear__list_issues',
              decision: 'denied',
            })
          }
          o.onDone()
        })
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'what is assigned to me?')
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      store.dispatch(userMessageSubmitted({ content: 'and now?', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(2))
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())
      store.dispatch(userMessageSubmitted({ content: 'and after that?', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(3))
      expect(captures.map((c) => [c.connectorTainted, c.connectorHistory])).toEqual([
        [false, false],
        [true, false],
        [true, true],
      ])
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The connector prompts' wiring: where they show, what the chat already
  // trusts, and the two things they record back on the chat.
  it('hands the prompts their message and the chat’s trust, and records what they decide', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(conversationConnectorsSet({ id: conversationId, vendorIds: ['linear'] }))
      store.dispatch(conversationConnectorTrusted({ id: conversationId, vendorId: 'linear' }))
      store.dispatch(userMessageSubmitted({ content: 'find it', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(1))
      const o = captures[0]
      const state = () => store.getState().conversation
      const assistantId = state().conversations.entities[conversationId]!.streamingMessageId
      expect(o.assistantMessageId).toBe(assistantId)
      expect(o.trustedConnectors).toEqual(['linear'])

      o.onConnectorTrustChat!('notion')
      expect(state().conversations.entities[conversationId]!.trustedConnectors).toEqual([
        'linear',
        'notion',
      ])
      o.onConnectorCallRun!({
        itemId: 'fc',
        callId: 'c1',
        name: 'linear__get_issue',
        seatId: 'seat-1',
      })
      o.onConnectorCallDecided!({
        seatId: 'seat-2',
        name: 'linear__list_issues',
        decision: 'not-sent',
      })
      expect(state().messages.entities[assistantId!]!.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'seat-1', name: 'linear__get_issue' }),
          expect.objectContaining({ id: 'seat-2', connectorDecision: 'not-sent' }),
        ]),
      )
      o.onDone()
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('a lock or logout stops open connector prompts', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const { turnStore } = await import('../../connectors/approvals/turn-store.ts')
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const pending = turnStore.ask({
        key: 'm:c',
        messageId: 'm',
        conversationId: 'c',
        callId: 'c',
        itemId: 'c',
        vendor: 'linear',
        tool: 'linear__list_issues',
        args: {},
        stage: 'request',
      })
      store.dispatch(sessionCleared())
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      unsubscribe()
    }
  })

  it('hands none over for a chat with nothing on, or without the flag', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(conversationConnectorsSet({ id: conversationId, vendorIds: ['notion'] }))
      store.dispatch(userMessageSubmitted({ content: 'hi', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(1))
      expect(captures[0].activeConnectors).toEqual([])
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // Compaction flips the connector turn out of the live slice, but its content
  // lives on in the answers after it (and in the anchor summary). The taint
  // must be read from every message, not the slice the wire replays.
  // The local folder's calls before it was renamed `folder__`: a chat from
  // then stays tainted, so web search stays off in it.
  it('counts a local-folder call under its old `notes__` name as taint', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          if (attempt === 1) {
            o.onItemOpened({
              item: { type: 'tool_call', id: 'fc_1', name: 'notes__read', arguments: '' },
            })
          }
          o.onDone()
        })
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'summarise the note')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(captures[0].connectorTainted).toBe(false)
      store.dispatch(userMessageSubmitted({ content: 'and now?', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(2))
      expect(captures[1].connectorTainted).toBe(true)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('keeps the taint once the connector turn is compacted out', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          if (attempt === 1) {
            o.onItemOpened({
              item: { type: 'tool_call', id: 'fc_1', name: 'notion__fetch', arguments: '' },
            })
          }
          o.onDone()
        })
      }),
    )
    try {
      const conversationId = dispatchUser(store, 'summarise the page')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      store.dispatch(
        messagesReplacedForConversation({
          conversationId,
          messages: selectMessagesForCurrentConversation(store.getState()).map((m) => ({
            ...m,
            compactedOut: true,
          })),
        }),
      )
      store.dispatch(userMessageSubmitted({ content: 'and now?', conversationId }))
      await vi.waitFor(() => expect(captures.length).toBe(2))
      expect(captures[1].connectorTainted).toBe(true)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('fails over to the next node when a node rejects our seal', async () => {
    // A pre-payment seal rejection is the node's answer about this attempt, not
    // the request's shape: fail over to op2 rather than surface it or retry op1 —
    // bad_reserve_envelope is deliberately NOT in FAILOVER_TERMINAL_CODES. (The
    // SDK has already re-probed a stale key itself before it reports this.)
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          if (attempt === 1) {
            o.onError(
              new ZsServerError({
                code: 'bad_reserve_envelope',
                message: 'failed to open sealed reserve request',
                status: 400,
              }),
            )
          } else {
            o.onDone()
          }
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(2))
      expect(captures[0].bindingOverride?.operatorId).toBe(1n)
      expect(captures[1].bindingOverride?.operatorId).toBe(2n)
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(actionLog).not.toContain(streamErrored.type)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // A single version-compatible operator serving `model` — the common dev/demo
  // shape: `resolveDispatchCandidates` returns a one-element list, which the
  // dispatch loop once took as a single-attempt fallback with a `null` attempt
  // binding, reading the module mirror instead of the resolved node.
  function oneOperatorCatalog(model: string): void {
    const row: CatalogRow = {
      operator: {
        id: 1n,
        nodeId: 0n,
        ownerAddr: 'O1',
        signingAddr: 'S1',
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: 'https://op1.example',
      },
      models: [model],
      modelInfos: new Map<string, ModelInfo>([
        [model, { inputModalities: ['text'], outputModalities: ['text'], contextWindow: 128_000 }],
      ]),
      builtinTools: [],
      reachability: 'ok',
      protoVersion: PROTO_VERSION,
      ephemeralRecipient: 'age1ephemeraltestkey',
      ephemeralExpiry: 9999999999,
      lastResolvedAt: Date.now(),
    }
    setCatalogSnapshot([row])
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: model,
      nodeId: 0n,
      baseUrl: 'https://op1.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: ['text'],
      inputModalities: [],
    })
  }

  it('dispatches a SINGLE-operator model against its concrete binding', async () => {
    // The lone candidate carries a concrete attempt binding, so the turn is
    // attributed to the node that answers rather than the module mirror's.
    oneOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(captures.length).toBe(1)
      expect(captures[0].bindingOverride?.operatorId).toBe(1n)
      expect(captures[0].bindingOverride?.nodeId).toBe(0n)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('lets a user Stop win over a failover-eligible error that lands after it', async () => {
    // Race guard: the abort fork sets terminalDispatched while the attempt is
    // still in flight. When that attempt then fails before payment with a code
    // that would normally fail over, the loop must neither start a second
    // attempt on op2 nor land a second, upstream-errored terminal + streamErrored
    // over the abort.
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(1))
      // User hits Stop while op1's attempt is still pending.
      abortCurrent(store)
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('user-aborted'))
      // Now op1's attempt fails with a pre-payment refusal that fails over.
      captures[0].onError(
        new ZsServerError({
          code: 'bad_reserve_envelope',
          message: 'failed to open sealed reserve request',
          status: 400,
        }),
      )
      for (let k = 0; k < 25; k++) await Promise.resolve()
      // The abort's terminal was not overwritten, and no error banner was raised.
      expect(assistant(store)?.terminalReason).toBe('user-aborted')
      expect(actionLog).not.toContain(streamErrored.type)
      // The failover did not spin up a second dispatch attempt.
      expect(captures.length).toBe(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  describe('a node mid-restart', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
    afterEach(() => vi.useRealTimers())

    // Answers each attempt with the gap until `answerOn`, then serves.
    function gapThenServe(captures: RunStreamOptions[], answerOn: number) {
      return stubRun((o) => {
        captures.push(o)
        const n = captures.length
        queueMicrotask(() => (n < answerOn ? o.onError(ephemeralGap()) : o.onDone()))
      })
    }

    it('waits it out on the only node, then answers there', async () => {
      oneOperatorCatalog('m1')
      const { store, startListening, actionLog } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(startListening, gapThenServe(captures, 3))
      try {
        dispatchUser(store, 'hi')
        // Not vi.waitFor: under fake timers it advances the clock itself.
        for (let k = 0; k < 50 && captures.length === 0; k++) await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
        expect(captures.length).toBe(1)
        // Nothing is resent before the wait elapses.
        await vi.advanceTimersByTimeAsync(EPHEMERAL_GAP_DELAY_MS - 1)
        expect(captures.length).toBe(1)
        await vi.advanceTimersByTimeAsync(1)
        await vi.waitFor(() => expect(captures.length).toBe(2))
        await vi.advanceTimersByTimeAsync(EPHEMERAL_GAP_DELAY_MS)
        await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
        expect(captures.length).toBe(3)
        expect(captures.map((c) => c.bindingOverride?.operatorId)).toEqual([1n, 1n, 1n])
        expect(actionLog).not.toContain(streamErrored.type)
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })

    it('surfaces the gap once its retries are spent', async () => {
      oneOperatorCatalog('m1')
      const { store, startListening, actionLog } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        gapThenServe(captures, Number.POSITIVE_INFINITY),
      )
      try {
        dispatchUser(store, 'hi')
        for (let k = 1; k <= EPHEMERAL_GAP_RETRIES; k++) {
          await vi.waitFor(() => expect(captures.length).toBe(k))
          await vi.advanceTimersByTimeAsync(EPHEMERAL_GAP_DELAY_MS)
        }
        await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
        expect(captures.length).toBe(EPHEMERAL_GAP_RETRIES + 1)
        expect(store.getState().conversation.error?.code).toBe('forward_secrecy_unavailable')
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })

    // Only the last candidate waits: with another node left, the turn moves on.
    it('fails over at once while another node is left', async () => {
      twoOperatorCatalog('m1')
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(startListening, gapThenServe(captures, 2))
      try {
        dispatchUser(store, 'hi')
        await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
        expect(captures.map((c) => c.bindingOverride?.operatorId)).toEqual([1n, 2n])
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })

    it('lets a user Stop end the wait', async () => {
      oneOperatorCatalog('m1')
      const { store, startListening, actionLog } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        gapThenServe(captures, Number.POSITIVE_INFINITY),
      )
      try {
        dispatchUser(store, 'hi')
        await vi.waitFor(() => expect(captures.length).toBe(1))
        abortCurrent(store)
        await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('user-aborted'))
        await vi.advanceTimersByTimeAsync(EPHEMERAL_GAP_DELAY_MS * (EPHEMERAL_GAP_RETRIES + 1))
        expect(captures.length).toBe(1)
        expect(actionLog).not.toContain(streamErrored.type)
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })

    it('waits it out on an image turn too', async () => {
      setCatalogSnapshot([fundingRow(1n, 'flux-1', undefined, ['image'])])
      selectOp1('flux-1', ['image'])
      imageSpies.runImageGeneration.mockReset()
      imageSpies.runImageGeneration
        .mockRejectedValueOnce(ephemeralGap())
        .mockResolvedValue({ images: [] } as never)
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        dispatchUser(store, 'draw a cat')
        await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1))
        await vi.advanceTimersByTimeAsync(EPHEMERAL_GAP_DELAY_MS)
        await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(2))
      } finally {
        imageSpies.runImageGeneration.mockReset()
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })
  })

  it('attributes the answering NODE within one operator when failover hops siblings', async () => {
    // The live shape: ONE operator (3) running two nodes that serve the same
    // model — node 1 selected/seeded, node 2 the one that ends up answering.
    // Proves the (i) hover follows the node that served (3/2), not the picker's
    // operator-level seed node (3/1).
    const node = (nodeId: bigint): CatalogRow => ({
      operator: {
        id: 3n,
        nodeId,
        ownerAddr: 'O3',
        signingAddr: `S3-${nodeId}`,
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: `https://op3-n${nodeId}.example`,
      },
      models: ['m1'],
      modelInfos: new Map<string, ModelInfo>([
        ['m1', { inputModalities: ['text'], outputModalities: ['text'], contextWindow: 128_000 }],
      ]),
      builtinTools: [],
      reachability: 'ok',
      protoVersion: PROTO_VERSION,
      ephemeralRecipient: 'age1ephemeraltestkey',
      ephemeralExpiry: 9999999999,
      lastResolvedAt: Date.now(),
    })
    setCatalogSnapshot([node(1n), node(2n)])
    setActiveOperatorBinding({
      operatorId: 3n,
      modelId: 'm1',
      nodeId: 1n,
      baseUrl: 'https://op3-n1.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: ['text'],
      inputModalities: [],
    })
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          // Node 3/1 fails pre-payment → failover to its sibling 3/2, which serves.
          if (attempt === 1) {
            o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
          } else {
            o.onDone()
          }
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(2))
      expect(captures[0].bindingOverride?.nodeId).toBe(1n)
      expect(captures[1].bindingOverride?.nodeId).toBe(2n)
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(assistant(store)?.model).toEqual({
        operatorId: 3n,
        nodeId: 2n,
        modelId: 'm1',
        rail: 'algorand',
      })
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('does NOT retry once payment has committed (no double-charge)', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          // Payment commits, THEN the attempt fails — even with a normally
          // retryable code, the loop must treat it as terminal (the user is
          // already charged on operator 1; retrying on 2 would double-charge).
          o.onPaymentCommitted?.()
          o.onError(new ZsServerError({ code: 'rate_limited', message: 'late', status: 429 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      // Exactly one attempt — no failover after payment.
      expect(captures.length).toBe(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('does not retry a terminal-denylist pre-payment error', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          // Pre-payment, but a code in FAILOVER_TERMINAL_CODES → surface it,
          // don't fail over (every operator would reject it identically).
          o.onError(
            new ZsServerError({
              code: 'payment_verification_failed',
              message: 'x',
              status: 402,
            }),
          )
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures.length).toBe(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // Core regression for the bug this change fixes: a down-but-responding
  // operator returns a non-2xx whose code is NOT one of the three the old
  // allowlist permitted. Under the denylist these now fail over to a healthy
  // peer instead of surfacing to the user.
  it.each([
    ['provider_unavailable', 'backend down (503)'],
    ['invalid_reserve', 'malformed / forged reserve from this operator'],
    ['ticket_required', 'reserve refused (non-2xx)'],
    [null, 'generic 5xx with no error.code'],
  ])('fails over on a previously-terminal pre-payment code (%s — %s)', async (code, _label) => {
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          if (attempt === 1) {
            o.onError(new ZsServerError({ code, message: 'down', status: 503 }))
          } else {
            o.onDone()
          }
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(2))
      expect(captures[0].bindingOverride?.operatorId).toBe(1n)
      expect(captures[1].bindingOverride?.operatorId).toBe(2n)
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(actionLog).not.toContain(streamErrored.type)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // A size refusal fails over, as in the proxy: another operator's window may
  // be larger, so the next candidate gets the request.
  it('fails over on context_length_exceeded to a candidate that can serve it', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const first = captures.length === 1
        queueMicrotask(() => {
          if (first) {
            o.onError(
              new ZsServerError({
                code: 'context_length_exceeded',
                message: 'too big',
                status: 400,
              }),
            )
          } else o.onDone()
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(captures.map((c) => c.bindingOverride?.operatorId)).toEqual([1n, 2n])
      expect(store.getState().conversation.error).toBeNull()
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // Once nothing could serve it, the size refusal is what surfaces, ahead of
  // whatever the last candidate said: no wait or retry makes the request fit.
  it('surfaces context_length_exceeded over a later failure once every candidate has failed', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const first = captures.length === 1
        queueMicrotask(() => {
          o.onError(
            first
              ? new ZsServerError({
                  code: 'context_length_exceeded',
                  message: 'too big',
                  status: 400,
                })
              : new ZsServerError({
                  code: 'provider_unavailable',
                  message: 'down',
                  status: 503,
                }),
          )
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(store.getState().conversation.error).not.toBeNull())
      expect(captures).toHaveLength(2)
      expect(store.getState().conversation.error?.code).toBe('context_length_exceeded')
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // But never over an error the user has to see: a later failure after payment
  // (the user was charged, and no earlier refusal describes it), or a terminal
  // code (the request's fault on every peer, like a sign-in or quota notice).
  it.each([
    ['a failure after payment', 'provider_error', true],
    ['a terminal code', 'chat_unauthenticated', false],
  ])('a size refusal does not mask %s', async (_, code, paid) => {
    twoOperatorCatalog('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const first = captures.length === 1
        queueMicrotask(() => {
          if (first) {
            o.onError(
              new ZsServerError({
                code: 'context_length_exceeded',
                message: 'too big',
                status: 400,
              }),
            )
            return
          }
          if (paid) o.onPaymentCommitted?.()
          o.onError(new ZsServerError({ code, message: 'later', status: 401 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(store.getState().conversation.error).not.toBeNull())
      expect(captures).toHaveLength(2)
      expect(store.getState().conversation.error?.code).toBe(code)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it.each([
    ['chat_unauthenticated'],
    ['algorand_payment_failed'],
    // Payer-scoped, contract-enforced: every operator refuses this account
    // identically, so failing over would 403 down the whole candidate list and
    // strike healthy targets in the backoff store.
    ['free_quota_exhausted'],
  ])('does not fail over on the terminal-denylist code %s', async (code) => {
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          o.onError(new ZsServerError({ code, message: 'x', status: 400 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures.length).toBe(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('does NOT fail over after payment even when the code is non-terminal', async () => {
    // The `!paymentCommitted` gate — not the code — blocks failover. Use a
    // now-non-terminal code (provider_error) to prove a post-commit failure
    // still surfaces and does not retry (it would double-charge).
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          o.onPaymentCommitted?.()
          o.onError(new ZsServerError({ code: 'provider_error', message: 'mid', status: 200 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures.length).toBe(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('tries a reachable peer before a catalog-down selected operator', async () => {
    // Selected operator (1) is catalog-'failing'; peer (2) is 'ok'. The
    // reachability post-pass demotes 1, so the FIRST attempt is the reachable
    // peer — no wasted round-trip to the known-down selected op.
    twoOperatorCatalog('m1', 'failing')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBeGreaterThanOrEqual(1))
      expect(captures[0].bindingOverride?.operatorId).toBe(2n)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('surfaces the error after every candidate fails with a retryable pre-payment code', async () => {
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          // Every candidate fails pre-payment with a retryable code. The loop
          // exhausts the list and must surface the *last* attempt's error
          // (the isLast fall-through), not loop forever or swallow it.
          o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      // Both candidates attempted; the failure surfaces once exhausted.
      await vi.waitFor(() => expect(captures.length).toBe(2))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures[0].bindingOverride?.operatorId).toBe(1n)
      expect(captures[1].bindingOverride?.operatorId).toBe(2n)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('re-sweeps the whole candidate list on a code-less gateway 504, then surfaces (proxy parity)', async () => {
    // A code-less 502/503/504 is infrastructure weather (a node/relay gateway,
    // most often mid-restart), NOT a considered refusal — so after exhausting the
    // candidate list the client RE-WALKS it on the shared backoff (up to SWEEPS
    // passes) before surfacing, mirroring the proxy's outer sweep. Contrast the
    // test above: a *coded* 429 rate_limited is a refusal and stops after one pass.
    // Shrink the backoff so the test doesn't wait the real 4s/12s/30s.
    __setDispatchSweepDelayForTests(2)
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          o.onError(new ZsServerError({ code: null, message: '504 Gateway Time-out', status: 504 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      // 2 candidates walked more than once ⇒ the list was re-swept, not surfaced
      // after a single pass (which is what the coded-429 test asserts).
      await vi.waitFor(() => expect(captures.length).toBeGreaterThan(2))
      // Still terminates (bounded by SWEEPS) and surfaces — never loops forever.
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
    } finally {
      __setDispatchSweepDelayForTests(null)
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('surfaces without a re-sweep when the gateway asks for longer than the deadline leaves (proxy parity)', async () => {
    // The same weather, but the gateway said when it will be back: two minutes,
    // past the whole retry deadline. The hint paces the sweeps, so waiting it
    // out isn't possible and the pass surfaces at once, as the proxy's does.
    // Without the hint the 2ms test schedule would re-sweep. Only the FIRST
    // candidate names the wait: the longest hint paces the sweep, not the last.
    __setDispatchSweepDelayForTests(2)
    twoOperatorCatalog('m1')
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const first = captures.length === 1
        queueMicrotask(() => {
          o.onError(
            new ZsServerError({
              code: null,
              message: '503 Service Unavailable',
              status: 503,
              ...(first ? { retryAfterMs: 120_000 } : {}),
            }),
          )
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures).toHaveLength(2)
    } finally {
      __setDispatchSweepDelayForTests(null)
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The signer-funding floor at the listener. `resolveDispatchCandidates`
  // drops an underfunded node on its own; what these pin is the listener's
  // FALLBACK, which exists to hand the turn to the selection when nothing
  // resolved — and would hand it straight to the node the gate just refused.
  // `spendable` undefined = never read. An image-output row also serves image
  // generation at a published rate, so the image route would really dispatch to
  // it: without that, the images-endpoint filter and runImageTurn's own
  // serves-check refuse it first and a funding assertion passes vacuously.
  function fundingRow(
    id: bigint,
    model: string,
    spendable: number | undefined,
    outputModalities: string[] = ['text'],
  ): CatalogRow {
    const image = outputModalities.includes('image')
    return {
      operator: {
        id,
        nodeId: 0n,
        ownerAddr: `O${id}`,
        signingAddr: `S${id}`,
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: `https://op${id}.example`,
      },
      models: [model],
      modelInfos: new Map<string, ModelInfo>([
        [
          model,
          {
            inputModalities: ['text'],
            outputModalities,
            contextWindow: 128_000,
            ...(image ? { servesImageGen: true, imageRateMicroUsdc: 100_000 } : {}),
          },
        ],
      ]),
      builtinTools: [],
      reachability: 'ok',
      protoVersion: PROTO_VERSION,
      ephemeralRecipient: 'age1ephemeraltestkey',
      ephemeralExpiry: 9999999999,
      lastResolvedAt: Date.now(),
      signerSpendableMicroAlgos: spendable,
    }
  }
  function selectOp1(model: string, outputModalities: string[] = ['text']): void {
    const image = outputModalities.includes('image')
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: model,
      nodeId: 0n,
      baseUrl: 'https://op1.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities,
      inputModalities: [],
      ...(image ? { servesImageGen: true, imageRateMicroUsdc: 100_000 } : {}),
    })
  }

  it('routes past an underfunded selected node to a funded peer', async () => {
    setCatalogSnapshot([fundingRow(1n, 'm1', 0), fundingRow(2n, 'm1', 9_000_000)])
    selectOp1('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(captures.map((c) => c.bindingOverride?.operatorId)).toEqual([2n])
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('refuses the turn, naming the funding floor, when only the underfunded selection serves the model', async () => {
    setCatalogSnapshot([fundingRow(1n, 'm1', 0)])
    selectOp1('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      dispatchUser(store, 'hi')
      // Refused, not hung: a terminal is what separates the two.
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBeTruthy())
      // The load-bearing half. A fallback attempt carrying a null binding
      // would resolve back to the module mirror — the broke node — so no
      // stream may have started at all.
      expect(captures).toHaveLength(0)
      expect(store.getState().conversation.error?.copy).toContain('enough ALGO')
      expect(store.getState().conversation.error?.copy).not.toContain(REQUIRE_TEE_SETTING_LABEL)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('sends no image request when only the underfunded selection serves the model', async () => {
    setCatalogSnapshot([fundingRow(1n, 'flux-1', 0, ['image'])])
    selectOp1('flux-1', ['image'])
    imageSpies.runImageGeneration.mockReset()
    // Resolves, and the row and binding both serve image generation at a
    // published rate, so a candidate list that reached the call would
    // dispatch: the not-called assertion below is about the funding gate.
    imageSpies.runImageGeneration.mockResolvedValue({
      images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,GENERATED' }],
    })
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      dispatchUser(store, 'draw a cat')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBeTruthy())
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
      expect(captures).toHaveLength(0)
      expect(store.getState().conversation.error?.copy).toContain('enough ALGO')
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // A balance pass can land between sweeps and empty the re-resolved list.
  // Walking an empty list exits the loop with no terminal — a hang.
  it('surfaces a refusal, not a hang, when a gate empties the list between sweeps', async () => {
    __setDispatchSweepDelayForTests(2)
    setCatalogSnapshot([fundingRow(1n, 'm1', undefined)])
    selectOp1('m1')
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        // The pass lands mid-request: the selection is now known broke.
        setCatalogSnapshot([fundingRow(1n, 'm1', 0)])
        queueMicrotask(() => {
          o.onError(new ZsServerError({ code: null, message: '504 Gateway Time-out', status: 504 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBeTruthy())
      expect(captures).toHaveLength(1)
      expect(store.getState().conversation.error?.copy).toContain('enough ALGO')
    } finally {
      __setDispatchSweepDelayForTests(null)
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The image twin of the case above: its sweep rebuilds its own list, and an
  // empty rebuild there hangs the turn the same way.
  it('surfaces a refusal, not a hang, when a gate empties the image list between sweeps', async () => {
    __setDispatchSweepDelayForTests(2)
    setCatalogSnapshot([fundingRow(1n, 'flux-1', undefined, ['image'])])
    selectOp1('flux-1', ['image'])
    imageSpies.runImageGeneration.mockReset()
    imageSpies.runImageGeneration.mockImplementation(async () => {
      // The pass lands mid-request: the selection is now known broke.
      setCatalogSnapshot([fundingRow(1n, 'flux-1', 0, ['image'])])
      throw new ZsServerError({ code: null, message: '504 Gateway Time-out', status: 504 })
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      dispatchUser(store, 'draw a cat')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBeTruthy())
      expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1)
      expect(store.getState().conversation.error?.copy).toContain('enough ALGO')
    } finally {
      __setDispatchSweepDelayForTests(null)
      imageSpies.runImageGeneration.mockReset()
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The image twin of the hinted-weather case: the gateway's wait outruns the
  // deadline, so the image loop surfaces after one pass instead of re-sweeping.
  // A wait it could honor still re-sweeps, which keeps this from passing on a
  // loop that never re-sweeps at all.
  it.each([
    ['surfaces after one pass when the hint outruns the deadline', 120_000, 1],
    ['re-sweeps on a hint the deadline leaves room for', 1, 4],
  ])('image weather with a Retry-After: %s', async (_, retryAfterMs, calls) => {
    __setDispatchSweepDelayForTests(2)
    setCatalogSnapshot([fundingRow(1n, 'flux-1', undefined, ['image'])])
    selectOp1('flux-1', ['image'])
    imageSpies.runImageGeneration.mockReset()
    imageSpies.runImageGeneration.mockImplementation(async () => {
      throw new ZsServerError({ code: null, message: '503', status: 503, retryAfterMs })
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      dispatchUser(store, 'draw a cat')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBeTruthy())
      expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(calls)
    } finally {
      __setDispatchSweepDelayForTests(null)
      imageSpies.runImageGeneration.mockReset()
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // Under "attested nodes only" the refusal has to name the cause the attested
  // set shows, not infer it from the selection: attested peers that exist but
  // are all broke is a funding problem, and none existing is not.
  describe('with "attested nodes only" on', () => {
    // An attested node: the registry's verdict rides on the row with the
    // recipient it was reached under.
    function teeFundingRow(id: bigint, model: string, spendable: number | undefined): CatalogRow {
      return {
        ...fundingRow(id, model, spendable),
        tee: fakeTeeStatus(),
        ephemeralRecipient: `age1node${id}`,
      }
    }
    async function refusalCopy(snapshot: CatalogRow[]): Promise<string | undefined> {
      setRequireTee(true)
      setCatalogSnapshot(snapshot)
      selectOp1('m1')
      const { store, startListening } = buildTestHarness()
      const captures: RunStreamOptions[] = []
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun((o) => {
          captures.push(o)
          queueMicrotask(() => o.onDone())
        }),
      )
      try {
        dispatchUser(store, 'hi')
        await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBeTruthy())
        expect(captures).toHaveLength(0)
        return store.getState().conversation.error?.copy
      } finally {
        unsubscribe()
        setRequireTee(false)
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    }
    afterEach(() => {
      __resetTeeAttestationForTests()
    })

    it('names the funding floor when every attested peer is broke, though the selection is funded', async () => {
      // The selection (op 1) is funded but unattested; the only attested node
      // serving the model (op 2) can't pay fees.
      const peer = teeFundingRow(2n, 'm1', 0)
      const copy = await refusalCopy([fundingRow(1n, 'm1', 9_000_000), peer])

      expect(copy).toContain('enough ALGO')
      // Names the switch exactly as Settings renders it, so the user can find it.
      expect(copy).toContain(
        `"${REQUIRE_TEE_SETTING_LABEL}" is on in Settings → ${ROUTING_SETTINGS_LABEL}`,
      )
      expect(copy).not.toContain('No attested node currently serves')
    })

    it('blames neither funding nor absence when a funded attested node serves the model but cannot be dispatched to', async () => {
      // A staging node (with staging off) is hard-excluded from dispatch, yet it
      // is attested, funded, and serves the model.
      const base = teeFundingRow(2n, 'm1', 9_000_000)
      const peer: CatalogRow = { ...base, operator: { ...base.operator, staging: 1 } }
      const copy = await refusalCopy([fundingRow(1n, 'm1', 9_000_000), peer])

      expect(copy).toContain('can take this turn right now')
      expect(copy).not.toContain('ALGO')
      expect(copy).not.toContain('No attested node currently serves')
    })

    it('does not claim attested nodes exist when none serve the model, though the selection is broke', async () => {
      const copy = await refusalCopy([fundingRow(1n, 'm1', 0)])

      expect(copy).toContain('No attested node currently serves this model')
      expect(copy).not.toContain('ALGO')
    })

    // A candidate is rebuilt from its catalog row and carries no per-selection
    // pin, so the request's requirement has to come from the selection too.
    it.each([
      ['pinned', true],
      ['not pinned', false],
    ])('asks the SDK for attested nodes when the selection is %s', async (_, pinned) => {
      const row: CatalogRow = {
        ...fundingRow(1n, 'flux-1', 9_000_000, ['image']),
        tee: fakeTeeStatus(),
        ephemeralRecipient: 'age1node1',
      }
      setCatalogSnapshot([row])
      selectOp1('flux-1', ['image'])
      if (pinned) setActiveOperatorBinding({ ...getActiveOperatorBinding()!, requireTee: true })
      imageSpies.runImageGeneration.mockReset()
      imageSpies.runImageGeneration.mockResolvedValue({
        images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,OK' }],
      })
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        dispatchUser(store, 'draw a cat')
        await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1))
        expect(imageSpies.runImageGeneration.mock.calls[0][0].requireTee).toBe(pinned)
      } finally {
        unsubscribe()
        imageSpies.runImageGeneration.mockReset()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })
  })
})

// When a turn was dispatched
// by the auto-mode router, the failover loop cascades past same-model peers into
// the rest of the resolved route's family (next-cheapest-first). Manual mode
// keeps same-model-peers-only behaviour.
describe('conversation listener — auto-mode cross-model failover', () => {
  // op1 serves the selected model 'm1'; op2 serves a different text model 'm2'.
  // Single operator per model, so the same-model peer list collapses to one
  // candidate — the cross-model cascade is what supplies the second candidate.
  function twoModelCatalog(): void {
    const mk = (id: bigint, model: string): CatalogRow => ({
      operator: {
        id,
        nodeId: 0n,
        ownerAddr: `O${id}`,
        signingAddr: `S${id}`,
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: `https://op${id}.example`,
      },
      models: [model],
      modelInfos: new Map<string, ModelInfo>([
        [model, { inputModalities: ['text'], outputModalities: ['text'], contextWindow: 128_000 }],
      ]),
      builtinTools: [],
      reachability: 'ok',
      protoVersion: PROTO_VERSION,
      ephemeralRecipient: 'age1ephemeraltestkey',
      ephemeralExpiry: 9999999999,
      lastResolvedAt: Date.now(),
    })
    setCatalogSnapshot([mk(1n, 'm1'), mk(2n, 'm2')])
  }

  const m1Binding = {
    operatorId: 1n,
    modelId: 'm1',
    nodeId: 0n,
    baseUrl: 'https://op1.example',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    outputModalities: ['text'],
    inputModalities: [],
  }

  // Enable auto-mode: stub the router so the listener resolves route
  // 'text-general' and dispatches against `m1Binding`. Returns the teardown.
  async function enableAutoMode(): Promise<() => void> {
    const { setAutoModeMirror, __resetAutoModeMirrorForTests } =
      await import('../../operators/auto-mode-binding.ts')
    vi.doMock('../../router/router.ts', () => ({
      getCompositeRouter: () => ({
        route: vi.fn().mockResolvedValue({
          route: 'text-general',
          confidence: 0.95,
          path: 'heuristic',
          matched: 'auto',
          durationMs: 1,
        }),
        embedding: { getMetrics: () => ({ workerInitError: null }) },
      }),
    }))
    setAutoModeMirror({
      enabled: true,
      resolveRoute: vi.fn().mockReturnValue({
        route: 'text-general',
        binding: m1Binding,
        exactMatch: false,
        representativeModelId: null,
      }),
    })
    return () => {
      vi.doUnmock('../../router/router.ts')
      __resetAutoModeMirrorForTests()
    }
  }

  beforeEach(() => {
    setActiveOperatorBinding(null)
    setCatalogSnapshot([])
  })

  it('falls through to the next-cheapest family model when the first candidate 429s pre-payment', async () => {
    const teardown = await enableAutoMode()
    twoModelCatalog()
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        const attempt = captures.length
        queueMicrotask(() => {
          if (attempt === 1) {
            o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
          } else {
            o.onDone()
          }
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(2))
      // Attempt 1 is the router-picked model; attempt 2 is a DIFFERENT model
      // reached via the family cascade (the cross-model fall-through).
      expect(captures[0].bindingOverride?.modelId).toBe('m1')
      expect(captures[1].bindingOverride?.modelId).toBe('m2')
      expect(captures[1].bindingOverride?.operatorId).toBe(2n)
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(actionLog).not.toContain(streamErrored.type)
      // Footer attribution reflects the model that actually answered.
      expect(assistant(store)?.model).toEqual({
        operatorId: 2n,
        nodeId: 0n,
        modelId: 'm2',
        rail: 'algorand',
      })
    } finally {
      unsubscribe()
      teardown()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('manual mode does not cascade cross-model', async () => {
    // No auto-mode mirror: the turn dispatches against the persisted-pair binding
    // and the candidate list is same-model peers only → a single candidate here,
    // so a pre-payment 429 surfaces instead of falling over to 'm2'.
    twoModelCatalog()
    setActiveOperatorBinding(m1Binding)
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      // Only the selected model was tried — no cross-model cascade.
      expect(captures.length).toBe(1)
      expect(captures[0].bindingOverride?.modelId).toBe('m1')
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('never retries past onPaymentCommitted, even with family candidates available', async () => {
    const teardown = await enableAutoMode()
    twoModelCatalog()
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          // Payment commits, THEN the stream errors — terminal regardless of code.
          o.onPaymentCommitted?.()
          o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      // No second candidate tried — the family cascade must not fire post-payment.
      expect(captures.length).toBe(1)
    } finally {
      unsubscribe()
      teardown()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('exhausts the family then surfaces the terminal error', async () => {
    const teardown = await enableAutoMode()
    twoModelCatalog()
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          o.onError(new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 }))
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      // Both the selected model and the family fallback are tried, then the last
      // error surfaces.
      await vi.waitFor(() => expect(captures.length).toBe(2))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures[0].bindingOverride?.modelId).toBe('m1')
      expect(captures[1].bindingOverride?.modelId).toBe('m2')
    } finally {
      unsubscribe()
      teardown()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('a non-retryable (terminal) code does not cascade cross-model', async () => {
    const teardown = await enableAutoMode()
    twoModelCatalog()
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          // Terminal denylist code → the loop stops immediately, no fall-through
          // to the family candidate.
          o.onError(
            new ZsServerError({
              code: 'chat_unauthenticated',
              message: 'sign in',
              status: 401,
            }),
          )
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures.length).toBe(1)
      expect(captures[0].bindingOverride?.modelId).toBe('m1')
    } finally {
      unsubscribe()
      teardown()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The family cascade can hold a model with a larger window, so a size
  // refusal falls through to it like any other non-terminal failure.
  it('a size refusal cascades cross-model', async () => {
    const teardown = await enableAutoMode()
    twoModelCatalog()
    const { store, startListening, actionLog } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => {
          o.onError(
            new ZsServerError({
              code: 'context_length_exceeded',
              message: 'too big',
              status: 400,
            }),
          )
        })
      }),
    )
    try {
      dispatchUser(store, 'hi')
      await vi.waitFor(() => expect(captures.length).toBe(2))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(captures.map((c) => c.bindingOverride?.modelId)).toEqual(['m1', 'm2'])
      expect(store.getState().conversation.error?.code).toBe('context_length_exceeded')
    } finally {
      unsubscribe()
      teardown()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })
})

describe('conversation listener — image operator failover', () => {
  const SEED = 'data:image/png;base64,aGk='

  beforeEach(() => {
    setActiveOperatorBinding(null)
    setCatalogSnapshot([])
    __resetTargetBackoffForTests()
    imageSpies.runImageGeneration.mockReset()
    imageSpies.runImageEdit.mockReset()
  })

  // Two version-compatible operators serving the same image model, op1 the
  // selected (active-binding) one — the image analogue of `twoOperatorCatalog`.
  // Per-operator image factors are tunable so a test can null the selected
  // operator's factor and exercise the per-operator factor-miss failover.
  function imageTwoOperatorCatalog(
    f: {
      op1Gen?: number | null
      op2Gen?: number | null
      op1Edit?: number | null
      op2Edit?: number | null
      op2Model?: string
    } = {},
  ): void {
    const o = { op1Gen: 100000, op2Gen: 100000, op1Edit: 200000, op2Edit: 200000, ...f }
    const mk = (
      id: bigint,
      gen: number | null,
      edit: number | null,
      model = 'flux',
    ): CatalogRow => ({
      operator: {
        id,
        nodeId: 0n,
        ownerAddr: `O${id}`,
        signingAddr: `S${id}`,
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: `https://op${id}.example`,
      },
      models: [model],
      modelInfos: new Map<string, ModelInfo>([
        [
          model,
          {
            inputModalities: ['text', 'image'],
            outputModalities: ['image'],
            contextWindow: 128_000,
            imageRateMicroUsdc: gen ?? undefined,
            imageEditRateMicroUsdc: edit ?? undefined,
            servesImageGen: (gen ?? 0) > 0,
            servesImageEdit: (edit ?? 0) > 0,
            // What makes two spellings the same model.
            ...(o.op2Model !== undefined && { weightsDigest: 'sha256:flux' }),
          },
        ],
      ]),
      builtinTools: [],
      reachability: 'ok',
      protoVersion: PROTO_VERSION,
      ephemeralRecipient: 'age1ephemeraltestkey',
      ephemeralExpiry: 9999999999,
      lastResolvedAt: Date.now(),
    })
    setCatalogSnapshot([mk(1n, o.op1Gen, o.op1Edit), mk(2n, o.op2Gen, o.op2Edit, o.op2Model)])
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'flux',
      nodeId: 0n,
      baseUrl: 'https://op1.example',
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      outputModalities: ['image'],
      inputModalities: [],
      imageRateMicroUsdc: o.op1Gen,
      imageEditRateMicroUsdc: o.op1Edit,
      servesImageGen: (o.op1Gen ?? 0) > 0,
      servesImageEdit: (o.op1Edit ?? 0) > 0,
    })
  }

  function newConversation(store: ReturnType<typeof buildTestHarness>['store']): string {
    const conv = store.dispatch(conversationCreated())
    return (conv as ReturnType<typeof conversationCreated>).payload.id
  }

  const okImage = { images: [{ mime: 'image/png' as const, dataUrl: 'data:image/png;base64,OK' }] }

  it('gen: retries the next operator on a pre-payment failure, then succeeds (no error surfaced)', async () => {
    imageTwoOperatorCatalog()
    // Attempt 1 (op1) fails BEFORE payment with a retryable code; attempt 2
    // (op2) succeeds. Drive by the per-candidate expectedOperatorId.
    imageSpies.runImageGeneration.mockImplementation(async (opts) => {
      if (opts.node === '1:0') {
        throw new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 })
      }
      return okImage
    })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(2))
      expect(imageSpies.runImageGeneration.mock.calls[0][0].node).toBe('1:0')
      expect(imageSpies.runImageGeneration.mock.calls[1][0].node).toBe('2:0')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(actionLog).not.toContain(streamErrored.type)
      // Busy is not unhealthy — the image loop has its own copy of the strike
      // gate, and it must reach the same verdict as the text path.
      expect(targetBackoffRemainingMs(1, 0)).toBe(0)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('gen: says the page was in the background when every node’s link broke under it', async () => {
    imageTwoOperatorCatalog()
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    imageSpies.runImageGeneration.mockImplementation(async () => {
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      throw sdkLinkBreak()
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('transport-broken'))
      expect(store.getState().conversation.error?.code).toBe(BACKGROUND_INTERRUPTION_CODE)
    } finally {
      visibility.mockRestore()
      __resetPageBackgroundForTests()
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The image loop's copy of the restart retry, at the two edges the text
  // loop's tests pin: a non-last node fails over at once, and the last one
  // stops after its retries.
  describe('a node mid-restart', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
    afterEach(() => vi.useRealTimers())

    it('fails over at once while another node is left', async () => {
      imageTwoOperatorCatalog()
      imageSpies.runImageGeneration.mockImplementation(async (opts) => {
        if (opts.node === '1:0') throw ephemeralGap()
        return okImage
      })
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conversationId = newConversation(store)
        store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
        await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
        expect(imageSpies.runImageGeneration.mock.calls.map(([o]) => o.node)).toEqual([
          '1:0',
          '2:0',
        ])
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })

    it('surfaces the gap once its retries are spent', async () => {
      imageTwoOperatorCatalog()
      imageSpies.runImageGeneration.mockImplementation(async () => {
        throw ephemeralGap()
      })
      const { store, startListening, actionLog } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conversationId = newConversation(store)
        store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
        // op1 fails over to op2, the last node, which gets its retries.
        for (let k = 2; k <= EPHEMERAL_GAP_RETRIES + 1; k++) {
          await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(k))
          await vi.advanceTimersByTimeAsync(EPHEMERAL_GAP_DELAY_MS)
        }
        await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
        expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(EPHEMERAL_GAP_RETRIES + 2)
        expect(store.getState().conversation.error?.code).toBe('forward_secrecy_unavailable')
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
      }
    })
  })

  // The image loop carries its own copy of the strike gate, so it needs the same
  // two edges the text path pins — including an UNCODED 429. Without that case
  // the two copies agree on every input a test supplies while being different
  // implementations (a code list here, a status there), and the drift is
  // invisible until a node ships a fifth 429 code.
  async function imageBackoffAfterFailover(err: ZsServerError): Promise<number> {
    imageTwoOperatorCatalog()
    imageSpies.runImageGeneration.mockImplementation(async (opts) => {
      if (opts.node === '1:0') throw err
      return okImage
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      return targetBackoffRemainingMs(1, 0)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  }

  // The image twin of the text loop's size surfacing.
  it('gen: surfaces context_length_exceeded over a later failure once every candidate has failed', async () => {
    imageTwoOperatorCatalog()
    imageSpies.runImageGeneration.mockImplementation(async (opts) => {
      throw opts.node === '1:0'
        ? new ZsServerError({ code: 'context_length_exceeded', message: 'too big', status: 400 })
        : new ZsServerError({ code: 'provider_unavailable', message: 'down', status: 503 })
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(store.getState().conversation.error).not.toBeNull())
      expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(2)
      expect(store.getState().conversation.error?.code).toBe('context_length_exceeded')
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it.each([
    ['no_capacity', 'no_capacity'],
    ['uncoded (null)', null],
    ['an unrecognised future code', 'some_future_429'],
  ])('gen: records NO target-backoff strike on a %s 429', async (_label, code) => {
    expect(
      await imageBackoffAfterFailover(new ZsServerError({ code, message: 'busy', status: 429 })),
    ).toBe(0)
  })

  it.each([0, 500, 502, 503, 504])(
    'gen: still records a strike on a code-less %i',
    async (status) => {
      expect(
        await imageBackoffAfterFailover(
          new ZsServerError({ code: null, message: 'gateway', status }),
        ),
      ).toBeGreaterThan(0)
    },
  )

  it.each([400, 401, 402, 403, 404])(
    'gen: records NO strike on a code-less %i refusal',
    async (status) => {
      expect(
        await imageBackoffAfterFailover(
          new ZsServerError({ code: null, message: 'refused', status }),
        ),
      ).toBe(0)
    },
  )

  it('gen: records NO strike on a failure carrying no status at all', async () => {
    expect(await imageBackoffAfterFailover(new Error('boom') as ZsServerError)).toBe(0)
  })

  // An edit can't be pinned, so the SDK picks each attempt's node; the loop
  // still retries, and the message names the node that served it.
  it('edit: retries on a pre-payment failure, then credits the node the SDK reserved with', async () => {
    imageTwoOperatorCatalog()
    let calls = 0
    imageSpies.runImageEdit.mockImplementation(async (opts) => {
      calls += 1
      if (calls === 1) {
        throw new ZsServerError({ code: 'provider_unavailable', message: 'down', status: 503 })
      }
      opts.onReserved?.({ operatorId: 2, nodeId: 0 })
      return okImage
    })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(
        userMessageSubmitted({
          content: 'make it red',
          attachments: [{ kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED }],
          conversationId,
        }),
      )
      await vi.waitFor(() => expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(2))
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(actionLog).not.toContain(streamErrored.type)
      expect(assistant(store)?.model).toEqual({
        operatorId: 2n,
        nodeId: 0n,
        modelId: 'flux',
        rail: 'algorand',
      })
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  // The SDK pools no spellings on the edits endpoint, so the refusal says
  // nothing about nodes serving the model under another id.
  it.each([
    ['one that qualifies', false],
    ['none that does', true],
  ])('edit: after a connector refusal, tries another spelling: %s', async (_label, refuseAll) => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    imageTwoOperatorCatalog({ op2Model: 'bfl/FLUX' })
    imageSpies.runImageEdit.mockImplementation(async (o: { model: string }) => {
      if (refuseAll || o.model === 'flux') {
        throw new ZsServerError({ code: 'connector_attested_required', message: 'refused' })
      }
      return okImage
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(
        userMessageSubmitted({
          content: 'make it red',
          attachments: [{ kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED }],
          conversationId,
        }),
      )
      await vi.waitFor(() => expect(assistant(store)?.terminalReason ?? null).not.toBeNull())
      expect(imageSpies.runImageEdit.mock.calls.map(([o]) => o.model)).toEqual(['flux', 'bfl/FLUX'])
      if (refuseAll) {
        expect(store.getState().conversation.error).toMatchObject({
          code: 'connector_attested_required',
        })
      } else {
        expect(assistant(store)?.terminalReason).toBe('completed-clean')
        expect(store.getState().conversation.error).toBeNull()
      }
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
      vi.unstubAllEnvs()
    }
  })

  // The refusal already covers every node serving this id, so a second
  // candidate for it would only repeat it, waits included.
  it.each(['connector_attested_required', 'connector_attestation_pending'])(
    'edit: doesn’t ask the same nodes again after a connector refusal (%s)',
    async (code) => {
      vi.stubEnv('VITE_ZS_CONNECTORS', '1')
      imageTwoOperatorCatalog()
      imageSpies.runImageEdit.mockImplementation(async () => {
        throw new ZsServerError({ code, message: 'refused by the rule' })
      })
      const { store, startListening } = buildTestHarness()
      const unsubscribe = registerConversationListeners(
        startListening,
        stubRun(() => {}),
      )
      try {
        const conversationId = newConversation(store)
        store.dispatch(
          userMessageSubmitted({
            content: 'make it red',
            attachments: [
              { kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED },
            ],
            conversationId,
          }),
        )
        await vi.waitFor(() =>
          expect(store.getState().conversation.error).toMatchObject({
            code,
            copy: 'refused by the rule',
          }),
        )
        expect(assistant(store)?.terminalReason).toBe('upstream-errored')
        expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1)
        expect(targetBackoffRemainingMs(1, 0)).toBe(0)
      } finally {
        unsubscribe()
        setActiveOperatorBinding(null)
        setCatalogSnapshot([])
        vi.unstubAllEnvs()
      }
    },
  )

  it('edit: clears the backoff of the node the SDK served it from, not the candidate', async () => {
    imageTwoOperatorCatalog()
    recordTargetOutcome(2, 0, false)
    expect(targetBackoffRemainingMs(2, 0)).toBeGreaterThan(0)
    imageSpies.runImageEdit.mockImplementation(async (opts) => {
      opts.onReserved?.({ operatorId: 2, nodeId: 0 })
      return okImage
    })
    const { store, startListening } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(
        userMessageSubmitted({
          content: 'make it red',
          attachments: [{ kind: 'image' as const, id: 'att-1', mime: 'image/png', dataUrl: SEED }],
          conversationId,
        }),
      )
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(imageSpies.runImageEdit).toHaveBeenCalledTimes(1)
      expect(targetBackoffRemainingMs(2, 0)).toBe(0)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('gen: does NOT retry once payment has committed (no double-charge)', async () => {
    imageTwoOperatorCatalog()
    imageSpies.runImageGeneration.mockImplementation(async (opts) => {
      // Payment commits, THEN the attempt fails — terminal even with a
      // retryable code (retrying op2 would double-charge).
      opts.onPaymentCommitted?.()
      throw new ZsServerError({ code: 'rate_limited', message: 'late', status: 429 })
    })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('gen: does not retry a terminal-denylist pre-payment error', async () => {
    imageTwoOperatorCatalog()
    imageSpies.runImageGeneration.mockImplementation(async () => {
      throw new ZsServerError({ code: 'payment_verification_failed', message: 'x', status: 402 })
    })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('gen: a per-operator factor-miss on the selected op fails over to a peer that has it', async () => {
    // op1 (selected) published no gen factor (and no edit factor, so routing
    // resolves to 'gen' rather than the edit path); op2 has the gen factor. The
    // selected op is still tried first (prepended), returns a factor-miss
    // WITHOUT calling the client, then failover lands on op2 — so the client is
    // called exactly once, for op2.
    imageTwoOperatorCatalog({ op1Gen: null, op1Edit: null, op2Gen: 100000 })
    imageSpies.runImageGeneration.mockResolvedValue(okImage)
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(1))
      expect(imageSpies.runImageGeneration.mock.calls[0][0].node).toBe('2:0')
      await vi.waitFor(() => expect(assistant(store)?.terminalReason).toBe('completed-clean'))
      expect(actionLog).not.toContain(streamErrored.type)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('edit: a seed-miss is terminal and never iterates candidates', async () => {
    // Edit-capable on both ops, but no image anywhere in the conversation —
    // seed is conversation-level, identical on every peer, so it must surface
    // immediately without calling any client on any candidate.
    imageTwoOperatorCatalog({ op1Gen: null, op2Gen: null })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'make it red', conversationId }))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(imageSpies.runImageEdit).not.toHaveBeenCalled()
      expect(imageSpies.runImageGeneration).not.toHaveBeenCalled()
      expect(assistant(store)?.terminalReason).toBe('upstream-errored')
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })

  it('gen: surfaces the error after every candidate fails with a retryable pre-payment code', async () => {
    imageTwoOperatorCatalog()
    imageSpies.runImageGeneration.mockImplementation(async () => {
      throw new ZsServerError({ code: 'rate_limited', message: 'busy', status: 429 })
    })
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      const conversationId = newConversation(store)
      store.dispatch(userMessageSubmitted({ content: 'a dragon', conversationId }))
      await vi.waitFor(() => expect(imageSpies.runImageGeneration).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(actionLog).toContain(streamErrored.type))
      expect(imageSpies.runImageGeneration.mock.calls[0][0].node).toBe('1:0')
      expect(imageSpies.runImageGeneration.mock.calls[1][0].node).toBe('2:0')
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
      setCatalogSnapshot([])
    }
  })
})

describe('conversation listener — document:context-fit journal event', () => {
  beforeEach(() => {
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'test',
      nodeId: 0n,
      baseUrl: 'http://op',
      contextWindow: 128_000,
      maxOutputTokens: 1000,
      outputModalities: [],
      inputModalities: [],
    })
  })

  it('emits one document:context-fit event for a turn carrying a document', async () => {
    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id

      store.dispatch(
        userMessageSubmitted({
          content: 'summarize this',
          conversationId,
          attachments: [
            {
              kind: 'document',
              id: 'd1',
              name: 'private-notes.md',
              mime: 'text/markdown',
              text: 'm'.repeat(40),
              bytes: 4096,
            },
          ],
        }),
      )

      await vi.waitFor(() => expect(captures.length).toBe(1))

      const events = journalStore.snapshot().filter((e) => e.type === 'document:context-fit')
      expect(events).toHaveLength(1)
      expect(events[0].category).toBe('document')
      expect(events[0].conversationId).toBe(conversationId)
      expect(events[0].payload).toMatchObject({
        documentCount: 1,
        documents: [{ format: 'md', tokens: 10, bytes: 4096 }],
        documentTokensTotal: 10,
        contextWindow: 128_000,
        gateDecision: 'allow',
        messageId: expect.any(String),
      })
      // No filename / body ever rides along.
      const serialized = JSON.stringify(events[0].payload)
      expect(serialized).not.toContain('private-notes.md')
      expect(serialized).not.toContain('m'.repeat(40))
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
    }
  })

  it('emits no document:context-fit event for a turn without documents', async () => {
    const { journalStore } = await import('../../diagnostics/journal.ts')
    journalStore.clear()
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
        queueMicrotask(() => o.onDone())
      }),
    )
    try {
      const conv = store.dispatch(conversationCreated())
      const conversationId = (conv as ReturnType<typeof conversationCreated>).payload.id
      store.dispatch(userMessageSubmitted({ content: 'just text', conversationId }))

      await vi.waitFor(() => expect(captures.length).toBe(1))

      const events = journalStore.snapshot().filter((e) => e.type === 'document:context-fit')
      expect(events).toHaveLength(0)
    } finally {
      unsubscribe()
      setActiveOperatorBinding(null)
    }
  })
})

describe('settlement-window suppression timeout backstop', () => {
  const openAction = (ticketId: string) => settlementWindowOpened({ ticketId })
  const confirmAction = (ticketId: string) =>
    ticketSettleConfirmed({ conversationId: 'c1', messageId: 'm1', ticketId, txid: 'S' })

  it('abandons a window that never confirms within the bound (poll resumes)', () => {
    vi.useFakeTimers()
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      store.dispatch(openAction('t1'))
      expect(selectAnySettlementWindowOpen(store.getState())).toBe(true)

      // Its round is still streaming as far as the listener knows, so 40s
      // alone doesn't drop it.
      vi.advanceTimersByTime(40_000)
      expect(actionLog).not.toContain('conversation/settlementWindowAbandoned')

      // Never confirmed and never ended: the timer drops the window so the
      // balance poll can resume instead of freezing on the over-debit forever.
      vi.advanceTimersByTime(15 * 60_000)

      expect(actionLog).toContain('conversation/settlementWindowAbandoned')
      expect(selectAnySettlementWindowOpen(store.getState())).toBe(false)
    } finally {
      store.dispatch(sessionCleared())
      unsubscribe()
      vi.useRealTimers()
    }
  })

  it('clears the timer on settle-confirm so no abandon fires later', () => {
    vi.useFakeTimers()
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      store.dispatch(openAction('t1'))
      store.dispatch(confirmAction('t1'))
      expect(selectAnySettlementWindowOpen(store.getState())).toBe(false)

      vi.advanceTimersByTime(120_000)

      expect(actionLog).not.toContain('conversation/settlementWindowAbandoned')
    } finally {
      store.dispatch(sessionCleared())
      unsubscribe()
      vi.useRealTimers()
    }
  })

  it('sessionCleared clears live timers (no stray abandon after logout)', () => {
    vi.useFakeTimers()
    const { store, startListening, actionLog } = buildTestHarness()
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun(() => {}),
    )
    try {
      store.dispatch(openAction('t1'))
      store.dispatch(sessionCleared())
      actionLog.length = 0

      vi.advanceTimersByTime(120_000)

      expect(actionLog).not.toContain('conversation/settlementWindowAbandoned')
    } finally {
      unsubscribe()
      vi.useRealTimers()
    }
  })
})

// A text turn runs through the SDK, which journals the ticket itself: the
// listener only opens the balance-display window on payment and closes it at
// the settle's submit.
describe('settlement window on an SDK text turn', () => {
  async function startTextTurn() {
    const harness = buildTestHarness()
    const settles: Array<ReturnType<typeof ticketSettleConfirmed>['payload']> = []
    const unsubSettle = harness.startListening({
      actionCreator: ticketSettleConfirmed,
      effect: (action) => {
        settles.push(action.payload)
      },
    })
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      harness.startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    const conversationId = dispatchUser(harness.store, 'ping')
    await vi.waitFor(() => expect(captured).toBeDefined())
    const assistantId = assistant(harness.store)!.id
    return {
      ...harness,
      captured,
      settles,
      conversationId,
      assistantId,
      teardown: () => {
        harness.store.dispatch(sessionCleared())
        unsubSettle()
        unsubscribe()
      },
    }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens the window on payment', async () => {
    const t = await startTextTurn()
    try {
      t.captured.onTicketPaid!('t1')
      expect(t.actionLog).toContain('conversation/settlementWindowOpened')
      expect(selectAnySettlementWindowOpen(t.store.getState())).toBe(true)
    } finally {
      t.teardown()
    }
  })

  it('abandons the window when no settle is submitted within 40s of the round’s end', async () => {
    const t = await startTextTurn()
    try {
      vi.useFakeTimers()
      t.captured.onTicketPaid!('t1')
      // A long answer: the window holds while the round streams.
      vi.advanceTimersByTime(10 * 60_000)
      expect(selectAnySettlementWindowOpen(t.store.getState())).toBe(true)
      t.captured.onRoundEnded!('t1')

      vi.advanceTimersByTime(39_999)
      expect(t.actionLog).not.toContain('conversation/settlementWindowAbandoned')

      vi.advanceTimersByTime(1)
      expect(t.actionLog).toContain('conversation/settlementWindowAbandoned')
      expect(selectAnySettlementWindowOpen(t.store.getState())).toBe(false)
    } finally {
      t.teardown()
    }
  })

  it('abandons a window whose round never reports its end after 15 minutes', async () => {
    const t = await startTextTurn()
    try {
      vi.useFakeTimers()
      t.captured.onTicketPaid!('t1')

      vi.advanceTimersByTime(15 * 60_000 - 1)
      expect(t.actionLog).not.toContain('conversation/settlementWindowAbandoned')

      vi.advanceTimersByTime(1)
      expect(t.actionLog).toContain('conversation/settlementWindowAbandoned')
      expect(selectAnySettlementWindowOpen(t.store.getState())).toBe(false)
    } finally {
      t.teardown()
    }
  })

  it('leaves a closed window closed when its round’s end is reported late', async () => {
    const t = await startTextTurn()
    try {
      vi.useFakeTimers()
      t.captured.onTicketPaid!('t1')
      t.captured.onSettleSubmitted!({ ticketId: 't1', txId: 'SETTLETX' })
      t.captured.onRoundEnded!('t1')

      vi.advanceTimersByTime(20 * 60_000)
      expect(t.actionLog).not.toContain('conversation/settlementWindowAbandoned')
    } finally {
      t.teardown()
    }
  })

  it('closes the window and clears its timer at the settle submit', async () => {
    const t = await startTextTurn()
    try {
      vi.useFakeTimers()
      t.captured.onTicketPaid!('t1')
      t.captured.onSettleSubmitted!({ ticketId: 't1', txId: 'SETTLETX' })

      expect(t.settles).toEqual([
        {
          conversationId: t.conversationId,
          messageId: t.assistantId,
          ticketId: 't1',
          txid: 'SETTLETX',
        },
      ])
      expect(selectAnySettlementWindowOpen(t.store.getState())).toBe(false)

      vi.advanceTimersByTime(120_000)
      expect(t.actionLog).not.toContain('conversation/settlementWindowAbandoned')
    } finally {
      t.teardown()
    }
  })
})

describe('conversation listener — tier-3 heuristic docs injection (non-tool models)', () => {
  // A binding whose modelInfo declares (or withholds) tool support. toolUse ===
  // false is the exact non-support signal the injection trigger keys on.
  function bindWithToolUse(toolUse: boolean) {
    setActiveOperatorBinding({
      operatorId: 1n,
      nodeId: 0n,
      modelId: toolUse ? 'tool-model' : 'text-only-model',
      baseUrl: 'http://op',
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      outputModalities: ['text'],
      inputModalities: ['text'],
      modelInfo: {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        toolUse,
      },
    } as ActiveOperatorBinding)
  }

  beforeEach(() => {
    // Default: one retrieved chunk so a triggered turn renders a real block.
    docsSpies.retrieveDocs.mockReset()
    docsSpies.retrieveDocs.mockResolvedValue([
      {
        page: 'Recovery',
        heading: 'Recovery › Restore access',
        url: 'https://docs.zerosignal.ai/for-users/recovery',
        text: 'Restore access with your recovery passkey.',
      },
    ])
    setDocsToolEnabled(true)
  })

  afterEach(() => {
    setActiveOperatorBinding(null)
    setDocsToolEnabled(true)
  })

  const PLATFORM_PROMPT = 'how do I recover my account'
  const CHATTY_PROMPT = 'tell me a joke'
  const DOCS_BLOCK = /<zerosignal_docs_context>/

  function headOf(o: RunStreamOptions): string {
    return typeof o.messages[0].content === 'string' ? o.messages[0].content : ''
  }

  it('injects the docs context block for a non-tool model on a platform question (all-true cell)', async () => {
    bindWithToolUse(false)
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, PLATFORM_PROMPT)
      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(docsSpies.retrieveDocs).toHaveBeenCalledWith(PLATFORM_PROMPT)
      const head = headOf(captured)
      expect(head).toMatch(DOCS_BLOCK)
      // Rendered from the shared block formatter — cites the retrieved page.
      expect(head).toContain('[1] Recovery › Restore access')
      expect(head).toContain('Restore access with your recovery passkey.')
      // Docs context sits after the summary slot — last section, nearest the turn.
      expect(head.indexOf('<zerosignal_platform>')).toBeLessThan(
        head.indexOf('<zerosignal_docs_context>'),
      )
    } finally {
      unsubscribe()
    }
  })

  it('does not inject on a non-platform prompt (heuristic false → no retrieval)', async () => {
    bindWithToolUse(false)
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, CHATTY_PROMPT)
      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(docsSpies.retrieveDocs).not.toHaveBeenCalled()
      expect(headOf(captured)).not.toMatch(DOCS_BLOCK)
    } finally {
      unsubscribe()
    }
  })

  it('does not inject when the docs toggle is off, even on a platform question', async () => {
    bindWithToolUse(false)
    setDocsToolEnabled(false)
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, PLATFORM_PROMPT)
      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(docsSpies.retrieveDocs).not.toHaveBeenCalled()
      expect(headOf(captured)).not.toMatch(DOCS_BLOCK)
    } finally {
      unsubscribe()
    }
  })

  it('never injects for a tool-capable model (it uses the tool instead — no double-serve)', async () => {
    bindWithToolUse(true)
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, PLATFORM_PROMPT)
      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(docsSpies.retrieveDocs).not.toHaveBeenCalled()
      expect(headOf(captured)).not.toMatch(DOCS_BLOCK)
    } finally {
      unsubscribe()
    }
  })

  it('injects nothing when retrieval returns no hits (falls back to base platform section)', async () => {
    bindWithToolUse(false)
    docsSpies.retrieveDocs.mockResolvedValue([])
    const { store, startListening } = buildTestHarness()
    let captured!: RunStreamOptions
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captured = o
      }),
    )
    try {
      dispatchUser(store, PLATFORM_PROMPT)
      await vi.waitFor(() => expect(captured).toBeDefined())
      expect(docsSpies.retrieveDocs).toHaveBeenCalled()
      const head = headOf(captured)
      expect(head).not.toMatch(DOCS_BLOCK)
      // The base platform section still rides.
      expect(head).toMatch(/<zerosignal_platform>/)
    } finally {
      unsubscribe()
    }
  })

  it('is wire-only: the injected block rides the triggered turn and does not replay on the next', async () => {
    bindWithToolUse(false)
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )
    try {
      // Turn 1 triggers injection.
      const conversationId = dispatchUser(store, PLATFORM_PROMPT)
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      expect(headOf(captures[0])).toMatch(DOCS_BLOCK)

      captures[0].onItemOpened({ item: { type: 'text', id: 'm1', text: '', annotations: [] } })
      captures[0].onTextDelta({ itemId: 'm1', delta: 'Here is how recovery works.' })
      captures[0].onItemClosed({ itemId: 'm1' })
      captures[0].onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      // Turn 2 is a non-platform prompt: the turn-1 block must not persist/replay,
      // and no new injection fires. The whole wire body carries no docs block.
      store.dispatch(userMessageSubmitted({ content: CHATTY_PROMPT, conversationId }))
      await vi.waitFor(() => expect(captures).toHaveLength(2))
      const secondBody = captures[1].messages
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n')
      expect(secondBody).not.toMatch(DOCS_BLOCK)
    } finally {
      unsubscribe()
    }
  })

  it('re-injects on regenerate of a platform-question turn (the regenerate path shares the trigger)', async () => {
    bindWithToolUse(false)
    const { store, startListening } = buildTestHarness()
    const captures: RunStreamOptions[] = []
    const unsubscribe = registerConversationListeners(
      startListening,
      stubRun((o) => {
        captures.push(o)
      }),
    )
    try {
      const conversationId = dispatchUser(store, PLATFORM_PROMPT)
      await vi.waitFor(() => expect(captures).toHaveLength(1))
      expect(headOf(captures[0])).toMatch(DOCS_BLOCK)

      captures[0].onItemOpened({ item: { type: 'text', id: 'm1', text: '', annotations: [] } })
      captures[0].onTextDelta({ itemId: 'm1', delta: 'first answer' })
      captures[0].onDone()
      await vi.waitFor(() => expect(currentStreamingId(store)).toBeNull())

      const oldAssistantId = assistant(store)!.id
      store.dispatch(assistantMessageRegenerated({ messageId: oldAssistantId, conversationId }))

      await vi.waitFor(() => expect(captures).toHaveLength(2))
      // The regenerate re-runs the trigger against the unchanged user tail, so
      // the docs grounding rides the second attempt too (no confident-wrong on
      // regenerate). retrieveDocs is called once per send.
      expect(docsSpies.retrieveDocs).toHaveBeenCalledTimes(2)
      expect(headOf(captures[1])).toMatch(DOCS_BLOCK)
    } finally {
      unsubscribe()
    }
  })
})
