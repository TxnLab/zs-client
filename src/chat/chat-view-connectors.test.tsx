/* @vitest-environment jsdom */
// Chat with the connectors build flag on: each withheld state appears once,
// where it applies.
// The harness mirrors chat-view-mobile.test.tsx.
import 'fake-indexeddb/auto'
import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Provider } from 'react-redux'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  outputItemOpened,
  streamTerminated,
  type ConversationState,
} from '../state/conversation/slice'
import { CodecContext } from '../state/provider'
import { turnStore } from '../connectors/approvals/turn-store.ts'
import type { EncryptionCodec } from '../persistence/index'
import type { ChatMessage } from '../state/conversation/slice'
import type { ResponseItem } from '../state/conversation/response-item'
import { serializableCheck } from '../state/serializable.ts'

// Before any import reads it: the chat view picks its connector surfaces from
// the flag when its module loads.
vi.hoisted(() => {
  vi.stubEnv('VITE_ZS_CONNECTORS', '1')
})

// The connectors chunk can still be on its way when a run's first lookup
// arrives: with `suspend` set, its run component waits as a lazy chunk would.
const chunk = vi.hoisted(() => ({ suspend: false }))
vi.mock('../connectors/ui/connector-activity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connectors/ui/connector-activity')>()
  const { createElement } = await import('react')
  return {
    ...actual,
    ConnectorStepRun: (props: Parameters<typeof actual.ConnectorStepRun>[0]) => {
      if (chunk.suspend) throw new Promise(() => {})
      return createElement(actual.ConnectorStepRun, props)
    },
  }
})

// Mocks mirror routes/-chat-routing.test.tsx so the chat-surface tree
// mounts without dragging in the real auth / catalog / operator-details
// chains.
vi.mock('../operators/catalog', () => ({
  useOperatorCatalog: () => ({
    rows: [],
    isLoading: false,
    hasResolvedOnce: true,
    error: null,
  }),
  useSelectedModel: () => ({
    operator: {
      id: 1n,
      ownerAddr: 'A'.padEnd(58, 'A'),
      signingAddr: 'B'.padEnd(58, 'B'),
      signingPubKey: new Uint8Array(32),
      nfdAppId: 0n,
      baseUrl: 'http://op.example',
    },
    modelInfo: { inputModalities: [], outputModalities: ['text'] },
    selectedOperatorId: 1n,
    selectedModelId: 'test-model',
    isStale: false,
    hasResolvedOnce: true,
  }),
  useUniqueModels: () => ({
    rows: [],
    attestedRows: [],
    isLoading: false,
    hasResolvedOnce: true,
    error: null,
  }),
  useSetSelectedModel: () => vi.fn(),
  useAutoMode: () => false,
  useSelectedOperator: () => ({
    record: null,
    selectedId: null,
    isStale: false,
  }),
}))
vi.mock('../operators/sync-active-binding', () => ({
  SyncActiveOperatorBinding: () => null,
}))
vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    ready: true,
    hasWarmRecord: false,
    publicKey: new Uint8Array(32),
    address: 'A'.repeat(58),
    warmStart: vi.fn(),
    coldStart: vi.fn(),
    registerPasskey: vi.fn(),
    clear: vi.fn(),
  }),
}))
vi.mock('../auth/use-logout', () => ({
  useLogout: () => ({ loggingOut: false, logout: vi.fn() }),
}))
vi.mock('../stream/operator-details', () => ({
  modelInfoOffersImageTools: (
    info:
      { imageToolRateMicroUsdc?: number; imageEditToolRateMicroUsdc?: number } | null | undefined,
  ) =>
    !!info &&
    ((info.imageToolRateMicroUsdc ?? 0) > 0 || (info.imageEditToolRateMicroUsdc ?? 0) > 0),
  // The composer's capability cluster derives chips via these dedicated-route
  // predicates; mirror the real logic so the mock module stays complete.
  servesImageGen: (
    c: { servesImageGen?: boolean | null; imageRateMicroUsdc?: number | null } | null | undefined,
  ) => !!c && (c.servesImageGen === true || (c.imageRateMicroUsdc ?? 0) > 0),
  servesImageEdit: (
    c:
      | { servesImageEdit?: boolean | null; imageEditRateMicroUsdc?: number | null }
      | null
      | undefined,
  ) => !!c && (c.servesImageEdit === true || (c.imageEditRateMicroUsdc ?? 0) > 0),
  // Mirror the real image-input capability check (vision OR image-edit;
  // permissive when unknown) — consumed by use-context-projection, which drives
  // the composer's modality notice. The picker's accept list is model-agnostic.
  modelInfoAcceptsImageInput: (
    info:
      | {
          inputModalities?: string[]
          servesImageEdit?: boolean | null
          imageEditRateMicroUsdc?: number | null
        }
      | null
      | undefined,
  ) => {
    if (!info) return true
    if (info.servesImageEdit === true || (info.imageEditRateMicroUsdc ?? 0) > 0) return true
    const mods = info.inputModalities ?? []
    if (mods.length === 0) return true
    return mods.some((m) => typeof m === 'string' && m.toLowerCase() === 'image')
  },
  // Mirror the real functional-capability derivation (`deriveCapabilityChips`
  // consumes it) so the composer's capability cluster resolves as it does live.
  deriveFunctionalCapabilities: (info: Record<string, unknown> | null | undefined) => {
    const caps: Array<{ key: string; label: string }> = []
    const mods = (info?.inputModalities as string[] | undefined) ?? []
    if (mods.some((m) => typeof m === 'string' && m.toLowerCase() === 'image'))
      caps.push({ key: 'vision', label: 'Vision' })
    if (info && (info.servesImageGen === true || ((info.imageRateMicroUsdc as number) ?? 0) > 0))
      caps.push({ key: 'generation', label: 'Generation' })
    if (
      info &&
      (info.servesImageEdit === true || ((info.imageEditRateMicroUsdc as number) ?? 0) > 0)
    )
      caps.push({ key: 'edit', label: 'Edit' })
    if (
      info &&
      (((info.imageToolRateMicroUsdc as number) ?? 0) > 0 ||
        ((info.imageEditToolRateMicroUsdc as number) ?? 0) > 0)
    )
      caps.push({ key: 'image-tools', label: 'Image tools' })
    if ((info?.reasoning as { supported?: boolean } | undefined)?.supported === true)
      caps.push({ key: 'reasoning', label: 'Reasoning' })
    if (info?.toolUse === true) caps.push({ key: 'tools', label: 'Tools' })
    return caps
  },
}))

import { TooltipProvider } from '@/components/ui/tooltip'

import { Chat } from './chat-view'

const mockCodec: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

type Seed = {
  id: string
  role: 'user' | 'assistant' | 'developer'
  items: ResponseItem[]
  terminalReason?: ChatMessage['terminalReason']
  compactedOut?: boolean
  compactionAnchor?: boolean
}

const text = (id: string, t: string): ResponseItem => ({
  type: 'text',
  id,
  text: t,
  annotations: [],
})
const connectorCall = (id: string): ResponseItem => ({
  type: 'tool_call',
  id,
  name: 'linear__list_issues',
  arguments: '',
})

function state(
  messages: Seed[],
  error: ConversationState['error'] = null,
  streamingMessageId: string | null = null,
): ConversationState {
  const conversationId = 'conv-1'
  return {
    conversations: conversationsAdapter.upsertOne(conversationsAdapter.getInitialState(), {
      id: conversationId,
      createdAt: '2026-09-26T00:00:00.000Z',
      updatedAt: '2026-09-26T00:00:00.000Z',
      dirty: false,
      title: null,
      systemPrompt: '',
      developerContext: '',
      pinnedAt: null,
      streamingMessageId,
      onDevicePhase: null,
      reserveConfirmedAt: null,
      compactionInProgress: false,
      completedSinceLastView: false,
    }),
    messages: messagesAdapter.upsertMany(
      messagesAdapter.getInitialState(),
      messages.map((m, i): ChatMessage => ({
        id: m.id,
        conversationId,
        role: m.role,
        items: m.items,
        createdAt: `2026-09-26T00:00:${String(i + 1).padStart(2, '0')}.000Z`,
        terminalReason: m.terminalReason ?? (m.role === 'assistant' ? 'completed-clean' : null),
        dirty: false,
        microUsdcCharged: null,
        cachedInputCount: null,
        proxyCost: null,
        model: null,
        usageTokens: null,
        contextTokens: null,
        contextWindow: null,
        incompleteReason: null,
        compactedOut: m.compactedOut ?? false,
        compactionAnchor: m.compactionAnchor ?? false,
      })),
    ),
    currentConversationId: conversationId,
    hydrationStatus: 'ready',
    error,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

async function mount(seed: ConversationState) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <CodecContext.Provider value={mockCodec}>
            <TooltipProvider>
              <Chat conversationId="conv-1" />
            </TooltipProvider>
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>,
    )
  })
  return store
}

// Every place the refusal is said, leaving out the dev-only error-state
// preview (a devControls panel that echoes whatever error is in the slice).
function refusalCopies(): HTMLElement[] {
  return screen
    .getAllByText(/can only continue on an attested node/)
    .filter((el) => !el.closest('[data-testid="dev-error-state-preview"]'))
}

const REFUSAL = {
  kind: 'user' as const,
  code: 'connector_attested_required',
  copy: 'This chat can only continue on an attested node.',
}

/** A chat that used a connector, then a turn refused while its node's key was unchecked. */
function refusedAfter(items: ResponseItem[], answered: ResponseItem[] = []) {
  return state(
    [
      { id: 'u1', role: 'user', items: [text('t1', 'q')] },
      { id: 'a1', role: 'assistant', items: [connectorCall('c1'), text('t2', 'ENG-1')] },
      { id: 'u2', role: 'user', items },
      { id: 'a2', role: 'assistant', items: answered, terminalReason: 'upstream-errored' },
    ],
    { ...REFUSAL, code: 'connector_attestation_pending' },
  )
}

beforeEach(() => {
  // Again per test: the setup file's beforeEach scrubs it back off.
  vi.stubEnv('VITE_ZS_CONNECTORS', '1')
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  chunk.suspend = false
})

describe('connector withheld states in the chat', () => {
  // 5a: once, between the first turn that ran a connector and the next
  // message, however many followed — a thread event, in every mode.
  it('shows the web-search row once, after the first turn that used a connector', async () => {
    await mount(
      state([
        { id: 'u1', role: 'user', items: [text('t1', 'hi')] },
        { id: 'a1', role: 'assistant', items: [text('t2', 'hello')] },
        { id: 'u2', role: 'user', items: [text('t3', 'my issues?')] },
        { id: 'a2', role: 'assistant', items: [connectorCall('c1'), text('t4', 'ENG-1')] },
        { id: 'u3', role: 'user', items: [text('t5', 'and now?')] },
        { id: 'a3', role: 'assistant', items: [connectorCall('c2'), text('t6', 'ENG-2')] },
      ]),
    )
    const lines = await screen.findAllByTestId('connectors-web-off-line')
    expect(lines).toHaveLength(1)
    expect(lines[0].textContent).toBe(
      'Web search is off from here on: this chat used connectors·New chat',
    )
    // It follows a2's turn, before the next user message.
    const turn = screen.getByText('ENG-1')
    expect(turn.compareDocumentPosition(lines[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(
      lines[0].compareDocumentPosition(screen.getByText('and now?')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  // Compaction folded the connector turn away; the chat is still tainted, so the
  // row stays, after the summary that stands in for the turn.
  it('keeps the web-search row after the summary once the turn is compacted away', async () => {
    await mount(
      state([
        { id: 'u1', role: 'user', items: [text('t1', 'q')], compactedOut: true },
        {
          id: 'a1',
          role: 'assistant',
          items: [connectorCall('c1'), text('t2', 'ENG-1')],
          compactedOut: true,
        },
        {
          id: 'anchor',
          role: 'developer',
          items: [text('t3', 'Summary of earlier turns.')],
          compactionAnchor: true,
        },
        { id: 'u2', role: 'user', items: [text('t4', 'and now?')] },
        { id: 'a2', role: 'assistant', items: [text('t5', 'Done.')] },
      ]),
    )
    const lines = await screen.findAllByTestId('connectors-web-off-line')
    expect(lines).toHaveLength(1)
    expect(
      screen.getByTestId('compaction-anchor').compareDocumentPosition(lines[0]) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      lines[0].compareDocumentPosition(screen.getByText('and now?')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('shows no web-search row in a chat that never used a connector', async () => {
    await mount(
      state([
        { id: 'u1', role: 'user', items: [text('t1', 'hi')] },
        { id: 'a1', role: 'assistant', items: [text('t2', 'hello')] },
        { id: 'u2', role: 'user', items: [text('t3', 'my issues?')] },
        { id: 'a2', role: 'assistant', items: [connectorCall('c1'), text('t4', 'ENG-1')] },
      ]),
    )
    // The tainted chat's row has landed, so the lazy chunk is in: the clean
    // chat below proves the gate, not a slow import.
    await screen.findByTestId('connectors-web-off-line')
    cleanup()
    await mount(
      state([
        { id: 'u1', role: 'user', items: [text('t1', 'hi')] },
        { id: 'a1', role: 'assistant', items: [text('t2', 'hello')] },
      ]),
    )
    await screen.findByText('hello')
    expect(screen.queryByTestId('connectors-web-off-line')).toBeNull()
  })

  // Under a streaming answer the row would read as part of it; it waits for the
  // turn's footer, then lands without remounting the turn.
  it('holds the web-search row back until that turn finishes', async () => {
    const store = await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'my issues?')] },
          {
            id: 'a1',
            role: 'assistant',
            items: [connectorCall('c1'), text('t2', 'ENG-1')],
            terminalReason: null,
          },
        ],
        null,
        'a1',
      ),
    )
    const turn = (await screen.findByText('ENG-1')).closest('section') as HTMLElement
    expect(screen.queryByTestId('connectors-web-off-line')).toBeNull()
    act(() => {
      store.dispatch(streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    })
    const line = await screen.findByTestId('connectors-web-off-line')
    expect(turn.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The same turn element: it wasn't remounted when the row arrived.
    expect(screen.getByText('ENG-1').closest('section')).toBe(turn)
  })

  // 5d, before a turn was seated: the card replaces the error tile.
  it('shows the tainted refusal once, as a card with no Retry', async () => {
    await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'q')] },
          { id: 'a1', role: 'assistant', items: [connectorCall('c1'), text('t2', 'ENG-1')] },
          { id: 'u2', role: 'user', items: [text('t3', 'draft an update')] },
        ],
        REFUSAL,
      ),
    )
    const cards = await screen.findAllByTestId('connector-refusal-card')
    expect(cards).toHaveLength(1)
    expect(refusalCopies()).toHaveLength(1)
    expect(screen.queryByTestId('inline-error-tile')).toBeNull()
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
  })

  // 5d, on a seated failed turn: no footer copy of the refusal, no Retry.
  it('shows the refusal once on a seated failed turn too, with no Retry', async () => {
    await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'q')] },
          { id: 'a1', role: 'assistant', items: [connectorCall('c1'), text('t2', 'ENG-1')] },
          { id: 'u2', role: 'user', items: [text('t3', 'draft an update')] },
          { id: 'a2', role: 'assistant', items: [], terminalReason: 'transport-broken' },
        ],
        REFUSAL,
      ),
    )
    expect(await screen.findAllByTestId('connector-refusal-card')).toHaveLength(1)
    expect(refusalCopies()).toHaveLength(1)
    expect(screen.queryByTestId('message-retry')).toBeNull()
    // The refused turn itself is gone: no second, generic error above the card.
    expect(screen.queryByText('The model returned an error.')).toBeNull()
  })

  // The node's key hadn't been checked yet (a rotation): the same node passes in
  // a moment, so this card leads with Try again, which re-runs the turn.
  it('offers Try again on the pending refusal, and says the key wasn’t checked yet', async () => {
    const store = await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'q')] },
          { id: 'a1', role: 'assistant', items: [connectorCall('c1'), text('t2', 'ENG-1')] },
          { id: 'u2', role: 'user', items: [text('t3', 'draft an update')] },
        ],
        {
          kind: 'user' as const,
          code: 'connector_attestation_pending',
          copy: 'This chat can only continue on an attested node.',
        },
      ),
    )
    const card = (await screen.findAllByTestId('connector-refusal-card'))[0]
    expect(card.textContent).toContain("this node's key hasn't been checked yet")
    expect(card.textContent).not.toContain("isn't attested")
    expect(card.textContent).toContain('Nothing was sent or charged.')
    expect(screen.queryByTestId('inline-error-tile')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('connector-refusal-retry'))
    })
    expect(store.getState().conversation.error).toBeNull()
  })

  // How a refused turn is really left: seated, empty and failed. The retry has
  // to replace it, or nothing re-runs.
  it('replaces the seated refused turn on Try again', async () => {
    const store = await mount(refusedAfter([text('t3', 'draft an update')]))
    await screen.findAllByTestId('connector-refusal-card')
    await act(async () => {
      fireEvent.click(screen.getByTestId('connector-refusal-retry'))
    })
    expect(store.getState().conversation.error).toBeNull()
    expect(store.getState().conversation.messages.ids).toEqual(['u1', 'a1', 'u2'])
  })

  // An edit from the image viewer keeps its picture nowhere, so a retry would
  // send its prompt as an ordinary message.
  it('offers no Try again on a turn its messages can’t re-run', async () => {
    const seed = refusedAfter([text('t3', 'make it red')])
    await mount({ ...seed, error: { ...seed.error!, cantRerun: true } })
    await screen.findAllByTestId('connector-refusal-card')
    expect(screen.queryByTestId('connector-refusal-retry')).toBeNull()
    expect(screen.getByTestId('connector-refusal-continue')).toBeTruthy()
  })

  // The seal gate can refuse a later round, once the round that ran a lookup
  // has been paid.
  it.each([
    ['nothing', [], 'Nothing was sent or charged.'],
    ['nothing more', [connectorCall('c2')], 'Nothing more was sent or charged.'],
  ])('says %s was charged, by what the refused turn holds', async (_label, answered, charge) => {
    await mount(refusedAfter([text('t3', 'draft an update')], answered))
    const card = (await screen.findAllByTestId('connector-refusal-card'))[0]
    expect(card.textContent).toContain(`${charge} Try again in a moment.`)
  })

  it('offers no Try again on the judged refusal', async () => {
    await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'q')] },
          { id: 'a1', role: 'assistant', items: [connectorCall('c1'), text('t2', 'ENG-1')] },
          { id: 'u2', role: 'user', items: [text('t3', 'draft an update')] },
        ],
        REFUSAL,
      ),
    )
    await screen.findAllByTestId('connector-refusal-card')
    expect(screen.queryByTestId('connector-refusal-retry')).toBeNull()
  })

  // A prompt can open before its call is seated; its card then stands at the
  // end of the turn, and the pending row steps aside while the model waits on
  // the user.
  it('shows an unseated round’s prompt at the end of the turn, in place of the pending row', async () => {
    try {
      turnStore
        .ask({
          key: 'a1:c1',
          messageId: 'a1',
          conversationId: 'conv-1',
          callId: 'c1',
          itemId: 'fc_unseated',
          vendor: 'linear',
          stage: 'request',
          tool: 'linear__list_issues',
          args: { query: 'launch' },
        })
        .catch(() => {})
      await mount(
        state(
          [
            { id: 'u1', role: 'user', items: [text('t1', 'my issues?')] },
            { id: 'a1', role: 'assistant', items: [], terminalReason: null },
          ],
          null,
          'a1',
        ),
      )
      expect(await screen.findByTestId('connector-prompt-tail')).toBeTruthy()
      expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
    } finally {
      act(() => turnStore.reset())
    }
  })

  // With no prompt open there's no tail to mount, so a plain send never needs
  // the connectors chunk, and before the first output the pending row is the
  // only sign of life.
  it('shows the pending row before a connectors-build turn has any output', async () => {
    await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'my issues?')] },
          { id: 'a1', role: 'assistant', items: [], terminalReason: null },
        ],
        null,
        'a1',
      ),
    )
    expect(await screen.findByTestId('assistant-pending-indicator')).toBeTruthy()
  })

  // A lookup the user always allows opens no card, so nothing has loaded the
  // chunk when it arrives: the run's line comes from the chat side meanwhile,
  // so the slot never blanks between the pending row and the line.
  it('shows a live lookup run’s line while the connectors chunk is still loading', async () => {
    chunk.suspend = true
    await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'my issues?')] },
          { id: 'a1', role: 'assistant', items: [connectorCall('c1')], terminalReason: null },
        ],
        null,
        'a1',
      ),
    )
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Checking Linear…')
    expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
  })

  it('puts the lookup’s mark on the line once the chunk is in', async () => {
    await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'my issues?')] },
          { id: 'a1', role: 'assistant', items: [connectorCall('c1')], terminalReason: null },
        ],
        null,
        'a1',
      ),
    )
    // Nothing has settled yet: a plain line, no chevron.
    const line = await screen.findByTestId('step-run-line')
    expect(line.querySelector('[data-mark="linear"]')).not.toBeNull()
    expect(screen.queryByTestId('step-run-line-trigger')).toBeNull()
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Checking Linear…')
  })

  // The run remounts when its first lookup arrives (its rows move to the
  // connectors chunk), and again when the chunk lands: the open timeline is
  // held above both.
  it('keeps a live run’s opened timeline open when a lookup joins the run', async () => {
    const store = await mount(
      state(
        [
          { id: 'u1', role: 'user', items: [text('t1', 'my issues?')] },
          {
            id: 'a1',
            role: 'assistant',
            items: [
              {
                type: 'reasoning',
                id: 'r1',
                text: 'Check Linear.',
                startedAt: new Date().toISOString(),
              },
            ],
            terminalReason: null,
          },
        ],
        null,
        'a1',
      ),
    )
    fireEvent.click(screen.getByTestId('step-run-line-trigger'))
    expect(screen.getByTestId('step-run-line').getAttribute('data-state')).toBe('open')
    await act(async () => {
      store.dispatch(
        outputItemOpened({
          messageId: 'a1',
          item: connectorCall('c1'),
          at: new Date().toISOString(),
        }),
      )
    })
    const region = await screen.findByTestId('step-run-live-region')
    await vi.waitFor(() => expect(region.textContent).toBe('Checking Linear…'))
    expect(screen.getByTestId('step-run-line').getAttribute('data-state')).toBe('open')
  })
})
