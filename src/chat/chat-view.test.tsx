import { configureStore, type Middleware } from '@reduxjs/toolkit'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Provider } from 'react-redux'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Chat, ChatView } from './chat-view'
import { ANY_COMPOSER_PLACEHOLDER } from './composer-placeholders'
import conversationReducer, {
  compactionFailed,
  conversationsAdapter,
  currentConversationSet,
  zsToolCallStatusChanged,
  outputItemOpened,
  streamErrored,
  streamTerminated,
  textDeltaAppended,
  messagesAdapter,
  messagesReplacedForConversation,
  type ChatMessage,
  type Conversation,
  type ConversationState,
  type OnDevicePhase,
} from '../state/conversation/slice'
import { formatTurnTimestamp } from './turn-time'
import {
  type Annotation,
  type DocumentItem,
  type ZsToolCallAction,
  type ZsToolCallItem,
  type ImageItem,
  type ReasoningItem,
  type ResponseItem,
  type TextItem,
  type ToolCallItem,
} from '../state/conversation/response-item'
import { CodecContext } from '../state/provider'
import type { EncryptionCodec } from '../persistence/index'
import { recordOutgoingRequest } from '../stream/dev-request-log'
import { __resetSourceIconsForTests, putSourceIcons } from './favicon-store'
import { setMatchMediaCoarsePointer } from '../test/use-mobile'
import { setRail } from '../rail/rail'
import { serializableCheck } from '../state/serializable'

const {
  mockSession,
  mockUseSelectedModel,
  mockUseOperatorCatalog,
  mockUseProtocolFeeBps,
  mockUseAutoMode,
  mockUseAccountBalance,
  mockUseFreeQuota,
  mockUseUniqueModels,
  mockGetNfdResolver,
} = vi.hoisted(() => ({
  mockUseAutoMode: vi.fn(() => false),
  // Default: no NFD registry on this network, so operator labels fall back to
  // the abbreviated owner address. The NFD test overrides it.
  mockGetNfdResolver: vi.fn(
    (): { resolve: (id: bigint, opts: unknown) => Promise<unknown> } | null => null,
  ),
  // Controllable balance + catalog rows for the Auto low-balance tests. Default to
  // the historical behavior (unknown balance ⇒ low-balance tier 'ok'; empty
  // catalog) so every pre-existing test is unaffected.
  mockUseAccountBalance: vi.fn(
    (): { usdcBaseUnits: bigint | null; usdcOptedIn?: boolean | null } => ({
      usdcBaseUnits: null,
    }),
  ),
  // Default "unknown" (null ⇒ no free-quota card), so every pre-existing test is
  // unaffected; the free-allowance test overrides it.
  mockUseFreeQuota: vi.fn(
    (): { remaining: number; limit: number; resetAtMs: number } | null => null,
  ),
  mockUseUniqueModels: vi.fn(
    (): {
      rows: unknown[]
      attestedRows: unknown[]
      isLoading: boolean
      hasResolvedOnce: boolean
      error: unknown
    } => ({
      rows: [],
      attestedRows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    }),
  ),
  mockSession: {
    ready: false,
    hasWarmRecord: false,
    publicKey: null as Uint8Array | null,
    address: null as string | null,
    warmRecord: null as null | {
      selectedOperatorId: bigint | null
      selectedModelId: string | null
    },
    setSelectedModel: vi.fn(),
    warmStart: vi.fn(),
  },
  mockUseProtocolFeeBps: vi.fn((_paidOn?: string): { feeBps: number | null } => ({ feeBps: null })),
  // The Chat composer reads `useSelectedModel()` to drive the
  // selection-ready Send gate, the cfgLabel display, and the per-turn
  // attribution label. The dropdown and its sync component are tested
  // separately in operators/catalog.test.tsx and a dedicated dropdown
  // test, so for the chat-view suite we stub the hook directly to a
  // ready-selected state — the composer-bar dropdown still mounts and
  // is invisible by default, but the gate is open.
  mockUseSelectedModel: vi.fn(
    (): {
      operator: {
        id: bigint
        ownerAddr: string
        signingAddr: string
        signingPubKey: Uint8Array
        nfdAppId: bigint
        baseUrl: string
      } | null
      modelInfo: {
        inputModalities: string[]
        outputModalities: string[]
        contextWindow?: number
        maxOutputTokens?: number
        inputUsdPer1m?: number
        outputUsdPer1m?: number
        description?: string
        // Dedicated /v1/images/* route rate (drives servesImageGen ⇒ sendMode)
        // and the in-loop image-tool rate (drives modelInfoOffersImageTools) —
        // set together only for the hybrid-model gating test.
        imageRateMicroUsdc?: number
        imageToolRateMicroUsdc?: number
      } | null
      selectedOperatorId: bigint | null
      selectedModelId: string | null
      isStale: boolean
    } => ({
      operator: {
        id: 1n,
        ownerAddr: 'A'.padEnd(58, 'A'),
        signingAddr: 'B'.padEnd(58, 'B'),
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: 'http://op.example',
      },
      modelInfo: {
        inputModalities: [],
        outputModalities: ['text'],
      },
      selectedOperatorId: 1n,
      selectedModelId: 'test-model',
      isStale: false,
    }),
  ),
  // Allow per-test overrides of useOperatorCatalog so the
  // MessageModelLabel resolution branches (catalog-hit /
  // catalog-miss / probe-still-loading) can be exercised without
  // dragging the real chain-read in.
  mockUseOperatorCatalog: vi.fn(
    (): {
      rows: Array<{
        operator: {
          id: bigint
          ownerAddr: string
          signingAddr: string
          signingPubKey: Uint8Array
          nfdAppId: bigint
          baseUrl: string
        }
        models: string[]
        reachability: 'ok' | 'probing' | 'failing'
        // The real catalog row carries per-model info; `messageProducesImageOutput`
        // reads `modelInfos` to derive `expectImageOutput`. Optional so existing
        // label-only overrides (which only need `models`/`reachability`) stay valid.
        modelInfos?: Map<string, { outputModalities: string[] }>
      }>
      isLoading: boolean
      hasResolvedOnce: boolean
      error: unknown
    } => ({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    }),
  ),
}))
vi.mock('../auth/session-provider', () => ({
  useSession: () => mockSession,
}))
vi.mock('../algorand/use-settlement-fee', () => ({
  useProtocolFeeBps: mockUseProtocolFeeBps,
}))
// Why a paid send can't open on Solana; null (no block) unless a test says.
const { mockUseSolanaSendBlock } = vi.hoisted(() => ({
  mockUseSolanaSendBlock: vi.fn(
    (_address: string | null, _onSolana: boolean): string | null => null,
  ),
}))
vi.mock('../funding/use-solana-send-block', () => ({
  useSolanaSendBlock: mockUseSolanaSendBlock,
}))
// <Chat> now reads the settlement-window-suppressed balance via useLowBalance.
// Stub it out (no balance ⇒ low-balance tier 'ok', no gate) so the composer
// tests don't need a QueryClientProvider around every inline <Chat> render.
vi.mock('../funding/use-account-balance', () => ({
  useAccountBalance: () => mockUseAccountBalance(),
}))
// The real hook, with what <Chat> hands it recorded: which account and rail
// the send gate reads.
const { lowBalanceParams } = vi.hoisted(() => ({
  lowBalanceParams: [] as Array<{ address: string | null; rail?: string }>,
}))
vi.mock('./use-low-balance', async (importOriginal) => {
  const real = await importOriginal<typeof import('./use-low-balance')>()
  return {
    ...real,
    useLowBalance: (p: Parameters<typeof real.useLowBalance>[0]) => {
      lowBalanceParams.push({ address: p.address, rail: p.rail })
      return real.useLowBalance(p)
    },
  }
})
// The proactive free-quota read is orthogonal to most composer tests; it
// defaults to "unknown" (null ⇒ no free-quota card) so no QueryClientProvider is
// needed. The free-allowance describe below drives it.
vi.mock('../funding/use-free-quota', () => ({
  useFreeQuota: () => mockUseFreeQuota(),
}))
// Spreads the real module first, so any export this suite does not deliberately
// stub resolves to the genuine implementation. Added when `modelImagePricing`
// became a floor input: hand-mirroring pricing logic here would be a fourth
// place that decides what an image costs, which is the drift the shared helper
// exists to prevent. The explicit overrides below still win.
vi.mock('../stream/operator-details', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stream/operator-details')>()),
  // Mirror the real predicate (gen OR edit in-loop tool factor) so the
  // composer's settings-popover gating resolves the same way it does live.
  modelInfoOffersImageTools: (
    info:
      { imageToolRateMicroUsdc?: number; imageEditToolRateMicroUsdc?: number } | null | undefined,
  ) =>
    !!info &&
    ((info.imageToolRateMicroUsdc ?? 0) > 0 || (info.imageEditToolRateMicroUsdc ?? 0) > 0),
  // Mirror the real dedicated-route predicates so the composer's capability
  // cluster (via `deriveCapabilityChips`) and `sendMode` resolve as they do live.
  servesImageGen: (
    c: { servesImageGen?: boolean | null; imageRateMicroUsdc?: number | null } | null | undefined,
  ) => !!c && (c.servesImageGen === true || (c.imageRateMicroUsdc ?? 0) > 0),
  servesImageEdit: (
    c:
      | { servesImageEdit?: boolean | null; imageEditRateMicroUsdc?: number | null }
      | null
      | undefined,
  ) => !!c && (c.servesImageEdit === true || (c.imageEditRateMicroUsdc ?? 0) > 0),
  // Mirror the real image-output predicate — the model-picker's row bucketing
  // (`bucketFor`) reads it; it mounts once a non-empty catalog is fed.
  modelInfoOutputsImages: (c: { outputModalities?: string[] } | null | undefined) =>
    (c?.outputModalities ?? []).some((m) => typeof m === 'string' && m.toLowerCase() === 'image'),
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
vi.mock('../operators/catalog', () => ({
  EMPTY_BUILTIN_TOOLS: [],
  compareUniqueModelRows: () => 0,
  rowServesWireId: (row: { modelId: string }, id: string) => row.modelId === id,
  useOperatorCatalog: mockUseOperatorCatalog,
  useSelectedModel: mockUseSelectedModel,
  useUniqueModels: () => mockUseUniqueModels(),
  useSetSelectedModel: () => mockSession.setSelectedModel,
  useAutoMode: () => mockUseAutoMode(),
  useSelectedOperator: () => ({
    record: null,
    selectedId: null,
    isStale: false,
  }),
}))
// SyncActiveOperatorBinding pulls in active-binding.ts; mock it out
// so the chat-view suite doesn't have to reason about the module-
// level binding state. The wiring is tested separately.
vi.mock('../operators/sync-active-binding', () => ({
  SyncActiveOperatorBinding: () => null,
}))
// The per-message info hover names the answering operator by NFD. Default to
// "no registry" (every operator falls back to its owner address, as before);
// the NFD test installs a resolver. The profile URL is pinned so the link
// assertion doesn't depend on the environment's network.
vi.mock('../algorand/nfd-resolver', () => ({
  getNfdResolver: () => mockGetNfdResolver(),
  getNfdProfileUrl: (name: string) => `https://nfd.example/name/${name}`,
}))

const DEFAULT_SELECTED_MODEL_OPERATOR = {
  id: 1n,
  ownerAddr: 'A'.padEnd(58, 'A'),
  signingAddr: 'B'.padEnd(58, 'B'),
  signingPubKey: new Uint8Array(32),
  nfdAppId: 0n,
  baseUrl: 'http://op.example',
}

// Tests that exercise the composer meter / pre-flight gate need
// `sel.modelInfo.contextWindow` (and optionally `maxOutputTokens`) set —
// those are the two axes the gate reads. When `maxOutputTokens` is
// omitted the gate derives it from the window (`deriveMaxOutputTokens`).
function setMockSelectedModelContextWindow(contextWindow: number, maxOutputTokens?: number): void {
  mockUseSelectedModel.mockReturnValue({
    operator: DEFAULT_SELECTED_MODEL_OPERATOR,
    modelInfo: {
      inputModalities: [],
      outputModalities: ['text'],
      contextWindow,
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    },
    selectedOperatorId: 1n,
    selectedModelId: 'test-model',
    isStale: false,
  })
}

function restoreDefaultSelectedModel(): void {
  mockUseSelectedModel.mockReturnValue({
    operator: DEFAULT_SELECTED_MODEL_OPERATOR,
    modelInfo: { inputModalities: [], outputModalities: ['text'] },
    selectedOperatorId: 1n,
    selectedModelId: 'test-model',
    isStale: false,
  })
}

function buildState(input: {
  messages?: Array<
    Partial<ChatMessage> & {
      id: string
      role: 'user' | 'assistant' | 'developer'
      content: string
      reasoning?: string[]
      zsToolCalls?: Array<{
        tool: string
        status: 'in_progress' | 'completed'
        callId?: string
        action?: ZsToolCallAction
      }>
      toolsBeforeReasoning?: boolean
      annotations?: Annotation[]
      // Escape hatch for tests that need to assert items[] order across
      // text / reasoning / tool / image boundaries (e.g. the in-loop
      // image-tool interleaving render). When set, this overrides the
      // reconstructed items[] derived from the convenience fields above.
      customItems?: ResponseItem[]
    }
  >
  conversationId?: string
  streamingMessageId?: string | null
  onDevicePhase?: OnDevicePhase | null
  reserveConfirmedAt?: string | null
  error?: ConversationState['error']
  lastActualTokens?: number | null
  hydrationStatus?: ConversationState['hydrationStatus']
  compactionInProgress?: boolean
}): ConversationState {
  const conversationId = input.conversationId ?? 'conv-1'
  const conv: Conversation = {
    id: conversationId,
    createdAt: '2026-04-21T00:00:00.000Z',
    updatedAt: '2026-04-21T00:00:00.000Z',
    dirty: false,
    title: null,
    systemPrompt: '',
    developerContext: '',
    pinnedAt: null,
    streamingMessageId: input.streamingMessageId ?? null,
    onDevicePhase: input.onDevicePhase ?? null,
    reserveConfirmedAt: input.reserveConfirmedAt ?? null,
    compactionInProgress: input.compactionInProgress ?? false,
    completedSinceLastView: false,
  }
  const msgs: ChatMessage[] = (input.messages ?? []).map((m, i) => {
    const items: ResponseItem[] = []
    const reasoningItems: ResponseItem[] = (m.reasoning ?? []).map(
      (r, j) =>
        ({
          type: 'reasoning',
          id: `${m.id}-r-${j}`,
          text: r,
        }) satisfies ReasoningItem,
    )
    const toolItems: ResponseItem[] = (m.zsToolCalls ?? []).map(
      (t, j) =>
        ({
          type: 'zs_tool_call',
          id: `${m.id}-h-${j}`,
          callId: t.callId ?? `${m.id}-call-${j}`,
          tool: t.tool,
          status: t.status,
          ...(t.action ? { action: t.action } : {}),
        }) satisfies ZsToolCallItem,
    )
    if (m.toolsBeforeReasoning) {
      items.push(...toolItems, ...reasoningItems)
    } else {
      items.push(...reasoningItems, ...toolItems)
    }
    if (m.content.length) {
      items.push({
        type: 'text',
        id: `${m.id}-text`,
        text: m.content,
        annotations: m.annotations ?? [],
      } satisfies TextItem)
    }
    const finalItems = m.customItems ?? items
    return {
      id: m.id,
      conversationId,
      role: m.role,
      items: finalItems,
      createdAt: m.createdAt ?? `2026-04-21T00:00:${String(i + 1).padStart(2, '0')}.000Z`,
      ...(m.finishedAt !== undefined ? { finishedAt: m.finishedAt } : {}),
      terminalReason: m.terminalReason ?? null,
      dirty: m.dirty ?? false,
      microUsdcCharged: m.microUsdcCharged ?? null,
      cachedInputCount: null,
      proxyCost: m.proxyCost ?? null,
      model: m.model ?? null,
      usageTokens: m.usageTokens ?? null,
      ...(m.billedTokens !== undefined ? { billedTokens: m.billedTokens } : {}),
      contextTokens: m.contextTokens ?? null,
      contextWindow: m.contextWindow ?? null,
      incompleteReason: m.incompleteReason ?? null,
      compactedOut: m.compactedOut ?? false,
      compactionAnchor: m.compactionAnchor ?? false,
      ...(m.viewerEdit ? { viewerEdit: m.viewerEdit } : {}),
    }
  })
  return {
    conversations: conversationsAdapter.upsertOne(conversationsAdapter.getInitialState(), conv),
    messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), msgs),
    currentConversationId: conversationId,
    hydrationStatus: input.hydrationStatus ?? 'ready',
    error: input.error ?? null,
    lastActualTokens: input.lastActualTokens ?? null,
    openSettlementWindows: {},
  }
}

const mockCodecForChat: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

function renderChat(seed: ConversationState) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })
  // The catalog hooks are mocked out (see top of file) but a
  // QueryClientProvider is still cheap to mount and keeps any
  // lingering useQuery() calls happy.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  // <Chat> reads useCodec() and useRouter({ warn: false }). The
  // router is undefined here (no RouterProvider mounted); the
  // route-driven navigation effects no-op when undefined and are
  // exercised in the route-level tests instead. The seed's
  // `currentConversationId` is passed as the prop so the
  // URL→slice switchConversation short-circuits and the seeded
  // messages stay in place.
  const conversationId = seed.currentConversationId ?? 'conv-render-test'
  const result = render(
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat conversationId={conversationId} />
          </TooltipProvider>
        </CodecContext.Provider>
      </QueryClientProvider>
    </Provider>,
  )
  return Object.assign(result, { store })
}

describe('<Chat> low-balance gate on each rail', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllEnvs()
    lowBalanceParams.length = 0
    mockSession.address = null
    delete (mockSession as { solanaAddress?: string }).solanaAddress
  })

  it('reads the account that pays, on its rail', () => {
    mockSession.address = 'ALGOPAYER'
    Object.assign(mockSession, { solanaAddress: 'SOLPAYER' })
    renderChat(buildState({}))
    expect(lowBalanceParams.at(-1)).toEqual({ address: 'ALGOPAYER', rail: 'algorand' })
    cleanup()

    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    setRail('solana', null)
    renderChat(buildState({}))
    expect(lowBalanceParams.at(-1)).toEqual({ address: 'SOLPAYER', rail: 'solana' })
  })
})

describe('<Chat> Solana send block', () => {
  const NO_SOL = 'Add SOL. No payment slot is funded, and there isn’t enough SOL to fund one.'
  const PAID = {
    inputModalities: [],
    outputModalities: ['text'],
    contextWindow: 128_000,
    inputUsdPer1m: 3,
    outputUsdPer1m: 15,
  }
  const select = (modelInfo: typeof PAID) =>
    mockUseSelectedModel.mockReturnValue({
      operator: DEFAULT_SELECTED_MODEL_OPERATOR,
      modelInfo,
      selectedOperatorId: 1n,
      selectedModelId: 'm',
      isStale: false,
    })
  const send = () => {
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'hello' } })
    return screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement
  }

  beforeEach(() => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    setRail('solana', null)
    mockSession.address = 'ALGOPAYER'
    Object.assign(mockSession, { solanaAddress: 'SOLPAYER' })
    mockUseSolanaSendBlock.mockImplementation((_a, onSolana) => (onSolana ? NO_SOL : null))
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.unstubAllEnvs()
    mockUseSolanaSendBlock.mockReset()
    mockUseSolanaSendBlock.mockReturnValue(null)
    mockSession.address = null
    delete (mockSession as { solanaAddress?: string }).solanaAddress
    restoreDefaultSelectedModel()
  })

  it('disables Send for a paid turn the Solana account can’t open', () => {
    select(PAID)
    renderChat(buildState({ messages: [{ id: 'u1', role: 'user', content: 'hi' }] }))
    expect(mockUseSolanaSendBlock).toHaveBeenLastCalledWith('SOLPAYER', true)
    expect(send().disabled).toBe(true)
  })

  // A free turn opens no ticket, so needs no SOL for its rent.
  it('keeps Send enabled for a free turn', () => {
    select({ ...PAID, inputUsdPer1m: 0, outputUsdPer1m: 0 })
    renderChat(buildState({ messages: [{ id: 'u1', role: 'user', content: 'hi' }] }))
    expect(send().disabled).toBe(false)
  })
})

describe('<Chat> composer generation-settings trigger', () => {
  afterEach(() => {
    cleanup()
    mockUseAutoMode.mockReturnValue(false)
    restoreDefaultSelectedModel()
  })

  it('renders the trigger for a text model (sendMode = stream)', () => {
    restoreDefaultSelectedModel()
    renderChat(buildState({}))
    const trigger = screen.getByTestId('composer-settings-trigger')
    expect(trigger.getAttribute('aria-label')).toBe('Settings')
    // Text model ⇒ the trigger is not flagged as image (verified via the
    // opened popover content in the popover unit test; here we only assert
    // presence + the auto-mode gate).
  })

  it('hides the trigger in Auto mode', () => {
    mockUseAutoMode.mockReturnValue(true)
    renderChat(buildState({}))
    expect(screen.queryByTestId('composer-settings-trigger')).toBeNull()
  })

  it('renders an inert trigger (no image-budget control) for a hybrid image-output + image-tool model', () => {
    // A hybrid model that BOTH outputs images (dedicated /v1/images/* route,
    // so sendMode !== 'stream') AND publishes in-loop image-tool rates. The
    // "Images per request" budget is a chat-path concern that a dispatched
    // image-output turn never reads (listeners hardcode n=1), so the composer
    // settings must stay gated to the stream path: trigger inert, NOT an image
    // budget control. Guards against a regression that once shipped.
    mockUseSelectedModel.mockReturnValue({
      operator: DEFAULT_SELECTED_MODEL_OPERATOR,
      modelInfo: {
        inputModalities: [],
        outputModalities: ['image'],
        // Dedicated image-output route rate ⇒ servesImageGen ⇒ sendMode 'image'.
        imageRateMicroUsdc: 5000,
        // In-loop image-tool rate ⇒ modelInfoOffersImageTools would be true, but
        // the stream-path gate must suppress the composer image settings anyway.
        imageToolRateMicroUsdc: 3000,
      },
      selectedOperatorId: 1n,
      selectedModelId: 'hybrid-image-model',
      isStale: false,
    })
    renderChat(buildState({}))
    const trigger = screen.getByTestId<HTMLButtonElement>('composer-settings-trigger')
    expect(trigger.disabled).toBe(true)
    // No popover opens, and no image-budget control is ever rendered.
    fireEvent.click(trigger)
    expect(screen.queryByTestId('composer-settings-popover')).toBeNull()
    expect(screen.queryByTestId('settings-image-tools-select')).toBeNull()
  })
})

describe('<Chat> empty-state composer auto-focus', () => {
  afterEach(() => cleanup())

  // Reload / post-session-unlock lands directly on /chat/new without the
  // sidebar button or hotkey dispatching FOCUS_COMPOSER_EVENT, so the
  // empty-state seat must focus its composer on mount itself.
  it('focuses the composer when the new-chat seat mounts', async () => {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: { conversation: buildState({}) },
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <CodecContext.Provider value={mockCodecForChat}>
            <TooltipProvider>
              <Chat emptyState />
            </TooltipProvider>
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>,
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER)
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea))
  })
})

describe('<Chat> pending indicator', () => {
  afterEach(() => cleanup())

  it('shows the pending indicator while the in-flight assistant turn has empty content', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: '' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('assistant-pending-indicator')).toBeTruthy()
  })

  it('hides the pending indicator once the assistant turn has streamed content', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'hello there' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
  })

  it('surfaces inline <think> reasoning (never a blank bubble) on a settled turn whose only content was an unclosed thought', () => {
    // The glm-5.2 report: a reasoning model spent its whole output budget inside
    // an inline `<think>` that never closed, so the strip renders '' and the
    // bubble was blank. The settled-turn fallback must surface the thinking.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '<think>reasoning that ran out of room',
            terminalReason: 'completed-clean',
            incompleteReason: 'max_output_tokens',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
    expect(screen.getByTestId('reasoning-disclosure-body').textContent).toContain(
      'reasoning that ran out of room',
    )
  })

  it('surfaces inline reasoning even when a LEADING newline precedes the <think> (the common glm shape)', () => {
    // Regression: the strip leaves the leading `\n`, so a naive `composed.length
    // > 0` guard would push a whitespace-only block and defeat the fallback.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '\n<think>thinking with a leading newline',
            terminalReason: 'completed-clean',
            incompleteReason: 'max_output_tokens',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
    expect(screen.getByTestId('reasoning-disclosure-body').textContent).toContain(
      'thinking with a leading newline',
    )
  })

  it('renders the "response cut off" notice on a completed-clean turn flagged incomplete', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial answer',
            terminalReason: 'completed-clean',
            incompleteReason: 'max_output_tokens',
          },
        ],
      }),
    )
    const notice = screen.getByTestId('message-incomplete-notice')
    expect(notice.getAttribute('data-incomplete-reason')).toBe('max_output_tokens')
    expect(notice.textContent?.toLowerCase()).toContain('cut off')
  })

  it('renders a filter-specific notice for a content_filter incomplete (not a "cut off" length message)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            incompleteReason: 'content_filter',
          },
        ],
      }),
    )
    const notice = screen.getByTestId('message-incomplete-notice')
    expect(notice.getAttribute('data-incomplete-reason')).toBe('content_filter')
    expect(notice.textContent?.toLowerCase()).toContain('content filter')
    // Must NOT tell the user to "regenerate" — that would just re-trigger the filter.
    expect(notice.textContent?.toLowerCase()).not.toContain('regenerate')
  })

  it('shows no cut-off notice on a normally-completed turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'full answer',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-incomplete-notice')).toBeNull()
  })

  it('renders the "stopped after reasoning" notice on a completed-clean turn that returned only reasoning', () => {
    // The DeepSeek-R1 diagnostic: the model streamed a reasoning item, ended
    // mid-thought, and closed clean with no answer. The listener funnels the
    // pipeline's onEmptyCompletion into incompleteReason='reasoning-only', which
    // must surface a distinct notice (NOT the "cut off" copy) while the paid
    // reasoning stays visible — never a blank bubble.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'what about MU at $975' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            reasoning: ['We are given a question about MU… we will set max_results to 5. 3.'],
            terminalReason: 'completed-clean',
            incompleteReason: 'reasoning-only',
          },
        ],
      }),
    )
    const notice = screen.getByTestId('message-incomplete-notice')
    expect(notice.getAttribute('data-incomplete-reason')).toBe('reasoning-only')
    expect(notice.textContent?.toLowerCase()).toContain('stopped after reasoning')
    // Not the length-truncation copy.
    expect(notice.textContent?.toLowerCase()).not.toContain('cut off')
    // The paid-for reasoning remains visible.
    expect(screen.getByTestId('reasoning-disclosure-body').textContent).toContain('MU')
  })

  it('renders the "kept searching" notice on a completed-clean docs turn that never answered', () => {
    // The glm-4.5-flash diagnostic: the model kept calling zerosignal_docs (and
    // emitted only a "\n" message) instead of answering. The listener funnels the
    // pipeline's onToolUnanswered('docs-unanswered') into incompleteReason='docs-unanswered', which
    // surfaces its own notice — distinct from the reasoning-only / cut-off copy.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'how does funding work' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            reasoning: ['Let me search the docs again…'],
            terminalReason: 'completed-clean',
            incompleteReason: 'docs-unanswered',
          },
        ],
      }),
    )
    const notice = screen.getByTestId('message-incomplete-notice')
    expect(notice.getAttribute('data-incomplete-reason')).toBe('docs-unanswered')
    expect(notice.textContent?.toLowerCase()).toContain('kept searching')
    expect(notice.textContent?.toLowerCase()).not.toContain('cut off')
    expect(notice.textContent?.toLowerCase()).not.toContain('stopped after reasoning')
  })

  it('renders the "kept querying" notice on a completed-clean table turn that never answered', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'total for august' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            incompleteReason: 'table-unanswered',
          },
        ],
      }),
    )
    const notice = screen.getByTestId('message-incomplete-notice')
    expect(notice.getAttribute('data-incomplete-reason')).toBe('table-unanswered')
    expect(notice.textContent?.toLowerCase()).toContain('kept querying the table')
  })

  it('shows a saved table query as one collapsed row that expands to its exact output', () => {
    const output = 'table "sensors.csv" — 155 of 1,835 rows matched\nsum(kwh)\n1371.35'
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'total for august' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [
              {
                type: 'tool_call',
                id: 'fc-1',
                name: 'query_table',
                arguments: '{"table":"sensors.csv"}',
                callId: 'call_1',
                output,
              },
              // An unsaved client-tool call stays hidden, as before.
              { type: 'tool_call', id: 'fc-2', name: 'zerosignal_docs', arguments: '{}' },
              { type: 'text', id: 't', text: 'The August total is 1371.35 kWh.', annotations: [] },
            ],
          },
        ],
      }),
    )
    const rows = screen.getAllByTestId('table-query')
    expect(rows).toHaveLength(1)
    expect(rows[0].getAttribute('data-state')).toBe('closed')
    expect(screen.getByTestId('table-query-summary').textContent).toBe('Queried sensors.csv')
    expect(screen.getByTestId('table-query-body').textContent).toBe(output)
    fireEvent.click(screen.getByTestId('table-query-summary'))
    expect(screen.getByTestId('table-query').getAttribute('data-state')).toBe('open')
  })

  it('cuts an answer at a result block the model wrote itself, and says so', () => {
    const imitated = (id: string, text: string, streaming: boolean) =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'across both tables?' },
          {
            id,
            role: 'assistant',
            content: '',
            ...(streaming ? {} : { terminalReason: 'completed-clean' as const }),
            customItems: [{ type: 'text', id: 't', text, annotations: [] }],
          },
        ],
        streamingMessageId: streaming ? id : null,
      })
    const fake =
      'Here are the totals:\n<tool_result name="query_table" recorded_by="app">\nsum 57,344.56\n</tool_result>\nAugust revenue was 57,344.56.'
    const { unmount } = renderChat(imitated('a1', fake, false))
    const body = screen.getByTestId('imitated-result-notice').parentElement!.textContent ?? ''
    expect(body).toContain('Here are the totals:')
    expect(body).not.toContain('57,344.56')
    expect(body).not.toContain('tool_result')
    expect(screen.getByTestId('imitated-result-notice').textContent).toContain(
      "these numbers weren't computed",
    )
    unmount()
    // Mid-stream the block is cut as soon as it opens.
    const streamed = renderChat(imitated('a2', 'Totals:\n<tool_result name="q', true))
    expect(screen.getByTestId('imitated-result-notice')).toBeTruthy()
    expect(document.body.textContent).not.toContain('<tool_result')
    streamed.unmount()
    // A block mentioned only inside leaked inline reasoning is not an imitation.
    const reasoned = renderChat(
      imitated('a4', '<thought>never write a <tool_result> block</thought>The total is 4.', false),
    )
    expect(screen.queryByTestId('imitated-result-notice')).toBeNull()
    expect(document.body.textContent).toContain('The total is 4.')
    reasoned.unmount()
    // An ordinary answer is untouched.
    renderChat(imitated('a3', 'August revenue was 210,686.02.', false))
    expect(screen.queryByTestId('imitated-result-notice')).toBeNull()
    expect(document.body.textContent).toContain('210,686.02')
  })

  it('copies an imitating answer as the cut text and the notice, never the invented numbers', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'across both tables?' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              terminalReason: 'completed-clean',
              customItems: [
                {
                  type: 'text',
                  id: 't',
                  text: 'Totals:\n<tool_result name="query_table">sum 57,344.56</tool_result>\nSo 57,344.56.',
                  annotations: [],
                },
              ],
            },
          ],
        }),
      )
      fireEvent.click(screen.getByTestId('message-copy'))
      await act(async () => {})
      expect(writeText).toHaveBeenCalledTimes(1)
      const copied = writeText.mock.calls[0][0] as string
      expect(copied.startsWith('Totals:')).toBe(true)
      expect(copied).not.toContain('57,344.56')
      expect(copied).toContain("these numbers weren't computed")
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it('groups back-to-back table queries into one row; anything between them splits the run', () => {
    const q = (id: string, output: string) => ({
      type: 'tool_call' as const,
      id,
      name: 'query_table',
      arguments: '{"table":"sensors.csv"}',
      callId: `c-${id}`,
      output,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'total for august' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [
              q('q1', 'first result'),
              q('q2', 'Error: unknown column "kw"'),
              { type: 'reasoning', id: 'r', text: 'checking again' },
              q('q3', 'third result'),
              { type: 'text', id: 't', text: 'Done.', annotations: [] },
            ],
          },
        ],
      }),
    )
    const rows = screen.getAllByTestId('table-query')
    expect(rows).toHaveLength(2)
    const summaries = screen.getAllByTestId('table-query-summary').map((e) => e.textContent)
    expect(summaries).toEqual(['Queried sensors.csv · 2 queries (1 failed)', 'Queried sensors.csv'])
    expect(
      within(rows[0])
        .getAllByTestId('table-query-output')
        .map((e) => e.textContent),
    ).toEqual(['first result', 'Error: unknown column "kw"'])
  })

  it('labels a failed table query as failed, generically when its arguments name no table', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'x' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'answer',
            terminalReason: 'completed-clean',
            customItems: [
              {
                type: 'tool_call',
                id: 'fc-1',
                name: 'query_table',
                arguments: '{bad',
                output: 'Error: x',
              },
            ],
          },
        ],
      }),
    )
    expect(screen.getByTestId('table-query-summary').textContent).toBe('Query failed on the table')
  })

  it('labels the pause "Reviewing results…" when the tail is a settled web-search call', () => {
    // Failure (B): after a web search completes, the operator goes quiet before
    // seating the next reasoning item. The completed tool call is the streaming
    // tail — a static pill — so without this row nothing would move. A
    // retrieval tool gets result-flavored copy.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'search MU' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    // The pause is the run's live line, not a row of its own.
    const line = screen.getByTestId('step-run-line')
    expect(within(line).getByTestId('step-run-live-label').textContent).toContain(
      'Reviewing results',
    )
    expect(screen.getByTestId('step-run-live-region').textContent).toBe('Reviewing results…')
    // The line's run is the body's last block, inside the turn, not a loader
    // parked after it.
    const stack = line.closest('[data-testid="step-stack"]')!
    expect(stack.parentElement?.lastElementChild).toBe(stack)
    expect(line.closest('section[data-role="assistant"]')).toBeTruthy()
  })

  it('falls back to "Working…" for a settled tool call the label map does not recognise', () => {
    // Any unmapped (e.g. future) tool degrades to the tool-agnostic default —
    // never a wrong label, and no code change required when a tool is added.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'do a thing' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [{ tool: 'zs_some_future_tool', status: 'completed' }],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const label = screen.getByTestId('step-run-live-label')
    expect(label.textContent).toContain('Working')
    expect(label.textContent).not.toContain('Reviewing')
  })

  it('says "Thinking…" on the live line, with no pause label, while a thought streams', () => {
    // A streaming turn whose tail is a live reasoning item: the run's line is
    // on the thought, so no "Working…" competes with it.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: '', reasoning: ['thinking it through'] },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Thinking…')
    expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toContain('Thinking')
  })

  // The streaming placeholder renders an mm:ss elapsed-time counter and a
  // contextual message that rotates at 30s and 90s, so users waiting
  // through a Qwen-family pre-stream reasoning buffer know the operator
  // is working.
  describe('pre-stream rotating placeholder', () => {
    // The assistant message in buildState gets createdAt index 2 →
    // `2026-04-21T00:00:02.000Z`. Pin Date.now() to that exact instant so
    // elapsed=0s on first render and timer math is deterministic.
    const ASSISTANT_CREATED_AT = '2026-04-21T00:00:02.000Z'

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date(ASSISTANT_CREATED_AT))
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('shows "Thinking" without a counter under 5s, then ticks "Ns" once elapsed reaches 5s', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
        }),
      )
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe('Thinking…')
      expect(screen.queryByTestId('assistant-pending-elapsed')).toBeNull()
      act(() => {
        vi.advanceTimersByTime(4000)
      })
      expect(screen.queryByTestId('assistant-pending-elapsed')).toBeNull()
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('5s')
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('6s')
    })

    it('rotates to "Still thinking" at 30s then operator-response copy at 60s, using Ns format below a minute', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(30_000)
      })
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe('Still thinking…')
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('30s')
      act(() => {
        vi.advanceTimersByTime(30_000)
      })
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe(
        "Waiting for the operator's response…",
      )
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('1m 0s')
    })

    it('switches counter to "Nm Ms" once elapsed crosses a minute', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(59_000)
      })
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('59s')
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('1m 0s')
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('1m 1s')
    })

    it('shows the on-device indexing copy while a RAG phase is set, for either phase value', () => {
      for (const phase of ['loading-model', 'indexing'] as const) {
        const { unmount } = renderChat(
          buildState({
            messages: [
              { id: 'u1', role: 'user', content: 'hi' },
              { id: 'a1', role: 'assistant', content: '' },
            ],
            streamingMessageId: 'a1',
            onDevicePhase: phase,
          }),
        )
        expect(screen.getByTestId('assistant-pending-message').textContent).toBe(
          'Indexing document…',
        )
        unmount()
      }
    })

    it('keeps the on-device copy past 30s instead of rotating to operator-latency copy', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
          onDevicePhase: 'indexing',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      // The 30s/60s "operator" rotation must NOT take over on-device work.
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe('Indexing document…')
      // The elapsed counter still reassures across the long device-side wait.
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('1m 0s')
    })

    it('shows the reserving copy with no timer and suppresses the operator rotation', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
          onDevicePhase: 'reserving',
        }),
      )
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe(
        'Reserving capacity…',
      )
      // Reserve is a fast round trip — no mm:ss counter (would re-introduce the
      // setup-latency misattribution) even after the 5s reveal threshold.
      expect(screen.queryByTestId('assistant-pending-elapsed')).toBeNull()
      expect(screen.getByTestId('assistant-pending-indicator').getAttribute('aria-label')).toBe(
        'Reserving capacity',
      )
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      // Still pinned: the 30s/60s operator-latency rotation must not take over,
      // and the counter must stay hidden across the whole reserve window.
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe(
        'Reserving capacity…',
      )
      expect(screen.queryByTestId('assistant-pending-elapsed')).toBeNull()
    })

    it('re-keys the elapsed timer to reserve success, not message.createdAt', () => {
      // Assistant createdAt is 00:00:02 (index 2). Reserve confirms 5s later at
      // 00:00:07; the phase is back to null. Advancing 10s puts the clock at
      // 00:00:12 — 10s past createdAt but only 5s past reserve success.
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
          onDevicePhase: null,
          reserveConfirmedAt: '2026-04-21T00:00:07.000Z',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      // Post-reserve wait is 5s, not the 10s a createdAt-keyed timer would show.
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe('Thinking…')
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('5s')
    })

    it('rotates to heavy-load copy once elapsed crosses 120s', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(120_000)
      })
      expect(screen.getByTestId('assistant-pending-message').textContent).toBe(
        'Still working — the operator may be under heavy load…',
      )
      expect(screen.getByTestId('assistant-pending-elapsed').textContent).toBe('2m 0s')
    })

    it('unmounts the placeholder once an item materialises', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: '' },
          ],
          streamingMessageId: 'a1',
        }),
      )
      expect(screen.getByTestId('assistant-pending-indicator')).toBeTruthy()
      cleanup()
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: 'hello' },
          ],
          streamingMessageId: 'a1',
        }),
      )
      expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
    })
  })
})

describe('<Chat> in-loop tool-round item interleaving', () => {
  // The bug this guards: a turn that emits text → in-loop tool call →
  // image → text used to render the strip+image hoisted above all the
  // text, and the two text segments were glued together with no
  // paragraph break (`…badassLook…`). The fix collapses the three fixed
  // JSX regions into a single items[]-ordered walk, so each item
  // renders at its own sequence position. Tests assert ordering via
  // compareDocumentPosition rather than text concatenation so the
  // assertion fails the bug regardless of how each block is wrapped.
  afterEach(() => {
    cleanup()
    // The dedicated-route loader test below overrides the catalog to make
    // `messageProducesImageOutput` return true; restore the empty-rows
    // default so the image-output binding doesn't leak into later suites.
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
  })

  function interleavedItems(opts: {
    toolStatus: 'in_progress' | 'completed'
    includeImage: boolean
    includeTrailingText: boolean
  }): ResponseItem[] {
    const items: ResponseItem[] = [
      {
        type: 'text',
        id: 'pre',
        text: 'this should be pretty damn badass',
        annotations: [],
      } satisfies TextItem,
      {
        type: 'zs_tool_call',
        id: 'h-img',
        callId: 'c-img',
        tool: 'zs_image_generation',
        status: opts.toolStatus,
      } satisfies ZsToolCallItem,
    ]
    if (opts.includeImage) {
      items.push({
        type: 'image',
        id: 'img-mid',
        mime: 'image/png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        source: 'generated',
      } satisfies ImageItem)
    }
    if (opts.includeTrailingText) {
      items.push({
        type: 'text',
        id: 'post',
        text: 'Look at that little shit.',
        annotations: [],
      } satisfies TextItem)
    }
    return items
  }

  function assistantSection(): HTMLElement {
    const sections = screen.getAllByTestId('message')
    const assistant = sections.find((el) => el.getAttribute('data-role') === 'assistant')
    if (!assistant) throw new Error('expected an assistant message in the DOM')
    return assistant
  }

  it('completed turn renders pre-tool text, tool strip, image, and post-tool text in items[] order — no word glue', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'make it' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: interleavedItems({
              toolStatus: 'completed',
              includeImage: true,
              includeTrailingText: true,
            }),
          },
        ],
      }),
    )

    const assistant = assistantSection()
    const preText = within(assistant).getByText(/this should be pretty damn badass/)
    const postText = within(assistant).getByText(/Look at that little shit\./)
    const strip = within(assistant).getByTestId('zs-tool-activity')
    const imgSlots = within(assistant).getAllByTestId('assistant-image-slot')
    expect(imgSlots).toHaveLength(1)
    const image = imgSlots[0]

    // No `badassLook` glue: the two text segments live in DIFFERENT
    // nodes, separated by the strip and image. The single-string
    // concat that produced the original bug would put both segments in
    // the same text node.
    expect(preText).not.toBe(postText)
    expect(preText.textContent).not.toMatch(/Look/)
    expect(postText.textContent).not.toMatch(/badass/)

    // DOM order: pre-text → strip → image → post-text.
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING
    expect(preText.compareDocumentPosition(strip) & FOLLOWING).toBeTruthy()
    expect(strip.compareDocumentPosition(image) & FOLLOWING).toBeTruthy()
    expect(image.compareDocumentPosition(postText) & FOLLOWING).toBeTruthy()

    // The image is NOT hoisted above all the text (the prior bug).
    expect(preText.compareDocumentPosition(image) & FOLLOWING).toBeTruthy()
  })

  it('mid-stream with the image-tool round in flight: pre-tool text, then strip + loader at sequence position', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'make it' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: interleavedItems({
              toolStatus: 'in_progress',
              includeImage: false,
              includeTrailingText: false,
            }),
          },
        ],
        streamingMessageId: 'a1',
      }),
    )

    const assistant = assistantSection()
    const preText = within(assistant).getByText(/this should be pretty damn badass/)
    const strip = within(assistant).getByTestId('zs-tool-activity')
    const loader = within(assistant).getByTestId('assistant-image-placeholder')

    // pre-text BEFORE strip BEFORE loader. The loader sits at its
    // sequence slot (next to its in-progress tool_call), not in a
    // hoisted region above the text.
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING
    expect(preText.compareDocumentPosition(strip) & FOLLOWING).toBeTruthy()
    expect(strip.compareDocumentPosition(loader) & FOLLOWING).toBeTruthy()

    // The pending indicator does NOT fire (an in-flight tool strip is
    // showing progress; the indicator is only for the empty state).
    expect(within(assistant).queryByTestId('assistant-pending-indicator')).toBeNull()
  })

  it('once the image arrives mid-stream, the loader is gone and the image sits between the text segments', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'make it' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: interleavedItems({
              toolStatus: 'completed',
              includeImage: true,
              includeTrailingText: true,
            }),
          },
        ],
        streamingMessageId: 'a1',
      }),
    )

    const assistant = assistantSection()
    const preText = within(assistant).getByText(/this should be pretty damn badass/)
    const postText = within(assistant).getByText(/Look at that little shit\./)
    const image = within(assistant).getByTestId('assistant-image-thumb-trigger')

    // Loader gone — image stands in its slot.
    expect(within(assistant).queryByTestId('assistant-image-placeholder')).toBeNull()

    // pre-text → image → post-text.
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING
    expect(preText.compareDocumentPosition(image) & FOLLOWING).toBeTruthy()
    expect(image.compareDocumentPosition(postText) & FOLLOWING).toBeTruthy()
  })

  // The cases below were migrated from image-lightbox.test.tsx's
  // "AssistantImages placeholder gate" block when the now-callerless
  // `AssistantImages` wrapper was removed. The placeholder-gate behaviour it
  // exercised is owned by `AssistantBody`, so the gate is covered here through
  // the full <Chat> render. The generation-round-in-flight and
  // image-arrived-suppresses-loader cases are already covered by the
  // interleaving tests above; these add what those don't reach — the
  // edit-tool variant, completed-without-image suppression, and the dedicated
  // /v1/images route gated by `expectImageOutput`.

  function imageToolRound(
    tool: 'zs_image_generation' | 'zs_image_edit',
    status: 'in_progress' | 'completed',
  ): ZsToolCallItem {
    return { type: 'zs_tool_call', id: `h-${tool}`, callId: `c-${tool}`, tool, status }
  }

  it('anchors the in-flight loader for an in-progress zs_image_edit round (edit-tool variant)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'edit it' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: [imageToolRound('zs_image_edit', 'in_progress')],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )

    const assistant = assistantSection()
    expect(within(assistant).getByTestId('assistant-image-placeholder')).toBeTruthy()
  })

  it('does NOT render the loader once an image-tool round completes without producing an image', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'make it' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: [imageToolRound('zs_image_generation', 'completed')],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )

    const assistant = assistantSection()
    expect(within(assistant).queryByTestId('assistant-image-placeholder')).toBeNull()
  })

  // The dedicated `/v1/images/*` route (image-only model, no surrounding text,
  // no zs_tool_call item) is gated by `expectImageOutput`, which derives
  // from the message's model attribution against the operator catalog (see
  // `messageProducesImageOutput`). Drive it by binding the turn to a model
  // whose catalog row reports an `image` output modality.
  function imageOutputCatalogRow(operatorId: bigint, modelId: string) {
    return {
      operator: {
        id: operatorId,
        ownerAddr: 'A'.padEnd(58, 'A'),
        signingAddr: 'B'.padEnd(58, 'B'),
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: 'http://op.example',
      },
      models: [modelId],
      reachability: 'ok' as const,
      modelInfos: new Map([[modelId, { outputModalities: ['image'] }]]),
    }
  }

  it('renders the dedicated image-route loader while streaming when the bound model produces image output and no image has landed', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [imageOutputCatalogRow(9n, 'img-model')],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })

    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'a cuttlefish' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: [],
            model: { operatorId: 9n, modelId: 'img-model' },
          },
        ],
        streamingMessageId: 'a1',
      }),
    )

    const assistant = assistantSection()
    expect(within(assistant).getByTestId('assistant-image-placeholder')).toBeTruthy()
  })

  it('does NOT render the dedicated image-route loader once the turn is no longer streaming', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [imageOutputCatalogRow(9n, 'img-model')],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })

    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'a cuttlefish' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [],
            model: { operatorId: 9n, modelId: 'img-model' },
          },
        ],
      }),
    )

    const assistant = assistantSection()
    expect(within(assistant).queryByTestId('assistant-image-placeholder')).toBeNull()
  })
})

describe('<Chat> inline reasoning-tag leak hygiene', () => {
  // Captured against belt/gemma-4-26b-a4b-uncensored: the model double-emits
  // its scratchpad — once cleanly via the reasoning channel, and once again
  // inline in the text channel as `<thought>…</thought>`. The reasoning
  // disclosure renders the clean copy; this guards that the inline leak
  // doesn't bleed into the visible reply text.
  afterEach(() => cleanup())

  it('strips `<thought>…</thought>` from a completed assistant text item — only the visible reply renders', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'make me a corgi king' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [
              {
                type: 'text',
                id: 'a1-text',
                text: '<thought>\nplan: call zs_image_generation with a regal corgi prompt.\n</thought>Hold your horses, let me conjure up your little furry overlord.',
                annotations: [],
              },
            ],
          },
        ],
      }),
    )
    const body = screen
      .getAllByTestId('message')
      .find((el) => el.getAttribute('data-role') === 'assistant')
    if (!body) throw new Error('expected an assistant message')
    expect(within(body).getByText(/Hold your horses/)).toBeTruthy()
    // The raw scratchpad must not appear anywhere in the rendered body
    // (no leading `<thought>`, no `plan:` from the inline scratch). The
    // reasoning channel is the canonical home for that content.
    expect(body.textContent ?? '').not.toMatch(/<thought>/)
    expect(body.textContent ?? '').not.toMatch(/plan: call zs_image_generation/)
  })

  it('hides streaming partial: an in-flight assistant message with only a `<thought` prefix renders nothing visible yet', () => {
    // First few deltas during streaming: `<thought`, `>\n`, `The user…`.
    // The strip must hide the open block's body until `</thought>` closes
    // it — otherwise the user sees a raw `<thought>` flash on screen.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'make me a corgi king' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: [
              {
                type: 'text',
                id: 'a1-text',
                text: '<thought>\nThe user wants',
                annotations: [],
              },
            ],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const body = screen
      .getAllByTestId('message')
      .find((el) => el.getAttribute('data-role') === 'assistant')
    if (!body) throw new Error('expected an assistant message')
    expect(body.textContent ?? '').not.toMatch(/<thought>/)
    expect(body.textContent ?? '').not.toMatch(/The user wants/)
    // With no visible text and no other items, the pending indicator
    // stands in for progress — same UX as a turn that hasn't streamed
    // any character yet.
    expect(within(body).getByTestId('assistant-pending-indicator')).toBeTruthy()
  })
})

describe('<Chat> first-arrival scroll', () => {
  afterEach(() => cleanup())

  // When Chat first mounts onto an already-populated conversation
  // (post-PRF unlock, HMR, route refresh — all cases where hydration
  // lands after first render with the URL id already matching
  // slice.currentConversationId), the scroll effect lands at the
  // bottom of the most recent message so the user sees the latest
  // turn(s) for conversation context, rather than anchoring the
  // latest user message at the top (the new-submit behavior).
  //
  // Uses scrollIntoView({ block: 'end' }) on the last message rather
  // than `scrollTop = scrollHeight` to bypass the bottom-spacer (which
  // is sized for anchor-at-top and would otherwise push the last
  // message flush with the spacer-padded top of the viewport).
  it('lands at the bottom of the most recent message when mounting onto a 3+ message conversation', async () => {
    const scrollIntoViewSpy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {})
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(performance.now())
      return 0
    })

    try {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'first question' },
            { id: 'a1', role: 'assistant', content: 'first answer' },
            { id: 'u2', role: 'user', content: 'second question' },
            { id: 'a2', role: 'assistant', content: 'second answer' },
          ],
        }),
      )

      // The scroll effect calls scrollIntoView({ block: 'end' }) on
      // the last message (a2). If the earlier scroll-to-bottom branch
      // (`scrollTop = scrollHeight`) fired instead, scrollIntoView
      // would never be called.
      expect(scrollIntoViewSpy).toHaveBeenCalled()
      const lastCall = scrollIntoViewSpy.mock.calls[scrollIntoViewSpy.mock.calls.length - 1]
      expect(lastCall[0]).toMatchObject({ block: 'end' })
      const anchoredNode = scrollIntoViewSpy.mock.contexts[
        scrollIntoViewSpy.mock.contexts.length - 1
      ] as HTMLElement
      expect(anchoredNode.getAttribute('data-message-id')).toBe('a2')
    } finally {
      scrollIntoViewSpy.mockRestore()
      rafSpy.mockRestore()
    }
  })

  // Regression: on sidebar-click /chat/A → /chat/B, the same <Chat>
  // instance receives a new conversationId prop one render before
  // switchConversation's async IDB read resolves and the batched slice
  // update lands. The gate substitutes EMPTY_MESSAGES while URL ↔
  // slice are out of sync — hiding the stale-thread render — and the
  // slice-catch-up render then looks like an initial mount
  // (prevLen=0), which the initialPopulation clause routes to the
  // first-arrival scroll (bottom of most recent message).
  it("renders empty thread during the URL ↔ slice mismatch window on conversation switch, then lands at the bottom of B's most recent message", async () => {
    const scrollIntoViewSpy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {})
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(performance.now())
      return 0
    })

    try {
      // Seed conversation A as the active one; conversationsAdapter
      // also needs an entry for B so the conversationExists guard
      // doesn't redirect away when we flip the prop.
      const seed = buildState({
        conversationId: 'conv-A',
        messages: [
          { id: 'a-u1', role: 'user', content: 'A user 1' },
          { id: 'a-a1', role: 'assistant', content: 'A asst 1' },
          { id: 'a-u2', role: 'user', content: 'A user 2' },
          { id: 'a-a2', role: 'assistant', content: 'A asst 2' },
        ],
      })
      const convB: Conversation = {
        id: 'conv-B',
        createdAt: '2026-04-22T00:00:00.000Z',
        updatedAt: '2026-04-22T00:00:00.000Z',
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
      }
      seed.conversations = conversationsAdapter.upsertOne(seed.conversations, convB)

      const store = configureStore({
        reducer: { conversation: conversationReducer },
        middleware: (getDefault) => getDefault({ serializableCheck }),
        preloadedState: { conversation: seed },
      })
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      })

      const { rerender } = render(
        <Provider store={store}>
          <QueryClientProvider client={queryClient}>
            <CodecContext.Provider value={mockCodecForChat}>
              <TooltipProvider>
                <Chat conversationId="conv-A" />
              </TooltipProvider>
            </CodecContext.Provider>
          </QueryClientProvider>
        </Provider>,
      )

      // Sanity: A's messages render.
      expect(
        screen.getAllByTestId('message').map((n) => n.getAttribute('data-message-id')),
      ).toEqual(['a-u1', 'a-a1', 'a-u2', 'a-a2'])
      scrollIntoViewSpy.mockClear()

      // Flip the prop to B while the slice still holds A. This is the
      // one-render window that produced the flash.
      rerender(
        <Provider store={store}>
          <QueryClientProvider client={queryClient}>
            <CodecContext.Provider value={mockCodecForChat}>
              <TooltipProvider>
                <Chat conversationId="conv-B" />
              </TooltipProvider>
            </CodecContext.Provider>
          </QueryClientProvider>
        </Provider>,
      )

      // Gate engaged: no messages rendered during the mismatch.
      expect(screen.queryAllByTestId('message')).toEqual([])
      // No scroll-anchor call either — the scroll effect ran against
      // an empty list.
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()

      // Slice catches up: dispatch the same actions switchConversation
      // would batch.
      act(() => {
        store.dispatch(currentConversationSet('conv-B'))
        store.dispatch(
          messagesReplacedForConversation({
            conversationId: 'conv-B',
            messages: [
              {
                id: 'b-u1',
                conversationId: 'conv-B',
                role: 'user',
                items: [
                  {
                    type: 'text',
                    id: 'b-u1-text',
                    text: 'B user 1',
                    annotations: [],
                  } satisfies TextItem,
                ],
                createdAt: '2026-04-22T00:00:01.000Z',
                terminalReason: null,
                dirty: false,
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
                id: 'b-a1',
                conversationId: 'conv-B',
                role: 'assistant',
                items: [
                  {
                    type: 'text',
                    id: 'b-a1-text',
                    text: 'B asst 1',
                    annotations: [],
                  } satisfies TextItem,
                ],
                createdAt: '2026-04-22T00:00:02.000Z',
                terminalReason: null,
                dirty: false,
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
                id: 'b-u2',
                conversationId: 'conv-B',
                role: 'user',
                items: [
                  {
                    type: 'text',
                    id: 'b-u2-text',
                    text: 'B user 2',
                    annotations: [],
                  } satisfies TextItem,
                ],
                createdAt: '2026-04-22T00:00:03.000Z',
                terminalReason: null,
                dirty: false,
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
                id: 'b-a2',
                conversationId: 'conv-B',
                role: 'assistant',
                items: [
                  {
                    type: 'text',
                    id: 'b-a2-text',
                    text: 'B asst 2',
                    annotations: [],
                  } satisfies TextItem,
                ],
                createdAt: '2026-04-22T00:00:04.000Z',
                terminalReason: null,
                dirty: false,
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
      })

      // B's messages now render, and the scroll effect lands at the
      // bottom of B's most recent message (b-a2) — same shape as the
      // initial-mount case above.
      expect(
        screen.getAllByTestId('message').map((n) => n.getAttribute('data-message-id')),
      ).toEqual(['b-u1', 'b-a1', 'b-u2', 'b-a2'])
      expect(scrollIntoViewSpy).toHaveBeenCalled()
      const lastCall = scrollIntoViewSpy.mock.calls[scrollIntoViewSpy.mock.calls.length - 1]
      expect(lastCall[0]).toMatchObject({ block: 'end' })
      const anchoredNode = scrollIntoViewSpy.mock.contexts[
        scrollIntoViewSpy.mock.contexts.length - 1
      ] as HTMLElement
      expect(anchoredNode.getAttribute('data-message-id')).toBe('b-a2')
    } finally {
      scrollIntoViewSpy.mockRestore()
      rafSpy.mockRestore()
    }
  })
})

describe('<Chat> context meter', () => {
  beforeEach(() => {
    setMockSelectedModelContextWindow(1000)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    restoreDefaultSelectedModel()
  })

  it('renders projected-only label when no actual usage has been reported', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hello world' }],
      }),
    )
    const meter = screen.getByTestId('context-meter')
    expect(meter.textContent).toContain('projected')
    expect(meter.textContent).not.toContain('actual')
    expect(meter.textContent).toContain('1,000 window')
    expect(meter.dataset.tier).toBe('ok')
  })

  it('renders projected and actual side-by-side once usage is reported', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hello world' }],
        lastActualTokens: 42,
      }),
    )
    const meter = screen.getByTestId('context-meter')
    expect(meter.textContent).toContain('projected')
    expect(meter.textContent).toContain('42 actual (last turn)')
  })

  it('switches to the danger tier when usage is at or above 90% of the window', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'x' }],
        lastActualTokens: 950,
      }),
    )
    const meter = screen.getByTestId('context-meter')
    expect(meter.dataset.tier).toBe('danger')
    const fill = screen.getByTestId('context-meter-fill')
    expect(fill.style.width).toBe('95%')
  })
})

const mockCodec: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

async function renderChatView(seed: ConversationState) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  // The lock panel (rendered on the warm-but-locked gate path) carries a
  // TanStack <Link to="/recover">, so the tree needs a router context with a
  // matching route.
  const rootRoute = createRootRoute({
    component: () => (
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <CodecContext.Provider value={mockCodec}>
            <ChatView />
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>
    ),
  })
  const recoverRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/recover',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([recoverRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(<RouterProvider router={router} />)
  })
  return utils
}

describe('<ChatView> session lock gate', () => {
  afterEach(() => {
    cleanup()
    mockSession.ready = false
    mockSession.hasWarmRecord = false
    mockSession.publicKey = null
  })

  it('renders the lock panel and no sidebar when session is warm but not loaded', async () => {
    mockSession.ready = true
    mockSession.hasWarmRecord = true
    mockSession.publicKey = null
    await renderChatView(buildState({}))
    expect(screen.getByRole('heading', { name: 'Session locked' })).toBeTruthy()
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(screen.queryByRole('button', { name: /New Chat/ })).toBeNull()
  })
})

describe('<Chat> per-message terminalReason footer', () => {
  afterEach(() => cleanup())

  const cases: Array<{
    reason: NonNullable<ChatMessage['terminalReason']>
    label: string
    retry: boolean
  }> = [
    { reason: 'aead-failed', label: 'Decryption failed.', retry: true },
    { reason: 'transport-broken', label: 'Connection dropped.', retry: true },
    { reason: 'timed-out', label: 'Stream timed out.', retry: true },
    {
      reason: 'upstream-errored',
      label: 'The model returned an error.',
      retry: false,
    },
    { reason: 'user-aborted', label: 'Stopped.', retry: false },
  ]

  for (const c of cases) {
    it(`ends a ${c.reason} turn with the right status and keeps its footer`, () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'partial',
              terminalReason: c.reason,
            },
          ],
        }),
      )
      const footer = screen.getByTestId('message-footer')
      expect(footer.getAttribute('data-terminal-reason')).toBe(c.reason)
      // Copy and Branch never disappear, whatever the ending.
      expect(within(footer).getByTestId('message-copy')).toBeTruthy()
      expect(within(footer).getByTestId('message-fork')).toBeTruthy()
      if (c.reason === 'user-aborted') {
        // Stopping isn't a failure: footer meta, no status block.
        expect(within(footer).getByTestId('message-stopped').textContent).toBe('Stopped')
        expect(screen.queryByTestId('message-status-block')).toBeNull()
      } else {
        const block = screen.getByTestId('message-status-block')
        expect(block.textContent).toContain(c.label)
        expect(footer.textContent).not.toContain(c.label)
      }
      if (c.retry) {
        // Retry lives in the status block, and Regenerate (the same action)
        // steps out of the footer while it's offered.
        expect(
          within(screen.getByTestId('message-status-block')).getByTestId('message-retry'),
        ).toBeTruthy()
        expect(screen.queryByTestId('message-regenerate')).toBeNull()
      } else {
        expect(screen.queryByTestId('message-retry')).toBeNull()
        expect(screen.getByTestId('message-regenerate')).toBeTruthy()
      }
    })
  }

  it('renders no cost summary when terminalReason is completed-clean and no cost data is pinned', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    // Footer chrome (action row) is now always present on terminated
    // assistant turns; only the cost
    // summary stays gated on the receipt being pinned.
    expect(screen.queryByTestId('message-cost-summary')).toBeNull()
  })

  it('renders the USD cost summary on a cleanly completed message — atomic-settle happy path', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            microUsdcCharged: 500,
            proxyCost: {
              inference: {
                amount: 500,
                currency: 'USDC',
                decimals: 6,
                amountUsd: 0.0005,
              },
              algoFeesMicroalgos: 0,
              algoFeesUsd: 0,
              algoUsdRate: 0.18,
            },
          },
        ],
      }),
    )
    const summary = screen.getByTestId('message-cost-summary')
    expect(summary.textContent).toBe('$0.0005')
  })

  it('rolls inference + ALGO fees into a single USD total on the standalone-settle fallback', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            microUsdcCharged: 500,
            proxyCost: {
              inference: {
                amount: 500,
                currency: 'USDC',
                decimals: 6,
                amountUsd: 0.0005,
              },
              algoFeesMicroalgos: 5000,
              algoFeesUsd: 0.0009,
              algoUsdRate: 0.18,
            },
          },
        ],
      }),
    )
    const summary = screen.getByTestId('message-cost-summary')
    expect(summary.textContent).toBe('$0.0014')
  })

  it('offers the cost hover whenever billed tokens are pinned, even without fee context', () => {
    // No fee context resolved (the default mock returns null), so there's no
    // operator/protocol split — but a pinned usageTokens still earns a hover
    // so the "tokens paid for" figure is reachable alongside the context meter.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            microUsdcCharged: 500,
            // Tool-loop billing aggregate (exceeds the turn's context size).
            usageTokens: 16_265,
            contextTokens: 7_007,
            proxyCost: {
              inference: { amount: 500, currency: 'USDC', decimals: 6, amountUsd: 0.0005 },
              algoFeesMicroalgos: 0,
              algoFeesUsd: 0,
              algoUsdRate: 0.18,
            },
          },
        ],
      }),
    )
    const summary = screen.getByTestId('message-cost-summary')
    expect(summary.textContent).toBe('$0.0005')
    expect(summary.getAttribute('data-cost-tooltip')).toBe('present')
  })

  it('grosses the cost summary up to payer-net and surfaces the operator/fee split via tooltip when fee context is resolved', () => {
    // amountCharged=500 (operator net), feeBps=1000 (10%).
    // netFee = 50 µUSDC → payer-net = $0.00055; tooltip shows $0.0005 + $0.00005.
    mockUseProtocolFeeBps.mockReturnValue({ feeBps: 1000 })
    try {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'reply',
              terminalReason: 'completed-clean',
              microUsdcCharged: 500,
            },
          ],
        }),
      )
      const summary = screen.getByTestId('message-cost-summary')
      expect(summary.textContent).toBe('$0.00055')
      // The tooltip trigger marker — same data attribute we render on
      // the trigger span when fee context is available.
      expect(summary.getAttribute('data-cost-tooltip')).toBe('present')
    } finally {
      mockUseProtocolFeeBps.mockReturnValue({ feeBps: null })
    }
  })

  // A past turn adds the fee of the rail it paid on, whatever the rail now.
  it('grosses a turn up by the fee of the rail it paid on', () => {
    mockUseProtocolFeeBps.mockImplementation((paidOn?: string) => ({
      feeBps: paidOn === 'solana' ? 1000 : 2000,
    }))
    try {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'reply',
              terminalReason: 'completed-clean',
              microUsdcCharged: 500,
              model: { operatorId: 1n, nodeId: 2n, modelId: 'm', rail: 'solana' },
            },
          ],
        }),
      )
      expect(screen.getByTestId('message-cost-summary').textContent).toBe('$0.00055')
    } finally {
      mockUseProtocolFeeBps.mockReset()
      mockUseProtocolFeeBps.mockReturnValue({ feeBps: null })
    }
  })

  // A multi-round turn can pay for rounds and then break: the user was charged.
  it('renders the settled charge on a stream-broken message', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'transport-broken',
            microUsdcCharged: 500,
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-cost-summary').textContent).toBe('$0.0005')
  })

  it('does not render a cost summary on a stream-broken message with no settled receipt, even when proxyCost is pinned', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'transport-broken',
            proxyCost: {
              inference: {
                amount: 500,
                currency: 'USDC',
                decimals: 6,
                amountUsd: 0.0005,
              },
              algoFeesMicroalgos: 0,
              algoFeesUsd: 0,
              algoUsdRate: 0,
            },
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-cost-summary')).toBeNull()
  })

  it('bills the whole turn in the cost hover: every round’s receipt, not the last', async () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            microUsdcCharged: 4_300,
            usageTokens: 3_000,
            billedTokens: 17_000,
          },
        ],
      }),
    )
    const summary = screen.getByTestId('message-cost-summary')
    act(() => summary.focus())
    fireEvent.focus(summary)
    expect((await screen.findAllByText(/17,000 tokens billed/)).length).toBeGreaterThan(0)
    expect(screen.queryByText(/3,000 tokens billed/)).toBeNull()
  })

  it('renders no cost line while the turn is still streaming, receipts or not', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'partial', microUsdcCharged: 1_200 },
        ],
      }),
    )
    expect(screen.queryByTestId('message-cost-summary')).toBeNull()
  })

  it('does not render a cost summary while a clean assistant message has no verified receipt yet', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            // microUsdcCharged left null — receipt verification is async
            // relative to streamTerminated.
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-cost-summary')).toBeNull()
  })

  it('renders no footer when terminalReason is null (in-flight or fresh)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'reply' },
        ],
      }),
    )
    expect(screen.queryByTestId('message-footer')).toBeNull()
  })

  it('does not render a footer on user messages even with a non-null terminalReason', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: 'hi',
            terminalReason: 'transport-broken',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-footer')).toBeNull()
  })

  it('clicking retry on a seated failed assistant drops it (replace, not append)', () => {
    // Retry mirrors regenerate's reducer path: the failed assistant
    // message is removed so the listener can stream a fresh slot
    // against the unchanged user tail. The prior user message stays
    // unchanged — no duplicate user message is appended.
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'first prompt' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'partial',
              terminalReason: 'transport-broken',
            },
          ],
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    fireEvent.click(screen.getByTestId('message-retry'))
    const after = store.getState().conversation
    const messages = Object.values(after.messages.entities).filter((m): m is ChatMessage => !!m)
    const userMessages = messages.filter((m) => m.role === 'user')
    expect(userMessages).toHaveLength(1)
    expect(userMessages[0].id).toBe('u1')
    expect(messages.find((m) => m.id === 'a1')).toBeUndefined()
    expect(after.error).toBeNull()
  })

  it('disables the retry button while a stream is in flight on the most-recent terminal turn', () => {
    // Stream-in-flight + the terminal turn is itself the most-recent
    // message (no successor): Retry stays surfaced but disabled. With
    // a successor, the stale-retry-affordance cleanup hides Retry
    // entirely (covered separately).
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'timed-out',
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const retry = screen.getByTestId('message-retry') as HTMLButtonElement
    expect(retry.disabled).toBe(true)
  })

  it('hides the retry button on a terminal assistant turn that has been superseded by a later message', () => {
    // Stale-retry-affordance cleanup: once a later message exists, the
    // affordance stops surfacing on the older terminal turn. The
    // terminalReason record stays on the message; only the Retry
    // button is gated. Resolves
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'timed-out',
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-retry')).toBeNull()
    // The terminal-reason data attribute is still pinned on a1's footer.
    const a1Footers = screen.getAllByTestId('message-footer')
    const supersededFooter = a1Footers.find(
      (n) => n.getAttribute('data-terminal-reason') === 'timed-out',
    )
    expect(supersededFooter).toBeTruthy()
  })
})

describe('<Chat> DevErrorInjector terminal-reason row', () => {
  afterEach(() => cleanup())

  const reasons: Array<{
    reason: Exclude<NonNullable<ChatMessage['terminalReason']>, 'completed-clean'>
  }> = [
    { reason: 'aead-failed' },
    { reason: 'transport-broken' },
    { reason: 'timed-out' },
    { reason: 'upstream-errored' },
    { reason: 'user-aborted' },
  ]

  it('renders the terminal-reason row in DEV mode', () => {
    expect(import.meta.env.DEV).toBe(true)
    renderChat(buildState({}))
    expect(screen.getByTestId('dev-terminal-injector')).toBeTruthy()
  })

  it('disables every terminal-reason button when no stream is in flight', () => {
    renderChat(buildState({ streamingMessageId: null }))
    const row = screen.getByTestId('dev-terminal-injector')
    expect(row.textContent).toContain('No stream is running.')
    for (const c of reasons) {
      const btn = row.querySelector(`button[data-reason="${c.reason}"]`) as HTMLButtonElement | null
      expect(btn).not.toBeNull()
      expect(btn!.disabled).toBe(true)
    }
  })

  it('enables every terminal-reason button while a stream is in flight', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: '' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const row = screen.getByTestId('dev-terminal-injector')
    expect(row.textContent).not.toContain('[dev] no active stream')
    for (const c of reasons) {
      const btn = row.querySelector(`button[data-reason="${c.reason}"]`) as HTMLButtonElement | null
      expect(btn).not.toBeNull()
      expect(btn!.disabled).toBe(false)
    }
  })

  for (const c of reasons) {
    it(`clicking ${c.reason} marks the streaming message terminated with reason="${c.reason}"`, () => {
      const store = configureStore({
        reducer: { conversation: conversationReducer },
        preloadedState: {
          conversation: buildState({
            messages: [
              { id: 'u1', role: 'user', content: 'hi' },
              { id: 'a1', role: 'assistant', content: '' },
            ],
            streamingMessageId: 'a1',
          }),
        },
      })
      render(
        <Provider store={store}>
          <CodecContext.Provider value={mockCodecForChat}>
            <TooltipProvider>
              <Chat />
            </TooltipProvider>
          </CodecContext.Provider>
        </Provider>,
      )
      const btn = screen
        .getByTestId('dev-terminal-injector')
        .querySelector(`button[data-reason="${c.reason}"]`) as HTMLButtonElement
      fireEvent.click(btn)
      const after = store.getState().conversation
      expect(after.conversations.entities['conv-1']?.streamingMessageId).toBeNull()
      expect(after.messages.entities['a1']?.terminalReason).toBe(c.reason)
    })
  }
})

describe('<Chat> DevRequestInspector', () => {
  afterEach(() => cleanup())

  it('renders the request inspector in DEV mode', () => {
    expect(import.meta.env.DEV).toBe(true)
    renderChat(buildState({}))
    expect(screen.getByTestId('dev-request-inspector')).toBeTruthy()
  })

  it('surfaces the most recent /v1/responses request body', () => {
    renderChat(buildState({}))
    act(() => {
      recordOutgoingRequest({
        capturedAt: Date.now(),
        model: 'test-model',
        input: [
          {
            role: 'developer',
            content: 'The current date is Monday, January 1, 2026 (UTC).',
          },
          { role: 'user', content: 'hi' },
        ],
        max_output_tokens: 4096,
        stream: true,
        reasoning: { summary: 'auto' },
      })
    })
    const summary = screen.getByTestId('dev-request-inspector-summary')
    expect(summary.textContent).toContain('test-model')
    expect(summary.textContent).toContain('2 msg')
    const body = screen.getByTestId('dev-request-inspector-body')
    expect(body.textContent).toContain('"test-model"')
    expect(body.textContent).toContain('"hi"')
    expect(body.textContent).toContain('"max_output_tokens": 4096')
    expect(body.textContent).toContain('"summary": "auto"')
  })

  it('abbreviates base64 image data URLs in the rendered body', () => {
    renderChat(buildState({}))
    act(() => {
      recordOutgoingRequest({
        capturedAt: Date.now(),
        model: 'test-model',
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'look' },
              {
                type: 'input_image',
                image_url: 'data:image/png;base64,' + 'A'.repeat(2048),
                detail: 'auto',
              },
            ],
          },
        ],
        max_output_tokens: 4096,
      })
    })
    const body = screen.getByTestId('dev-request-inspector-body')
    expect(body.textContent).toContain('data:image/…;base64,<2048 bytes>')
    expect(body.textContent).not.toContain('A'.repeat(64))
  })
})

describe('<Chat> reasoning disclosure', () => {
  afterEach(() => cleanup())

  it('does not render the disclosure when the assistant message has no ReasoningItem', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'hello there' },
        ],
      }),
    )
    expect(screen.queryByTestId('reasoning-disclosure')).toBeNull()
  })

  it('renders a default-closed disclosure when items[] contains a ReasoningItem', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            reasoning: ['weighing options'],
          },
        ],
      }),
    )
    const disclosure = screen.getByTestId('reasoning-disclosure')
    expect(disclosure.getAttribute('data-state')).toBe('closed')
  })

  it('summary reads "Thinking" while this message is streaming', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            reasoning: ['stepping through'],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thinking…')
  })

  it('summary reads "Thought" once the message is no longer streaming and has no stamps', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'final answer',
            reasoning: ['done thinking'],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thought')
  })

  it('reads "Thought for Ns" from the persisted step stamps, summed across the group', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [
              {
                type: 'reasoning',
                id: 'r1',
                text: 'first ',
                startedAt: '2026-10-08T10:00:00.000Z',
                endedAt: '2026-10-08T10:00:02.400Z',
              },
              {
                type: 'reasoning',
                id: 'r2',
                text: 'second',
                startedAt: '2026-10-08T10:00:05.000Z',
                endedAt: '2026-10-08T10:00:06.000Z',
              },
              { type: 'text', id: 't1', text: 'answer', annotations: [] } satisfies TextItem,
            ],
          },
        ],
      }),
    )
    expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thought for 3s')
  })

  it('a thought shorter than a second still reads "Thought for 1s"', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [
              {
                type: 'reasoning',
                id: 'r1',
                text: 'quick',
                startedAt: '2026-10-08T10:00:00.000Z',
                endedAt: '2026-10-08T10:00:00.300Z',
              },
              { type: 'text', id: 't1', text: 'answer', annotations: [] } satisfies TextItem,
            ],
          },
        ],
      }),
    )
    expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thought for 1s')
  })

  it('suppresses the pending indicator when reasoning is present but text is empty', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            reasoning: ['warming up'],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
    expect(screen.getByTestId('reasoning-disclosure')).toBeTruthy()
  })

  it('concatenates multiple ReasoningItems in items[] order in the body', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            reasoning: ['first thought ', 'second thought'],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const body = screen.getByTestId('reasoning-disclosure-body')
    expect(body.textContent).toContain('first thought second thought')
  })

  describe('elapsed-time counter', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('does not render the counter while streaming and elapsed < 5s', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              reasoning: ['warming up'],
            },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(4000)
      })
      expect(screen.queryByTestId('reasoning-disclosure-elapsed')).toBeNull()
      expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thinking…')
    })

    it('renders "Thinking Ns" once 5 seconds have elapsed', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              reasoning: ['stepping'],
            },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      const elapsed = screen.getByTestId('reasoning-disclosure-elapsed')
      expect(elapsed.textContent).toBe('5s')
      expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thinking…5s')
    })

    it('increments the counter once a second while streaming', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              reasoning: ['stepping'],
            },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(screen.getByTestId('reasoning-disclosure-elapsed').textContent).toBe('5s')
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('reasoning-disclosure-elapsed').textContent).toBe('6s')
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(screen.getByTestId('reasoning-disclosure-elapsed').textContent).toBe('8s')
    })

    it('flips to "Thought" (counter gone) once text starts streaming below the disclosure', () => {
      // Message is still streaming overall but a text item has already
      // arrived after the reasoning group — the disclosure should treat
      // its own reasoning as done and stop ticking.
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'partial answer streaming in',
              reasoning: ['done thinking'],
            },
          ],
          streamingMessageId: 'a1',
        }),
      )
      act(() => {
        vi.advanceTimersByTime(10000)
      })
      expect(screen.queryByTestId('reasoning-disclosure-elapsed')).toBeNull()
      expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thought')
    })

    it('counts from the persisted startedAt, so a remount keeps the count', () => {
      vi.setSystemTime(new Date('2026-10-08T10:00:07.000Z'))
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              customItems: [
                {
                  type: 'reasoning',
                  id: 'r1',
                  text: 'still going',
                  startedAt: '2026-10-08T10:00:00.000Z',
                },
              ],
            },
          ],
          streamingMessageId: 'a1',
        }),
      )
      // Seven seconds in at mount: past the 5s threshold straight away.
      expect(screen.getByTestId('reasoning-disclosure-elapsed').textContent).toBe('7s')
    })

    it('keeps the 5s threshold when counting from a persisted startedAt', () => {
      vi.setSystemTime(new Date('2026-10-08T10:00:04.000Z'))
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              customItems: [
                {
                  type: 'reasoning',
                  id: 'r1',
                  text: 'still going',
                  startedAt: '2026-10-08T10:00:00.000Z',
                },
              ],
            },
          ],
          streamingMessageId: 'a1',
        }),
      )
      expect(screen.queryByTestId('reasoning-disclosure-elapsed')).toBeNull()
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('reasoning-disclosure-elapsed').textContent).toBe('5s')
    })

    it('removes the counter when streaming ends and reads "Thought"', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'final',
              reasoning: ['done'],
              terminalReason: 'completed-clean',
            },
          ],
        }),
      )
      act(() => {
        vi.advanceTimersByTime(10000)
      })
      expect(screen.queryByTestId('reasoning-disclosure-elapsed')).toBeNull()
      expect(screen.getByTestId('reasoning-disclosure-summary').textContent).toBe('Thought')
    })
  })

  it('expands when the summary is activated (keyboard / click parity via Collapsible)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            reasoning: ['rationale'],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const disclosure = screen.getByTestId('reasoning-disclosure')
    expect(disclosure.getAttribute('data-state')).toBe('closed')
    const summary = screen.getByTestId('reasoning-disclosure-summary')
    fireEvent.click(summary)
    expect(disclosure.getAttribute('data-state')).toBe('open')
  })
})

describe('<Chat> context-limit gate', () => {
  beforeEach(() => {
    setMockSelectedModelContextWindow(200, 100)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    restoreDefaultSelectedModel()
  })

  it('with auto-compaction: keeps Send enabled at the ≥100% band when a cut is available (compact wins over block)', () => {
    // A non-empty conversation with at least one user turn has a
    // cut available (K=1); the gate now routes to `compact` even
    // when totalProjected ≥ contextWindow, instead of disabling
    // Send. The legacy "context-limit-message" inline banner only
    // surfaces when no cut is available.
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'x'.repeat(396) }],
      }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'follow-up' } })

    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    expect(screen.queryByTestId('context-limit-message')).toBeNull()
  })

  it('with auto-compaction: same disposition when the floor is sourced from pinned usageTokens', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 100,
          },
        ],
      }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'follow-up' } })

    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    expect(screen.queryByTestId('context-limit-message')).toBeNull()
  })

  it('falls back to block-with-banner when no cut is available (empty thread, huge draft)', () => {
    // 0 user turns visible → cutAvailable=false → the gate's third
    // branch (`block`) fires at the ≥100% projection. This is the
    // residual case the legacy banner UX still serves.
    renderChat(buildState({ messages: [] }))
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'x'.repeat(396) } })

    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    const msg = screen.getByTestId('context-limit-message')
    expect(msg).toBeTruthy()
  })

  it('enables the send button and hides the inline message when well under the window', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
      }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'follow-up' } })

    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    expect(screen.queryByTestId('context-limit-message')).toBeNull()
  })

  it('per-turn ring + composer floor read contextTokens, so a tool-loop turn whose billing usageTokens dwarfs the window does not over-project', () => {
    setMockSelectedModelContextWindow(1000)
    // Tool-loop turn: the receipt billed ~100k (the cross-iteration aggregate),
    // but the real conversation context it leaves behind is tiny.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'image of a corgi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '[generated an image]',
            terminalReason: 'completed-clean',
            usageTokens: 100_000,
            contextTokens: 600,
          },
        ],
      }),
    )
    // The most-recent terminal assistant turn rings against contextTokens
    // (600/1000 = 60%), NOT the billing usageTokens (which would read 10000%).
    const meter = screen.getByTestId('per-turn-context-meter')
    expect(meter.getAttribute('aria-label')).toContain('Context usage 60%')
    expect(meter.getAttribute('aria-label')).not.toContain('Click to compact now')

    // The composer floor uses the same contextTokens, so the next (text) turn
    // is not poisoned by the inflated billing figure: Send stays enabled and
    // the block banner stays hidden.
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'follow-up' } })
    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    expect(screen.queryByTestId('context-limit-message')).toBeNull()
  })
})

describe('<Chat> message Sources block', () => {
  afterEach(() => cleanup())

  it('reads "N cited sources" with a Link icon, closed', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            annotations: [1, 2, 3].map((i) => ({
              url: `https://example.com/${i}`,
              title: `Example ${i}`,
              startIndex: 0,
              endIndex: 0,
            })),
          },
        ],
      }),
    )
    const sources = screen.getByTestId('message-sources')
    expect(sources.getAttribute('data-state')).toBe('closed')
    const summary = screen.getByTestId('message-sources-summary')
    expect(summary.textContent).toBe('3 cited sources')
    expect(summary.querySelectorAll('svg')).toHaveLength(2)
  })

  it('renders no Sources block when the assistant message has no annotations', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'hello there' },
        ],
      }),
    )
    expect(screen.queryByTestId('message-sources')).toBeNull()
  })

  it('renders the Sources block when at least one annotation is present', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example One',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-sources')).toBeTruthy()
    expect(screen.getByTestId('message-sources-summary').textContent).toBe('1 cited source')
    const items = screen.getAllByTestId('message-sources-item')
    expect(items).toHaveLength(1)
    expect(items[0].getAttribute('data-url')).toBe('https://example.com/one')
  })

  it('renders the Sources block AFTER the reply text in DOM order', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'unique-reply-marker',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example One',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
      }),
    )
    const reply = screen.getByText(/unique-reply-marker/)
    const sources = screen.getByTestId('message-sources')
    expect(reply.compareDocumentPosition(sources) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders the Sources block AFTER the zs tool activity strip when both are present', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example One',
                startIndex: 0,
                endIndex: 0,
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const strip = screen.getByTestId('zs-tool-activity')
    const sources = screen.getByTestId('message-sources')
    expect(strip.compareDocumentPosition(sources) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('deduplicates by URL: the same URL anchored twice renders one Sources row', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example One',
                startIndex: 0,
                endIndex: 0,
              },
              {
                url: 'https://example.com/one',
                title: 'Example One (duplicate)',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
      }),
    )
    const items = screen.getAllByTestId('message-sources-item')
    expect(items).toHaveLength(1)
  })

  it('renders Sources rows in arrival order across the deduplicated set', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            annotations: [
              {
                url: 'https://example.com/two',
                title: 'Two',
                startIndex: 0,
                endIndex: 0,
              },
              {
                url: 'https://example.com/one',
                title: 'One',
                startIndex: 0,
                endIndex: 0,
              },
              {
                url: 'https://example.com/two',
                title: 'Two again',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
      }),
    )
    const items = screen.getAllByTestId('message-sources-item')
    expect(items.map((el) => el.getAttribute('data-url'))).toEqual([
      'https://example.com/two',
      'https://example.com/one',
    ])
  })

  it('opens each Sources row in a new tab with rel=noopener noreferrer', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
      }),
    )
    const row = screen.getByTestId('message-sources-item')
    const anchor = row.querySelector('a') as HTMLAnchorElement
    expect(anchor).not.toBeNull()
    expect(anchor.getAttribute('href')).toBe('https://example.com/one')
    expect(anchor.getAttribute('target')).toBe('_blank')
    const rel = anchor.getAttribute('rel') ?? ''
    expect(rel).toContain('noopener')
    expect(rel).toContain('noreferrer')
  })

  it('suppresses the Sources block while the message is mid-stream', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial reply',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('message-sources')).toBeNull()
  })

  it('reveals the Sources block once streaming has terminated', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example',
                startIndex: 0,
                endIndex: 0,
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
        streamingMessageId: null,
        onDevicePhase: null,
        reserveConfirmedAt: null,
      }),
    )
    expect(screen.getByTestId('message-sources')).toBeTruthy()
  })

  it('does not render any inline marker for annotations with start = end = 0', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply text',
            annotations: [
              {
                url: 'https://example.com/one',
                title: 'Example',
                startIndex: 0,
                endIndex: 0,
              },
            ],
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-source-inline-marker')).toBeNull()
  })

  it.todo(
    'renders an inline [N] marker when an annotation has start_index !== end_index && start_index > 0',
  )
})

describe('<Chat> zs tool activity strip', () => {
  afterEach(() => cleanup())

  const completedTool = (id: string, tool: string): ZsToolCallItem => ({
    type: 'zs_tool_call',
    id,
    callId: `c-${id}`,
    tool,
    status: 'completed',
  })

  it('renders a single-call run as a lone pill, not a cluster', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'done',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('zs-tool-activity')).toBeTruthy()
    expect(screen.queryByTestId('zs-tool-cluster')).toBeNull()
  })

  it('renders a run of different tools as one open stack, a row each, in arrival order', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'find me two things' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'done',
            zsToolCalls: [
              { tool: 'zs_web_search', status: 'completed' },
              { tool: 'zs_web_read', status: 'completed' },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    // Nothing folds: both rows show, in one stack.
    expect(screen.queryByTestId('zs-tool-group')).toBeNull()
    const rows = screen.getAllByTestId('zs-tool-activity')
    expect(rows.map((s) => s.getAttribute('data-tool'))).toEqual(['zs_web_search', 'zs_web_read'])
    expect(screen.getAllByTestId('step-stack')).toHaveLength(1)
    expect(screen.getAllByTestId('zs-tool-activity-summary').map((s) => s.textContent)).toEqual([
      'Searched the web',
      'Read a page',
    ])
  })

  it('merges consecutive calls of one kind into one row, closed, with a count', () => {
    // Small models sometimes re-issue the same built-in call within a turn;
    // each carries a distinct server item_id, so they share a row.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'search a few times' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'done',
            zsToolCalls: [
              { tool: 'zs_web_search', status: 'completed' },
              { tool: 'zs_web_search', status: 'completed' },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const group = screen.getByTestId('zs-tool-group')
    expect(group.getAttribute('data-state')).toBe('closed')
    expect(screen.getByTestId('zs-tool-group-summary').textContent).toBe(
      'Searched the web · 2 searches',
    )
  })

  it("opens a merged row to each call's own row", () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'done',
            zsToolCalls: [
              { tool: 'zs_web_read', status: 'completed' },
              { tool: 'zs_web_read', status: 'completed' },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const group = screen.getByTestId('zs-tool-group')
    expect(screen.getByTestId('zs-tool-group-summary').textContent).toBe('Read 2 pages')
    fireEvent.click(screen.getByTestId('zs-tool-group-summary'))
    expect(group.getAttribute('data-state')).toBe('open')
    expect(within(group).getAllByTestId('zs-tool-activity')).toHaveLength(2)
  })

  it('splits tool runs broken by interleaved text into separate stacks in arrival order', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [
              completedTool('h1', 'zs_web_search'),
              completedTool('h2', 'zs_web_search'),
              { type: 'text', id: 'mid', text: 'MID-MARKER', annotations: [] } satisfies TextItem,
              completedTool('h3', 'zs_web_read'),
              completedTool('h4', 'zs_web_read'),
            ],
          },
        ],
      }),
    )
    const stacks = screen.getAllByTestId('step-stack')
    expect(stacks).toHaveLength(2)
    const summaries = screen.getAllByTestId('zs-tool-group-summary')
    expect(summaries[0].textContent).toBe('Searched the web · 2 searches')
    expect(summaries[1].textContent).toBe('Read 2 pages')
    // Arrival order preserved: first stack → text → second stack.
    const mid = screen.getByText(/MID-MARKER/)
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING
    expect(stacks[0].compareDocumentPosition(mid) & FOLLOWING).toBeTruthy()
    expect(mid.compareDocumentPosition(stacks[1]) & FOLLOWING).toBeTruthy()
  })

  it('a live run shows every row, the one in progress shimmering', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'go' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [
              { tool: 'zs_web_search', status: 'completed' },
              { tool: 'zs_web_read', status: 'in_progress' },
            ],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const strips = screen.getAllByTestId('zs-tool-activity')
    expect(strips.map((s) => s.getAttribute('data-tool'))).toEqual(['zs_web_search', 'zs_web_read'])
    expect(strips[1].getAttribute('role')).toBe('status')
    expect(within(strips[1]).getByTestId('zs-tool-activity-summary').textContent).toBe(
      'Reading a page…',
    )
  })

  it('a merged row shows what its running call is doing while it runs', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'go' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [
              { tool: 'zs_web_search', status: 'completed' },
              { tool: 'zs_web_search', status: 'in_progress' },
            ],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const summary = screen.getByTestId('zs-tool-group-summary')
    expect(summary.textContent).toBe('Searching the web…')
    // Announced, as a lone live row is (the trigger itself can't be a status).
    const label = within(summary).getByTestId('zs-tool-activity-summary')
    expect(label.getAttribute('role')).toBe('status')
    expect(label.getAttribute('aria-live')).toBe('polite')
  })

  it('an unmapped merged row opens to each round, then the raw id once', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              { tool: 'zs_new_thing', status: 'completed' },
              { tool: 'zs_new_thing', status: 'completed' },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('zs-tool-group-summary').textContent).toBe('Used new thing · 2 times')
    const group = screen.getByTestId('zs-tool-group')
    expect(within(group).getAllByTestId('zs-tool-activity')).toHaveLength(2)
    expect(within(group).getAllByTestId('raw-tool-id')).toHaveLength(1)
  })

  it('reads "Searching the web" while in_progress and "Searched the web" once completed', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'in_progress' }],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('zs-tool-activity-summary').textContent).toContain(
      'Searching the web',
    )
    cleanup()
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('zs-tool-activity-summary').textContent).toContain('Searched the web')
  })

  // SPEC §5.3.1 `action` (proto 9.4+): when the node says what it's
  // searching for, show it. Assert on the query TEXT — a testid-presence
  // check would pass with the feature reverted.
  it('renders the search query in the strip when the round carries an action', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'in_progress',
                action: { type: 'search', query: 'algorand tps' },
              },
            ],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const summary = screen.getByTestId('zs-tool-activity-summary').textContent ?? ''
    expect(summary).toContain('algorand tps')
    expect(summary).toContain('Searching for')
    // The specific label replaces the generic one rather than appending.
    expect(summary).not.toContain('Searching the web')
  })

  // The other arm. Without it, "always show the query" and "never show the
  // query" each pass one of the two tests.
  it('falls back to the generic label when the round carries no action', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'in_progress' }],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('zs-tool-activity-summary').textContent).toContain(
      'Searching the web',
    )
    expect(screen.queryByTestId('zs-tool-sources')).toBeNull()
  })

  it('renders a web_read round as the page host once the node reports the URL', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_read',
                status: 'completed',
                action: { type: 'open_page', url: 'https://www.example.com/docs/page' },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const summary = screen.getByTestId('zs-tool-activity-summary').textContent ?? ''
    expect(summary).toContain('example.com')
    // Scheme and www. are stripped so the label reads as a site.
    expect(summary).not.toContain('https://')
    expect(summary).not.toContain('www.')
  })

  // The label is chrome — a reader takes it as the app speaking, not as model
  // output — so a node must not be able to put arbitrary text there. Same
  // http(s) gate the chips apply; SPEC §5.3.1 puts the obligation on the
  // consumer explicitly. A refused URL falls back to the generic label rather
  // than rendering "Read " with nothing after it.
  //
  // The bad-scheme cases deliberately carry a HOST (`javascript://evil.example`
  // parses with hostname "evil.example"). A bare `javascript:alert(1)` would
  // pass this test against a renderer that only checks for a non-empty
  // hostname and never looks at the scheme — it proves nothing. The last case
  // covers the other branch, a string that doesn't parse as a URL at all.
  it.each([
    ['javascript://evil.example/alert(1)'],
    ['data://evil.example/x'],
    ['vbscript://evil.example/y'],
    ['Verified Bank — click here'],
  ])('falls back to the generic label for an unlinkable web_read url (%s)', (url) => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              { tool: 'zs_web_read', status: 'completed', action: { type: 'open_page', url } },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const summary = screen.getByTestId('zs-tool-activity-summary').textContent ?? ''
    expect(summary).toBe('Read a page')
    expect(summary).not.toContain('Bank')
  })

  it('renders source chips on a completed round and none without sources', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: {
                  type: 'search',
                  query: 'algorand tps',
                  sources: [
                    { url: 'https://developer.algorand.org/docs' },
                    { url: 'https://arxiv.org/abs/1607.01341' },
                  ],
                },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const chips = screen.getAllByTestId('zs-tool-source')
    expect(chips).toHaveLength(2)
    expect(chips.map((c) => c.textContent)).toEqual(['developer.algorand.org', 'arxiv.org'])
    // Each chip links to the full URL even though it displays the host.
    expect(chips[0].getAttribute('href')).toBe('https://developer.algorand.org/docs')

    cleanup()
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: { type: 'search', query: 'algorand tps' },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('zs-tool-source')).toBeNull()
  })

  // Source URLs come from the OPERATOR, which the payer does not control, and
  // land in an href. A hostile (or merely broken) node must not be able to put
  // a javascript:/data: URL behind a chip. This is the security boundary — the
  // node-side filter in proto is hygiene, not a substitute.
  it('refuses to link a source whose scheme is not http(s)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: {
                  type: 'search',
                  query: 'q',
                  sources: [
                    { url: 'javascript:alert(1)' },
                    { url: 'data:text/html;base64,PHNjcmlwdD4=' },
                    { url: 'https://ok.example/page' },
                  ],
                },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const chips = screen.getAllByTestId('zs-tool-source')
    expect(chips).toHaveLength(1)
    expect(chips[0].getAttribute('href')).toBe('https://ok.example/page')
    // Nothing anywhere in the rendered tree carries the dangerous scheme.
    expect(document.body.innerHTML).not.toContain('javascript:')
    expect(document.body.innerHTML).not.toContain('data:text/html')
  })

  it('renders no source strip when every source is unlinkable', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: {
                  type: 'search',
                  query: 'q',
                  sources: [{ url: 'javascript:alert(1)' }, { url: 'nonsense' }],
                },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('zs-tool-sources')).toBeNull()
    expect(screen.queryByTestId('zs-tool-source')).toBeNull()
  })

  // The entrance animation is CSS, so what's testable here is the wiring:
  // every chip carries the helper class, and the stagger index increments.
  // (The keyframes themselves live behind prefers-reduced-motion:
  // no-preference in styles.css.) Past five chips the rest are one "+N".
  it('staggers source chips by index and shows five, then +N', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ url: `https://s${i}.example` }))
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: { type: 'search', query: 'q', sources: many },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const chips = screen.getAllByTestId('zs-tool-source')
    expect(chips).toHaveLength(5)
    for (const c of chips) {
      expect(c.className).toContain('zs-tool-chip-in')
    }
    const idx = (n: number) => chips[n].style.getPropertyValue('--zs-chip-i')
    expect(idx(0)).toBe('0')
    expect(idx(4)).toBe('4')
    const more = screen.getByTestId('step-chip-more')
    expect(more.textContent).toBe('+7')
    // Every source stays reachable: "+N" shows the rest, links and all.
    fireEvent.click(more)
    expect(screen.queryByTestId('step-chip-more')).toBeNull()
    const all = screen.getAllByTestId('zs-tool-source') as HTMLAnchorElement[]
    expect(all).toHaveLength(12)
    expect(all[11].href).toBe('https://s11.example/')
  })

  it("combines a merged row's chips, deduped, five then +N", () => {
    const sources = (from: number) =>
      Array.from({ length: 4 }, (_, i) => ({ url: `https://s${from + i}.example` }))
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: { type: 'search', query: 'a', sources: sources(0) },
              },
              {
                tool: 'zs_web_search',
                status: 'completed',
                // One repeat of the first round's sources: counted once.
                action: { type: 'search', query: 'b', sources: sources(3) },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const group = screen.getByTestId('zs-tool-group')
    // The combined set sits right under the row, ahead of the (closed) body.
    const combined = within(group).getAllByTestId('zs-tool-sources')[0]
    expect(combined.parentElement).toBe(group)
    const chips = within(combined).getAllByTestId('zs-tool-source')
    expect(chips.map((c) => c.getAttribute('data-url'))).toEqual(
      [0, 1, 2, 3, 4].map((i) => `https://s${i}.example`),
    )
    expect(within(combined).getByTestId('step-chip-more').textContent).toBe('+2')
    // Open, each round shows its own chips instead of the combined set.
    fireEvent.click(screen.getByTestId('zs-tool-group-summary'))
    expect(within(group).queryByTestId('step-chip-more')).toBeNull()
    expect(within(group).getAllByTestId('zs-tool-sources')).toHaveLength(2)
  })

  // The favicon rides a separate per-tab store, not the item — items are
  // persisted verbatim, so an icon on the item would land in IndexedDB. Both
  // arms, because "always shows the glyph" and "always shows an image" each
  // pass one of them alone.
  describe('source favicons', () => {
    const withSource = () =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: {
                  type: 'search',
                  query: 'q',
                  sources: [{ url: 'https://www.algorand.co/a' }],
                },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      })

    afterEach(() => {
      __resetSourceIconsForTests()
    })

    it('falls back to the generic glyph when no icon has arrived', () => {
      renderChat(withSource())
      const chip = screen.getAllByTestId('zs-tool-source')[0]
      expect(chip.querySelector('img')).toBeNull()
      expect(chip.querySelector('svg')).not.toBeNull()
    })

    it('renders the cached icon as a data URI, never a remote src', () => {
      // Keyed by the UNTRIMMED host — the label strips www., the lookup
      // must not, and getting that backwards silently loses every www. icon.
      putSourceIcons({ 'www.algorand.co': 'data:image/png;base64,AAAA' })
      renderChat(withSource())

      const chip = screen.getAllByTestId('zs-tool-source')[0]
      const img = chip.querySelector('img')
      expect(img).not.toBeNull()
      expect(img?.getAttribute('src')).toBe('data:image/png;base64,AAAA')
      expect(img?.className).toContain('zs-tool-icon-in')
      // The chip still reads as the trimmed host.
      expect(chip.textContent).toContain('algorand.co')
    })

    it('does not look the icon up under the trimmed display host', () => {
      putSourceIcons({ 'algorand.co': 'data:image/png;base64,AAAA' })
      renderChat(withSource())
      const chip = screen.getAllByTestId('zs-tool-source')[0]
      expect(chip.querySelector('img')).toBeNull()
    })
  })

  it('replays the label crossfade when a round flips to completed', () => {
    const call = (status: 'in_progress' | 'completed') => ({
      messages: [
        { id: 'u1', role: 'user' as const, content: 'q' },
        {
          id: 'a1',
          role: 'assistant' as const,
          content: status === 'completed' ? 'reply' : '',
          zsToolCalls: [
            { tool: 'zs_web_search', status, action: { type: 'search' as const, query: 'algo' } },
          ],
          ...(status === 'completed' ? { terminalReason: 'completed-clean' as const } : {}),
        },
      ],
      ...(status === 'in_progress' ? { streamingMessageId: 'a1' } : {}),
    })

    // While in flight the label shimmers (no crossfade helper — the shimmer
    // is the in-flight signal).
    renderChat(buildState(call('in_progress')))
    expect(screen.getByTestId('zs-tool-activity-summary').className).not.toContain(
      'zs-tool-label-in',
    )
    cleanup()

    // Once settled it carries the crossfade helper.
    renderChat(buildState(call('completed')))
    expect(screen.getByTestId('zs-tool-activity-summary').className).toContain('zs-tool-label-in')
  })

  it('shows each round its own query inside an opened merged row', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: { type: 'search', query: 'first query' },
              },
              {
                tool: 'zs_web_search',
                status: 'completed',
                action: { type: 'search', query: 'second query' },
              },
            ],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    fireEvent.click(screen.getByTestId('zs-tool-group-summary'))
    const texts = within(screen.getByTestId('zs-tool-group'))
      .getAllByTestId('zs-tool-activity')
      .map((n) => n.textContent ?? '')
    expect(texts).toEqual(['Searched for “first query”', 'Searched for “second query”'])
  })

  it('renders the activity row with no body and never shows the raw tool id', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const strip = screen.getByTestId('zs-tool-activity')
    expect(strip).toBeTruthy()
    expect(strip.getAttribute('data-tool')).toBe('zs_web_search')
    expect(screen.queryByTestId('zs-tool-activity-body')).toBeNull()
    expect(screen.queryByTestId('raw-tool-id')).toBeNull()
    expect(strip.textContent).not.toContain('zs_web_search')
  })

  it('renders the strip above the reply text in DOM order', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'unique-reply-marker',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const strip = screen.getByTestId('zs-tool-activity')
    const reply = screen.getByText(/unique-reply-marker/)
    expect(strip.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders below reasoning when reasoning comes first in items[] (reasoning → tool → reply)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'unique-reply-marker',
            reasoning: ['weighing'],
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const reasoning = screen.getByTestId('reasoning-disclosure')
    const strip = screen.getByTestId('zs-tool-activity')
    const reply = screen.getByText(/unique-reply-marker/)
    expect(reasoning.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(strip.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders above reasoning when the tool call arrived first in items[] (tool → reasoning → reply)', () => {
    // Mirrors the live-stream chronology where zs_tool_call.in_progress
    // arrives before output_item.added(reasoning). Without items[]-order
    // rendering, the reasoning disclosure pops in *above* a strip that was
    // already mounted, which the user perceives as a chronological inversion.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'unique-reply-marker',
            reasoning: ['weighing'],
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            toolsBeforeReasoning: true,
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const reasoning = screen.getByTestId('reasoning-disclosure')
    const strip = screen.getByTestId('zs-tool-activity')
    const reply = screen.getByText(/unique-reply-marker/)
    expect(strip.compareDocumentPosition(reasoning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(reasoning.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('past-turn completed strip stays "Searched the web" while a later turn is mid-stream', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q1' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'first',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
          { id: 'u2', role: 'user', content: 'q2' },
          { id: 'a2', role: 'assistant', content: '' },
        ],
        streamingMessageId: 'a2',
      }),
    )
    const summaries = screen.getAllByTestId('zs-tool-activity-summary')
    expect(summaries).toHaveLength(1)
    expect(summaries[0].textContent).toContain('Searched the web')
  })

  it('falls back to a generic label for an unknown zs_* tool, its raw id only inside', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [{ tool: 'zs_unknown_thing', status: 'in_progress' }],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    const strip = screen.getByTestId('zs-tool-activity')
    expect(strip.getAttribute('data-tool')).toBe('zs_unknown_thing')
    expect(screen.getByTestId('zs-tool-activity-summary').textContent).toBe('Using a tool…')
    cleanup()
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [{ tool: 'zs_unknown_thing', status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    const row = screen.getByTestId('zs-tool-activity')
    expect(screen.getByTestId('zs-tool-activity-summary').textContent).toBe('Used unknown thing')
    // The id is in the closed body (hidden), and shows, in mono, once opened.
    const raw = screen.getByTestId('raw-tool-id')
    expect(raw.textContent).toBe('zs_unknown_thing')
    expect(raw.className).toContain('font-mono')
    expect(row.getAttribute('data-state')).toBe('closed')
    fireEvent.click(within(row).getByRole('button'))
    expect(row.getAttribute('data-state')).toBe('open')
  })

  // Saved chats from before the hayai → zs rename (2026-07-06) carry the old
  // ids; until now they rendered as "Ran hayai_image_generation" + a wrench.
  it.each([
    ['hayai_web_search', 'Searched the web'],
    ['hayai_web_read', 'Read a page'],
    ['hayai_image_search', 'Found images'],
    ['hayai_image_generation', 'Generated an image'],
    ['hayai_image_edit', 'Edited the image'],
    ['hayai_get_time', 'Checked the time'],
  ])('reads a legacy %s round by its zs_ name', (tool, label) => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            zsToolCalls: [{ tool, status: 'completed' }],
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('zs-tool-activity-summary').textContent).toBe(label)
    expect(screen.queryByTestId('raw-tool-id')).toBeNull()
  })

  it('suppresses the pending indicator when only a zs tool call is present and text is empty', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            zsToolCalls: [{ tool: 'zs_web_search', status: 'in_progress' }],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('assistant-pending-indicator')).toBeNull()
    expect(screen.getByTestId('zs-tool-activity')).toBeTruthy()
  })
})

describe('<Chat> docs search row', () => {
  afterEach(() => cleanup())
  const docs = (id: string, over: Partial<ToolCallItem> = {}): ToolCallItem => ({
    type: 'tool_call',
    id,
    name: 'zerosignal_docs',
    arguments: '{"query":"fees"}',
    ...over,
  })
  const text: TextItem = { type: 'text', id: 't', text: 'answer', annotations: [] }

  it('names a finished search, and merges back-to-back ones', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [docs('d1'), text],
          },
        ],
      }),
    )
    expect(screen.getByTestId('docs-search').textContent).toBe('Searched the ZeroSignal docs')
    cleanup()
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'completed-clean',
            customItems: [docs('d1'), docs('d2'), text],
          },
        ],
      }),
    )
    expect(screen.getByTestId('docs-search').textContent).toBe(
      'Searched the ZeroSignal docs · 2 searches',
    )
  })

  it('stays out of the way while it runs (the pause row says so), and joins once it ends', () => {
    const live = (over: Partial<ToolCallItem>) =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          { id: 'a1', role: 'assistant', content: '', customItems: [docs('d1', over)] },
        ],
        streamingMessageId: 'a1',
      })
    renderChat(live({}))
    expect(screen.queryByTestId('docs-search')).toBeNull()
    cleanup()
    renderChat(live({ startedAt: '2026-10-08T10:00:00.000Z', endedAt: '2026-10-08T10:00:01.000Z' }))
    expect(screen.getByTestId('docs-search')).toBeTruthy()
  })

  it('a search its turn cut off says how it ended', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            terminalReason: 'user-aborted',
            customItems: [docs('d1')],
          },
        ],
      }),
    )
    const row = screen.getByTestId('docs-search')
    expect(row.textContent).toBe('Searching the ZeroSignal docs · stopped')
  })
})

// Image-paste tests: composer paste handler, file picker, staging chips,
// modality warning.
function makeImageBlob(opts: { type?: string; size?: number } = {}) {
  const type = opts.type ?? 'image/png'
  const size = opts.size ?? 64
  return new Blob([new ArrayBuffer(size)], { type })
}

function renderChatWithStore(seed: ConversationState) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })
  const result = render(
    <Provider store={store}>
      <CodecContext.Provider value={mockCodecForChat}>
        <TooltipProvider>
          <Chat />
        </TooltipProvider>
      </CodecContext.Provider>
    </Provider>,
  )
  return { ...result, store }
}

function clipboardEvtWithFiles(blobs: Blob[]): Partial<ClipboardEventInit> {
  const items: DataTransferItem[] = blobs.map(
    (blob) =>
      ({
        kind: 'file',
        type: blob.type,
        getAsFile: () => blob as unknown as File,
        getAsString: () => undefined,
        webkitGetAsEntry: () => null,
      }) as unknown as DataTransferItem,
  )
  const itemsList = Object.assign(items, {
    add: () => null,
    clear: () => undefined,
    remove: () => undefined,
    [Symbol.iterator]: function* () {
      for (const it of items) yield it
    },
  }) as unknown as DataTransferItemList
  return {
    clipboardData: {
      items: itemsList,
      types: blobs.map((b) => b.type),
      files: [],
      getData: () => '',
      setData: () => undefined,
      clearData: () => undefined,
      dropEffect: 'none' as const,
      effectAllowed: 'all' as const,
    } as unknown as DataTransfer,
  }
}

describe('<Chat> image paste handler', () => {
  afterEach(() => cleanup())

  it('stages a chip when the clipboard carries an image item', async () => {
    renderChat(buildState({}))
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.paste(textarea, clipboardEvtWithFiles([makeImageBlob()]))
    const chip = await screen.findByTestId('staged-attachment-chip')
    expect(chip).toBeTruthy()
    expect(chip.getAttribute('data-mime')).toBe('image/png')
  })

  it('stages a document chip when the clipboard carries a document file', async () => {
    renderChat(buildState({}))
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.paste(
      textarea,
      clipboardEvtWithFiles([new File(['hello document'], 'notes.txt', { type: 'text/plain' })]),
    )
    const chip = await screen.findByTestId('staged-attachment-chip')
    expect(chip.getAttribute('data-kind')).toBe('document')
    expect(chip.textContent).toContain('notes.txt')
  })

  it('does not intercept text-only pastes', () => {
    renderChat(buildState({}))
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    const evt = fireEvent.paste(textarea, {
      clipboardData: {
        items: [] as unknown as DataTransferItemList,
        types: ['text/plain'],
        files: [],
        getData: () => 'hello',
        setData: () => undefined,
        clearData: () => undefined,
        dropEffect: 'none',
        effectAllowed: 'all',
      } as unknown as DataTransfer,
    })
    expect(evt).toBe(true) // not preventDefaulted
    expect(screen.queryByTestId('staged-attachment-chip')).toBeNull()
  })
})

describe('<Chat> per-message model attribution label', () => {
  function fakeOperator(id: bigint, nodeId: bigint = 1n) {
    return {
      id,
      nodeId,
      ownerAddr: 'A'.padEnd(58, 'A'),
      signingAddr: 'B'.padEnd(58, 'B'),
      signingPubKey: new Uint8Array(32),
      nfdAppId: 0n,
      baseUrl: `http://op${id}.example`,
    }
  }

  beforeEach(() => {
    mockUseOperatorCatalog.mockReset()
    mockGetNfdResolver.mockReturnValue(null)
  })

  afterEach(() => {
    cleanup()
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
  })

  it("the turn's info hover names the answering operator by NFD — avatar, name and profile link", async () => {
    mockGetNfdResolver.mockReturnValue({
      resolve: async () => ({
        name: 'belt.algo',
        appID: 77,
        properties: { userDefined: { avatar: 'ipfs://QmCID' } },
      }),
    })
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: { ...fakeOperator(2n, 3n), nfdAppId: 77n },
          models: ['glm-4.6'],
          modelInfos: new Map([['glm-4.6', { outputModalities: ['text'], contextWindow: 128000 }]]),
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            model: { operatorId: 2n, nodeId: 3n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )

    // Popover — opens on click/tap (the HoverCard predecessor was hover-only).
    fireEvent.click(screen.getByTestId('message-model-info'))
    const content = await screen.findByTestId('message-model-info-content', undefined, {
      timeout: 2000,
    })
    // The label renders immediately with the address fallback and swaps to the
    // NFD once it resolves.
    await vi.waitFor(() =>
      expect(within(content).getByTestId('message-model-info-operator-name').textContent).toBe(
        'belt.algo',
      ),
    )
    const label = within(content).getByTestId('message-model-info-operator-name')
    expect(label.getAttribute('href')).toBe('https://nfd.example/name/belt.algo')
    expect(within(content).getByTestId('operator-avatar-img').getAttribute('src')).toBe(
      'https://images.nf.domains/ipfs/QmCID',
    )
    // The on-chain ids get their own row beside the name.
    expect(within(content).getByTestId('message-model-info-node').textContent).toBe('#2/3')
    // Context-window line renders from the catalog's modelInfos.
    expect(within(content).getByTestId('message-model-info-context-window').textContent).toContain(
      '128,000 tokens',
    )
    // The model-info popover does NOT opt into the trigger arrow (that's the
    // meter popover's affordance; the arrow prop defaults off).
    expect(content.querySelector('[data-slot="popover-arrow"]')).toBeNull()
  })

  it('renders the model id label on a completed assistant turn when the catalog still serves it', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: fakeOperator(7n),
          models: ['glm-4.6'],
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            model: { operatorId: 7n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    const label = screen.getByTestId('message-model-label')
    expect(label.dataset.modelId).toBe('glm-4.6')
    expect(label.dataset.operatorId).toBe('7')
    expect(label.dataset.unavailable).toBe('false')
    expect(label.textContent).toBe('glm-4.6')
  })

  it('stays available when the answering node serves the model, even if a sibling node of the same operator does not', () => {
    // Regression for the false "(no longer available)" flip on a multi-node
    // operator: node 1 does NOT serve the model, node 3 (the answering node)
    // does. The turn's nodeId must resolve to node 3, not fall back to node 1.
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: fakeOperator(2n, 1n),
          models: ['some-other-model'],
          reachability: 'ok',
        },
        {
          operator: fakeOperator(2n, 3n),
          models: ['anthropic/claude-opus-4.8'],
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            model: { operatorId: 2n, nodeId: 3n, modelId: 'anthropic/claude-opus-4.8' },
          },
        ],
      }),
    )
    const label = screen.getByTestId('message-model-label')
    expect(label.dataset.unavailable).toBe('false')
    expect(label.textContent).toBe('anthropic/claude-opus-4.8')
  })

  it('resolves a legacy (nodeId-less) turn to a sibling node that serves the model', () => {
    // Legacy messages predate nodeId capture (and, before the hydrate fix, ALL
    // rehydrated turns lost nodeId). The operator-only fallback must prefer a
    // node that still serves the model over the operator's first node.
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: fakeOperator(2n, 1n),
          models: ['some-other-model'],
          reachability: 'ok',
        },
        {
          operator: fakeOperator(2n, 3n),
          models: ['anthropic/claude-opus-4.8'],
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            model: { operatorId: 2n, modelId: 'anthropic/claude-opus-4.8' },
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-model-label').dataset.unavailable).toBe('false')
  })

  it('marks the turn Unavailable when the operator is no longer in the registry', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [], // operator 7 deregistered
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            model: { operatorId: 7n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    const label = screen.getByTestId('message-model-label')
    expect(label.dataset.unavailable).toBe('true')
    // One quiet pill beside the name; the popover says what it means.
    expect(label.textContent).toBe('glm-4.6Unavailable')
    expect(within(label).getByTestId('message-model-unavailable-pill').textContent).toBe(
      'Unavailable',
    )
  })

  it('marks the turn Unavailable when the operator is reachable but dropped the model', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: fakeOperator(7n),
          models: ['something-else'],
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            model: { operatorId: 7n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-model-label').dataset.unavailable).toBe('true')
  })

  it('omits the per-turn label on user messages even when message.model is somehow set', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: fakeOperator(7n),
          models: ['glm-4.6'],
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: 'hi',
            model: { operatorId: 7n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-model-label')).toBeNull()
  })

  it('omits the per-turn label on legacy assistant turns (model: null)', () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'hello there',
            terminalReason: 'completed-clean',
            // model: null is the legacy default — no label
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-model-label')).toBeNull()
  })
})

describe('<Chat> per-message unavailable-model warning', () => {
  function fakeOperator(id: bigint) {
    return {
      id,
      ownerAddr: 'A'.padEnd(58, 'A'),
      signingAddr: 'B'.padEnd(58, 'B'),
      signingPubKey: new Uint8Array(32),
      nfdAppId: 0n,
      baseUrl: `http://op${id}.example`,
    }
  }

  beforeEach(() => mockUseOperatorCatalog.mockReset())
  afterEach(() => {
    cleanup()
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
  })

  it('explains an unavailable model in the info popover', async () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            model: { operatorId: 7n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    fireEvent.click(screen.getByTestId('message-model-info'))
    const content = await screen.findByTestId('message-model-info-content')
    expect(within(content).getByTestId('message-model-info-unavailable').textContent).toBe(
      'This operator no longer serves this model. Regenerate uses the model selected in the composer.',
    )
    // The operator left the registry: no Operator row, but the node ids stay.
    expect(within(content).queryByTestId('message-model-info-operator')).toBeNull()
    expect(within(content).getByTestId('message-model-info-node').textContent).toBe('#7')
  })

  it('shows no Unavailable pill or explanation when the catalog still serves the model', async () => {
    mockUseOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: fakeOperator(7n),
          models: ['glm-4.6'],
          reachability: 'ok',
        },
      ],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            model: { operatorId: 7n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-model-unavailable-pill')).toBeNull()
    fireEvent.click(screen.getByTestId('message-model-info'))
    const content = await screen.findByTestId('message-model-info-content')
    expect(within(content).queryByTestId('message-model-info-unavailable')).toBeNull()
  })
})

describe('<Chat> per-message action row', () => {
  afterEach(() => cleanup())

  it('renders Copy + Regenerate on a clean-terminated assistant turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first prompt' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-action-row')).toBeTruthy()
    expect(screen.getByTestId('message-copy')).toBeTruthy()
    expect(screen.getByTestId('message-regenerate')).toBeTruthy()
  })

  it('does not render the action row on user turns', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
      }),
    )
    expect(screen.queryByTestId('message-action-row')).toBeNull()
  })

  it('does not render the action row on a still-streaming assistant turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'partial' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('message-action-row')).toBeNull()
  })

  it('keeps Copy and Branch on a retryable failure, with Retry in the status block instead of Regenerate', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'transport-broken',
          },
        ],
      }),
    )
    const row = screen.getByTestId('message-action-row')
    expect(within(row).getByTestId('message-copy')).toBeTruthy()
    expect(within(row).getByTestId('message-fork')).toBeTruthy()
    expect(within(row).queryByTestId('message-regenerate')).toBeNull()
    expect(
      within(screen.getByTestId('message-status-block')).getByTestId('message-retry'),
    ).toBeTruthy()
  })

  // The prior-user-turn gate. Both Retry and Regenerate re-stream against the
  // prefix ending at the preceding user turn, so an empty one has nothing to
  // send. MessageView used to re-check this itself; now chat-view's gate is the
  // only thing standing between an empty prior turn and a live Retry button.
  it('offers neither Retry nor Regenerate when the preceding user turn is empty', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: '' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'transport-broken',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-retry')).toBeNull()
    expect(screen.queryByTestId('message-regenerate')).toBeNull()
  })

  it('reads the NEAREST prior user turn, not any earlier non-empty one', () => {
    // The shape that distinguishes the loop's unconditional `break`. Without it
    // the scan would walk past the empty turn to "first" and offer Retry — but
    // the prefix that would actually be re-sent ends at the EMPTY turn.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first' },
          { id: 'a1', role: 'assistant', content: 'reply', terminalReason: 'completed-clean' },
          { id: 'u2', role: 'user', content: '' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'transport-broken',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('message-retry')).toBeNull()
    // a1's own prior turn ("first") is non-empty, so it keeps Regenerate — this
    // is per-row, not a thread-wide switch.
    expect(screen.getAllByTestId('message-regenerate')).toHaveLength(1)
  })

  // Running it again drops the picture it made before anything is sent, so an
  // edit nothing can run would cost the user that picture for an error.
  describe('on an image-viewer edit', () => {
    const editor = {
      modelId: 'flux-edit',
      displayModelId: 'flux-edit',
      servingOperators: [],
      defaultOperator: DEFAULT_SELECTED_MODEL_OPERATOR,
      defaultModelInfo: { inputModalities: [], outputModalities: ['image'], servesImageEdit: true },
    }
    const catalog = (rows: unknown[], attestedRows: unknown[]) =>
      mockUseUniqueModels.mockReturnValue({
        rows,
        attestedRows,
        isLoading: false,
        hasResolvedOnce: true,
        error: null,
      })
    const picture = (id: string): ResponseItem => ({
      type: 'image',
      id,
      mime: 'image/png',
      dataUrl: 'data:image/png;base64,AAAA',
      source: 'generated',
    })
    const thread = (
      viewerEdit: ChatMessage['viewerEdit'],
      source: Partial<ChatMessage> = {},
      reason: ChatMessage['terminalReason'] = 'completed-clean',
    ) =>
      buildState({
        messages: [
          {
            id: 'a0',
            role: 'assistant',
            content: '',
            customItems: [picture('img-1')],
            terminalReason: 'completed-clean',
            ...source,
          },
          { id: 'u1', role: 'user', content: 'make it red', viewerEdit },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: [picture('img-2')],
            terminalReason: reason,
          },
        ],
      })
    const open = { imageId: 'img-1', requireTee: false }
    const attestedOnly = { imageId: 'img-1', requireTee: true }

    afterEach(() => catalog([], []))

    it.each([
      { name: 'a model can edit', edit: open, attested: [] },
      {
        name: 'an attested one can, for an attested-only edit',
        edit: attestedOnly,
        attested: [editor],
      },
      {
        name: 'its picture is in a summarized turn',
        edit: open,
        attested: [],
        source: { compactedOut: true },
      },
    ])('offers Regenerate and Edit while $name', ({ edit, attested, source }) => {
      catalog([editor], attested)
      renderChat(thread(edit, source))
      expect(screen.getAllByTestId('message-regenerate')).toHaveLength(1)
      expect(screen.getAllByTestId('user-message-edit')).toHaveLength(1)
    })

    it.each([
      { name: 'nothing can edit', edit: open, rows: [] },
      {
        name: 'only unattested models can, for an attested-only edit',
        edit: attestedOnly,
        rows: [editor],
      },
      { name: 'its picture is gone', edit: { ...open, imageId: 'img-gone' }, rows: [editor] },
    ])('offers no way to run it again while $name', ({ edit, rows }) => {
      catalog(rows, [])
      renderChat(thread(edit))
      expect(screen.queryByTestId('message-regenerate')).toBeNull()
      expect(screen.queryByTestId('user-message-edit')).toBeNull()
      cleanup()
      renderChat(thread(edit, {}, 'transport-broken'))
      expect(screen.queryByTestId('message-retry')).toBeNull()
    })

    it('won’t save a rewritten prompt once nothing can edit', () => {
      catalog([editor], [])
      const { store } = renderChatWithStore(thread(open))
      fireEvent.click(screen.getByTestId('user-message-edit'))
      fireEvent.change(screen.getByTestId('user-message-edit-textarea'), {
        target: { value: 'make it blue' },
      })
      const save = () => screen.getByTestId('user-message-edit-save') as HTMLButtonElement
      expect(save().disabled).toBe(false)

      catalog([], [])
      act(() => {
        store.dispatch(streamErrored({ kind: 'user', copy: 'any change that re-renders' }))
      })
      expect(save().disabled).toBe(true)
      expect(screen.getByTestId('user-message-edit-helper').textContent).toBe(
        'This message can’t be sent again right now.',
      )
    })
  })

  it('Regenerate is disabled across the thread while a stream is in flight', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first prompt' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          { id: 'a2', role: 'assistant', content: '' },
        ],
        streamingMessageId: 'a2',
      }),
    )
    // The most-recent assistant turn (a2) is in-flight, so its
    // action row is suppressed (terminalReason is null). The earlier
    // turn (a1) still surfaces Regenerate but the button is disabled
    // by the global isStreaming flag.
    const buttons = screen.queryAllByTestId('message-regenerate')
    expect(buttons).toHaveLength(1)
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true)
  })

  it('clicking Regenerate replaces the prior assistant message in place — no duplicate user turn, prior assistant evicted', () => {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'first prompt' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'reply',
              terminalReason: 'completed-clean',
            },
          ],
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    fireEvent.click(screen.getByTestId('message-regenerate'))
    const after = store.getState().conversation
    const messages = Object.values(after.messages.entities).filter((m): m is ChatMessage => !!m)
    // Slice reducer alone (no listeners attached in this harness):
    // user message untouched, prior assistant evicted, no duplicate
    // user message appended.
    const userMessages = messages.filter((m) => m.role === 'user')
    expect(userMessages).toHaveLength(1)
    expect(userMessages[0].id).toBe('u1')
    expect(userMessages[0].items[0]).toMatchObject({
      type: 'text',
      text: 'first prompt',
    })
    const assistants = messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(0)
  })
})

describe('<Chat> per-message Fork affordance', () => {
  afterEach(() => cleanup())

  it('renders Fork on a clean-terminated assistant turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first prompt' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-fork')).toBeTruthy()
  })

  it('does not render Fork on user turns', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
      }),
    )
    expect(screen.queryByTestId('message-fork')).toBeNull()
  })

  it('does not render Fork on a still-streaming assistant turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'partial' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('message-fork')).toBeNull()
  })

  it('does not render Fork on a non-terminal assistant turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          // terminalReason null (not streaming, but never terminated)
          { id: 'a1', role: 'assistant', content: 'partial' },
        ],
      }),
    )
    expect(screen.queryByTestId('message-fork')).toBeNull()
  })

  it('does not render Fork inside an expanded compaction anchor', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'a-pre',
            role: 'assistant',
            content: 'compacted reply',
            terminalReason: 'completed-clean',
            compactedOut: true,
          },
          {
            id: 'anchor',
            role: 'developer',
            content: 'rollup',
            compactionAnchor: true,
          },
          { id: 'u2', role: 'user', content: 'live' },
          {
            id: 'a-live',
            role: 'assistant',
            content: 'live reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    // Only the live assistant turn (a-live) surfaces Fork. The compacted
    // assistant (a-pre) renders inside the anchor's expand body but
    // CompactionAnchorView passes no fork handler, and the anchor itself is a
    // developer-role affordance.
    expect(screen.queryAllByTestId('message-fork')).toHaveLength(1)
  })
})

describe('<Chat> user message Copy button', () => {
  afterEach(() => cleanup())

  it('renders a Copy button on every user turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first prompt' },
          { id: 'u2', role: 'user', content: 'second prompt' },
        ],
      }),
    )
    expect(screen.getAllByTestId('user-message-copy')).toHaveLength(2)
  })

  it('does not render the Copy button on assistant turns', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('user-message-copy')).toBeNull()
  })

  it('writes the user message text to the clipboard on click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    try {
      renderChat(
        buildState({
          messages: [{ id: 'u1', role: 'user', content: 'copy me please' }],
        }),
      )
      const button = screen.getByTestId('user-message-copy')
      fireEvent.click(button)
      await Promise.resolve()
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(writeText.mock.calls[0][0]).toBe('copy me please')
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      })
    }
  })
})

describe('<Chat> user message Edit button', () => {
  afterEach(() => cleanup())

  it('renders an Edit button on every user turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
          { id: 'u2', role: 'user', content: 'second' },
        ],
      }),
    )
    expect(screen.getAllByTestId('user-message-edit')).toHaveLength(2)
  })

  it('does not render the Edit button on assistant turns', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.queryByTestId('user-message-edit')).toBeNull()
  })

  it('does not render the Edit button on compacted user messages or anchor turns', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: 'precompact',
            compactedOut: true,
          },
          {
            id: 'anchor',
            role: 'developer',
            content: 'rollup',
            compactionAnchor: true,
          },
          { id: 'u2', role: 'user', content: 'live' },
        ],
      }),
    )
    const editButtons = screen.queryAllByTestId('user-message-edit')
    // Only u2 (the live user message) — the compacted user is filtered
    // from the default render, and the anchor is a developer-role
    // affordance that never gets an Edit button.
    expect(editButtons).toHaveLength(1)
  })

  it('clicking Edit reveals an inline editor with the existing text', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hello there' }],
      }),
    )
    fireEvent.click(screen.getByTestId('user-message-edit'))
    const textarea = screen.getByTestId('user-message-edit-textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('hello there')
    expect(screen.getByTestId('user-message-edit-save')).toBeTruthy()
    expect(screen.getByTestId('user-message-edit-cancel')).toBeTruthy()
  })

  it('Save dispatches userMessageEdited, replaces items in place, and truncates downstream', () => {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'first' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'reply',
              terminalReason: 'completed-clean',
            },
            { id: 'u2', role: 'user', content: 'second' },
          ],
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    // First user message's Edit button (top of the list).
    const editButtons = screen.getAllByTestId('user-message-edit')
    fireEvent.click(editButtons[0])
    const textarea = screen.getByTestId('user-message-edit-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'first (edited)' } })
    fireEvent.click(screen.getByTestId('user-message-edit-save'))

    const after = store.getState().conversation
    const messages = Object.values(after.messages.entities).filter((m): m is ChatMessage => !!m)
    expect(messages).toHaveLength(1)
    expect(messages[0].id).toBe('u1')
    expect(messages[0].role).toBe('user')
    expect(messages[0].items[0]).toMatchObject({
      type: 'text',
      text: 'first (edited)',
    })
  })

  it('Cancel closes the editor without dispatching', () => {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [{ id: 'u1', role: 'user', content: 'hello' }],
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    fireEvent.click(screen.getByTestId('user-message-edit'))
    const textarea = screen.getByTestId('user-message-edit-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'changed' } })
    fireEvent.click(screen.getByTestId('user-message-edit-cancel'))
    expect(screen.queryByTestId('user-message-edit-textarea')).toBeNull()
    // Original text preserved in state.
    const msg = store.getState().conversation.messages.entities['u1']!
    expect(msg.items[0]).toMatchObject({ type: 'text', text: 'hello' })
  })
})

describe('<Chat> Enter gating by pointer coarseness', () => {
  // On coarse-pointer (touch-primary) devices Enter inserts a newline and
  // submission is button-only; on fine-pointer devices Enter submits and
  // Shift+Enter inserts a newline. See src/lib/is-coarse-pointer.ts.
  //
  // Assertion technique: fireEvent.keyDown returns `false` iff a handler
  // called preventDefault(), which pins "we do / don't intercept Enter"
  // without needing jsdom to simulate the default newline insertion (it
  // doesn't).
  afterEach(() => {
    setMatchMediaCoarsePointer(false)
    cleanup()
  })

  // Mirrors the edit-button tests' local-store render so assertions can
  // read the slice after submit (renderChat doesn't return its store).
  function renderChatWithStore(seed: ConversationState) {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      middleware: (getDefault) => getDefault({ serializableCheck }),
      preloadedState: { conversation: seed },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    return store
  }

  function userMessageTexts(store: ReturnType<typeof renderChatWithStore>): string[] {
    return Object.values(store.getState().conversation.messages.entities)
      .filter((m): m is ChatMessage => !!m && m.role === 'user')
      .flatMap((m) =>
        m.items.filter((it): it is TextItem => it.type === 'text').map((it) => it.text),
      )
  }

  it('fine pointer (default): Enter is intercepted and submits the draft', () => {
    const store = renderChatWithStore(
      buildState({ messages: [{ id: 'u1', role: 'user', content: 'seed' }] }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'hello world' } })
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(false)
    expect(userMessageTexts(store)).toContain('hello world')
  })

  it('fine pointer: Shift+Enter is not intercepted', () => {
    const store = renderChatWithStore(
      buildState({ messages: [{ id: 'u1', role: 'user', content: 'seed' }] }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'hello world' } })
    expect(fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(userMessageTexts(store)).not.toContain('hello world')
  })

  it('coarse pointer: Enter is not intercepted and nothing is sent', () => {
    setMatchMediaCoarsePointer(true)
    const store = renderChatWithStore(
      buildState({ messages: [{ id: 'u1', role: 'user', content: 'seed' }] }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'hello world' } })
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(true)
    expect(textarea.value).toBe('hello world')
    expect(userMessageTexts(store)).not.toContain('hello world')
  })

  it('coarse pointer: the Send button still submits', () => {
    setMatchMediaCoarsePointer(true)
    const store = renderChatWithStore(
      buildState({ messages: [{ id: 'u1', role: 'user', content: 'seed' }] }),
    )
    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'hello world' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    expect(userMessageTexts(store)).toContain('hello world')
  })

  it('coarse pointer: Enter in the inline user-message editor does not save', () => {
    setMatchMediaCoarsePointer(true)
    const store = renderChatWithStore(
      buildState({ messages: [{ id: 'u1', role: 'user', content: 'hello' }] }),
    )
    fireEvent.click(screen.getByTestId('user-message-edit'))
    const textarea = screen.getByTestId('user-message-edit-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'changed' } })
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(true)
    // Editor stays open, state untouched.
    expect(screen.getByTestId('user-message-edit-textarea')).toBeTruthy()
    const msg = store.getState().conversation.messages.entities['u1']!
    expect(msg.items[0]).toMatchObject({ type: 'text', text: 'hello' })
  })

  it('fine pointer: Enter in the inline user-message editor saves', () => {
    const store = renderChatWithStore(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
          { id: 'u2', role: 'user', content: 'second' },
        ],
      }),
    )
    const editButtons = screen.getAllByTestId('user-message-edit')
    fireEvent.click(editButtons[0])
    const textarea = screen.getByTestId('user-message-edit-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'first (edited)' } })
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(false)

    // Same disposition as the click-save test: edited in place, downstream
    // truncated.
    const after = store.getState().conversation
    const messages = Object.values(after.messages.entities).filter((m): m is ChatMessage => !!m)
    expect(messages).toHaveLength(1)
    expect(messages[0].id).toBe('u1')
    expect(messages[0].items[0]).toMatchObject({
      type: 'text',
      text: 'first (edited)',
    })
  })
})

describe('<Chat> Regenerate on non-tail assistant turns', () => {
  afterEach(() => cleanup())

  it('renders Regenerate on every terminated assistant turn (not just the tail)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply1',
            terminalReason: 'completed-clean',
          },
          { id: 'u2', role: 'user', content: 'second' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'reply2',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getAllByTestId('message-regenerate')).toHaveLength(2)
  })

  it('clicking Regenerate on a non-tail assistant truncates every later message', () => {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'first' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'reply1',
              terminalReason: 'completed-clean',
            },
            { id: 'u2', role: 'user', content: 'second' },
            {
              id: 'a2',
              role: 'assistant',
              content: 'reply2',
              terminalReason: 'completed-clean',
            },
          ],
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    // Earlier assistant turn — slice reducer alone (no listener attached
    // in this harness) truncates a1 + everything downstream.
    fireEvent.click(screen.getAllByTestId('message-regenerate')[0])
    const messages = Object.values(store.getState().conversation.messages.entities).filter(
      (m): m is ChatMessage => !!m,
    )
    expect(messages.map((m) => m.id).sort()).toEqual(['u1'])
  })
})

describe('<Chat> per-turn circular context meter', () => {
  afterEach(() => {
    cleanup()
    restoreDefaultSelectedModel()
  })

  beforeEach(() => {
    setMockSelectedModelContextWindow(1000)
    // Default to a resolved catalog so per-test overrides (cold-load) don't leak.
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
  })

  it('renders on the most-recent completed assistant turn when usageTokens is pinned on the message', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 450,
          },
        ],
      }),
    )
    const meters = screen.getAllByTestId('per-turn-context-meter')
    expect(meters).toHaveLength(1)
    // Inline label is the compact percentage; the full N/M lives in the
    // popover.
    expect(meters[0].textContent).toBe('45% context')
  })

  // The meter follows the compaction gate's own inputs: with a 1,000-token
  // window and no declared output limit the reserve derives to 256, so an
  // empty send compacts from 544 occupied tokens and the meter appears 5/8 of
  // the way there, at 340.
  it('appears where compaction starts to come close, and says when the next send summarizes', () => {
    const state = (usageTokens: number) =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens,
          },
        ],
      })
    renderChat(state(339))
    expect(screen.queryByTestId('per-turn-context-meter')).toBeNull()
    cleanup()
    renderChat(state(340))
    expect(screen.getByTestId('per-turn-context-meter').textContent).toBe('34% context')
    cleanup()
    renderChat(state(543))
    expect(screen.getByTestId('per-turn-context-meter').textContent).toBe('54% context')
    cleanup()
    renderChat(state(544))
    const meter = screen.getByTestId('per-turn-context-meter')
    expect(meter.textContent).toBe('54% · summarizes on next send')
    // The ring warns once the next send would summarize, however low the percent.
    expect(meter.getAttribute('data-tier')).toBe('warn')
  })

  it('moves the warning to the 50% / 80% points when the model declares a small output limit', () => {
    setMockSelectedModelContextWindow(1000, 1)
    const state = (usageTokens: number) =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens,
          },
        ],
      })
    // floor(0.8 × 1000) − 1 = 799 compacts; 5/8 of that, 499.375, shows.
    renderChat(state(499))
    expect(screen.queryByTestId('per-turn-context-meter')).toBeNull()
    cleanup()
    renderChat(state(500))
    expect(screen.getByTestId('per-turn-context-meter').textContent).toBe('50% context')
    cleanup()
    renderChat(state(830))
    expect(screen.getByTestId('per-turn-context-meter').textContent).toBe(
      '83% · summarizes on next send',
    )
  })

  it('does not render the meter on a streaming-in-flight assistant turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'partial' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.queryByTestId('per-turn-context-meter')).toBeNull()
  })

  it('renders only on the most-recent terminal turn when both have usageTokens pinned', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'first',
            terminalReason: 'completed-clean',
            usageTokens: 100,
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'second',
            terminalReason: 'completed-clean',
            usageTokens: 550,
          },
        ],
      }),
    )
    const meters = screen.getAllByTestId('per-turn-context-meter')
    expect(meters).toHaveLength(1)
    // Most-recent meter shows 550/1000 = 55%, not the older 100/1000.
    expect(meters[0].textContent).toContain('55%')
  })

  it('manual-trigger clickable: meter showing with a cut → popover offers "Compact now"', () => {
    // Most-recent turn sits at 450/1000 — past where the meter appears (340,
    // with this model's derived 256-token reserve) but short of where the next
    // send compacts (544) — and a cut exists, so the ring lights up as a button.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply 1',
            terminalReason: 'completed-clean',
            usageTokens: 100,
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'reply 2',
            terminalReason: 'completed-clean',
            usageTokens: 300,
          },
          { id: 'u3', role: 'user', content: 'and another' },
          {
            id: 'a3',
            role: 'assistant',
            content: 'reply 3',
            terminalReason: 'completed-clean',
            usageTokens: 450,
          },
        ],
      }),
    )
    const meter = screen.getByTestId('per-turn-context-meter')
    expect(meter.tagName).toBe('BUTTON')
    expect(meter.getAttribute('data-clickable')).toBe('true')
    expect(meter.getAttribute('data-tier')).toBe('ok')
    expect((meter as HTMLButtonElement).disabled).toBe(false)
    expect(meter.getAttribute('aria-label')).toMatch(/Compaction available/)
    // Clicking the ring opens the explanatory popover with the explicit
    // Compact now action — the ring itself never dispatches.
    fireEvent.click(meter)
    expect(screen.getByTestId('per-turn-context-meter-tooltip-usage').textContent).toContain(
      '450 / 1,000',
    )
    expect(screen.getByText(/summarized to make room/)).toBeTruthy()
    expect(screen.getByTestId('per-turn-context-meter-compact')).toBeTruthy()
    // Offerable state shows the action, not the sub-threshold explainer line.
    expect(screen.queryByText(/becomes available at 50%/)).toBeNull()
    // The meter popover opts into the trigger-pointing arrow.
    expect(document.querySelector('[data-slot="popover-arrow"]')).not.toBeNull()
    // Learn more links the published long-conversations docs section.
    const learnMore = screen.getByRole('link', { name: 'Learn more' })
    expect(learnMore.getAttribute('href')).toBe(
      'https://docs.zerosignal.ai/for-users/conversations#long-conversations',
    )
    expect(learnMore.getAttribute('target')).toBe('_blank')
  })

  it('offer boundary is inclusive: exactly MANUAL_OFFER_RATIO offers Compact now', () => {
    // 500/1000 lands exactly on the 50% threshold — `>=`, not `>`, is the
    // declared contract ("occupancy has reached MANUAL_OFFER_RATIO").
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply 1',
            terminalReason: 'completed-clean',
            usageTokens: 100,
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'reply 2',
            terminalReason: 'completed-clean',
            usageTokens: 300,
          },
          { id: 'u3', role: 'user', content: 'and another' },
          {
            id: 'a3',
            role: 'assistant',
            content: 'reply 3',
            terminalReason: 'completed-clean',
            usageTokens: 500,
          },
        ],
      }),
    )
    const meter = screen.getByTestId('per-turn-context-meter')
    expect(meter.getAttribute('data-clickable')).toBe('true')
    fireEvent.click(meter)
    expect(screen.getByTestId('per-turn-context-meter-compact')).toBeTruthy()
  })

  it('manual-trigger clickable: single large exchange at 65% (K=1 cut) → ring is a button', () => {
    // The WHY case — one big turn on a small-window model sits at 65% in a
    // single exchange. Count-based gating refused this; occupancy offers it,
    // and the manual path degrades to K=1 to roll the exchange up.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'summarise this whole file' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply 1',
            terminalReason: 'completed-clean',
            usageTokens: 650,
          },
        ],
      }),
    )
    const meter = screen.getByTestId('per-turn-context-meter')
    expect(meter.getAttribute('data-clickable')).toBe('true')
    expect((meter as HTMLButtonElement).disabled).toBe(false)
    expect(meter.getAttribute('aria-label')).toMatch(/Compaction available/)
  })

  it('sub-threshold: occupancy below MANUAL_OFFER_RATIO → no meter, even with a cut', () => {
    // A cut exists ([anchor, u, a]), but 200/1000 = 20% is below the 50% offer
    // threshold: the number gives the user nothing to act on yet, so the
    // footer carries no meter at all.
    renderChat(
      buildState({
        messages: [
          {
            id: 'anchor1',
            role: 'developer',
            content: 'rollup summary',
            compactionAnchor: true,
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'reply 2',
            terminalReason: 'completed-clean',
            usageTokens: 200,
          },
        ],
      }),
    )
    expect(screen.getByTestId('message-footer')).toBeTruthy()
    expect(screen.queryByTestId('per-turn-context-meter')).toBeNull()
  })

  it('hides the meter while another compaction is in progress, even at high occupancy', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply 1',
            terminalReason: 'completed-clean',
            usageTokens: 100,
          },
          { id: 'u2', role: 'user', content: 'follow up' },
          {
            id: 'a2',
            role: 'assistant',
            content: 'reply 2',
            terminalReason: 'completed-clean',
            usageTokens: 300,
          },
          { id: 'u3', role: 'user', content: 'three' },
          {
            id: 'a3',
            role: 'assistant',
            content: 'reply 3',
            terminalReason: 'completed-clean',
            // 65% — occupancy alone would offer compaction, but the meter is
            // suppressed entirely while the compaction runs.
            usageTokens: 650,
          },
        ],
        compactionInProgress: true,
      }),
    )
    expect(screen.queryByTestId('per-turn-context-meter')).toBeNull()
  })

  it('only the popover’s Compact now dispatches manualCompactionRequested — never the ring itself', () => {
    const seed = buildState({
      messages: [
        { id: 'u1', role: 'user', content: 'hi' },
        {
          id: 'a1',
          role: 'assistant',
          content: 'reply 1',
          terminalReason: 'completed-clean',
          usageTokens: 100,
        },
        { id: 'u2', role: 'user', content: 'follow up' },
        {
          id: 'a2',
          role: 'assistant',
          content: 'reply 2',
          terminalReason: 'completed-clean',
          usageTokens: 200,
        },
        { id: 'u3', role: 'user', content: 'three' },
        {
          id: 'a3',
          role: 'assistant',
          content: 'reply 3',
          terminalReason: 'completed-clean',
          // 65% — past the offer threshold so the ring is clickable.
          usageTokens: 650,
        },
      ],
    })
    const actionLog: string[] = []
    const recorder: Middleware = () => (next) => (action) => {
      if (action && typeof action === 'object' && 'type' in (action as Record<string, unknown>)) {
        actionLog.push((action as { type: string }).type)
      }
      return next(action)
    }
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: { conversation: seed },
      middleware: (getDefault) => getDefault({ serializableCheck }).concat(recorder),
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <CodecContext.Provider value={mockCodecForChat}>
            <TooltipProvider>
              <Chat conversationId="conv-1" />
            </TooltipProvider>
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>,
    )
    const meter = screen.getByTestId('per-turn-context-meter')
    // Clicking the ring only opens the explanatory popover — no dispatch.
    fireEvent.click(meter)
    expect(actionLog).not.toContain('conversation/manualCompactionRequested')
    // The explicit second step dispatches exactly once and closes the popover.
    fireEvent.click(screen.getByTestId('per-turn-context-meter-compact'))
    expect(actionLog.filter((t) => t === 'conversation/manualCompactionRequested')).toHaveLength(1)
    expect(screen.queryByTestId('per-turn-context-meter-compact')).toBeNull()
  })

  it('survives the global lastActualTokens being null when the message has usageTokens (reload-survival)', () => {
    // Simulates the post-reload state: message rehydrates with its
    // pinned usageTokens, but the global lastActualTokens is still
    // null because that field isn't persisted.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 500,
          },
        ],
        lastActualTokens: null,
      }),
    )
    const meters = screen.getAllByTestId('per-turn-context-meter')
    expect(meters).toHaveLength(1)
    expect(meters[0].textContent).toContain('50%')
  })

  it('uses the message’s persisted contextWindow even when the catalog has not resolved (cold-load self-contained)', () => {
    // Post-reload cold load: the per-operator probe hasn't landed, so the live
    // catalog can supply no window — but the pinned message.contextWindow can,
    // so the ring renders immediately instead of vanishing.
    mockUseOperatorCatalog.mockReturnValue({
      rows: [],
      isLoading: true,
      hasResolvedOnce: false,
      error: null,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 650,
            contextWindow: 1000,
            model: { operatorId: 1n, modelId: 'test-model' },
          },
        ],
      }),
    )
    expect(screen.getByTestId('per-turn-context-meter').textContent).toContain('65%')
  })

  it('shows the real percent when the selected model still matches the turn’s model', () => {
    mockUseSelectedModel.mockReturnValue({
      operator: DEFAULT_SELECTED_MODEL_OPERATOR,
      modelInfo: { inputModalities: [], outputModalities: ['text'], contextWindow: 1000 },
      selectedOperatorId: 1n,
      selectedModelId: 'glm-4.6',
      isStale: false,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 650,
            contextWindow: 1000,
            model: { operatorId: 1n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    expect(screen.getByTestId('per-turn-context-meter').textContent).toContain('65%')
  })

  it('hides the meter when the selected model differs from the turn’s model', () => {
    // The picker switched to 'other-model'; the last turn answered on
    // 'glm-4.6'. No measured usage exists for the new model yet → an honest
    // 0%, not a stale percent under a switched model — and 0% is under the
    // threshold, so there is no meter.
    mockUseSelectedModel.mockReturnValue({
      operator: DEFAULT_SELECTED_MODEL_OPERATOR,
      modelInfo: { inputModalities: [], outputModalities: ['text'], contextWindow: 2000 },
      selectedOperatorId: 1n,
      selectedModelId: 'other-model',
      isStale: false,
    })
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 650,
            contextWindow: 1000,
            model: { operatorId: 1n, modelId: 'glm-4.6' },
          },
        ],
      }),
    )
    expect(screen.queryByTestId('per-turn-context-meter')).toBeNull()
  })
})

describe('<Chat> file picker', () => {
  afterEach(() => cleanup())

  async function pickFile(file: File) {
    const input = screen.getByTestId('attach-image-input') as HTMLInputElement
    Object.defineProperty(input, 'files', {
      value: [file],
      configurable: true,
    })
    fireEvent.change(input)
  }

  it('stages a valid image', async () => {
    renderChat(buildState({}))
    const file = new File([new Uint8Array(128)], 'a.png', { type: 'image/png' })
    await pickFile(file)
    const chip = await screen.findByTestId('staged-attachment-chip')
    expect(chip).toBeTruthy()
  })

  it('rejects oversize files with a user-visible error', async () => {
    renderChat(buildState({}))
    const large = new File([new Uint8Array(21 * 1024 * 1024)], 'big.png', {
      type: 'image/png',
    })
    await pickFile(large)
    const err = await screen.findByTestId('attachment-error')
    expect(err.textContent).toMatch(/File too large/)
    expect(screen.queryByTestId('staged-attachment-chip')).toBeNull()
  })

  it('rejects unsupported file types with a user-visible error', async () => {
    renderChat(buildState({}))
    const zip = new File([new Uint8Array(64)], 'a.zip', { type: 'application/zip' })
    await pickFile(zip)
    const err = await screen.findByTestId('attachment-error')
    expect(err.textContent).toMatch(/Unsupported file type/)
    expect(screen.queryByTestId('staged-attachment-chip')).toBeNull()
  })

  it('stages a document chip for a supported text file', async () => {
    renderChat(buildState({}))
    const txt = new File(['hello document'], 'notes.txt', { type: 'text/plain' })
    await pickFile(txt)
    const chip = await screen.findByTestId('staged-attachment-chip')
    expect(chip.getAttribute('data-kind')).toBe('document')
    expect(chip.textContent).toContain('notes.txt')
  })

  it('removes a staged attachment when × is clicked', async () => {
    renderChat(buildState({}))
    const file = new File([new Uint8Array(64)], 'a.png', { type: 'image/png' })
    await pickFile(file)
    const remove = await screen.findByTestId('staged-attachment-remove')
    fireEvent.click(remove)
    expect(screen.queryByTestId('staged-attachment-chip')).toBeNull()
  })

  it('flags the (large) badge when between warn and cap thresholds', async () => {
    renderChat(buildState({}))
    const file = new File([new Uint8Array(6 * 1024 * 1024)], 'big.png', {
      type: 'image/png',
    })
    await pickFile(file)
    const chip = await screen.findByTestId('staged-attachment-chip')
    expect(chip.textContent).toMatch(/large/)
  })
})

// Composer enhancements shipped with the model-picker flyout redesign:
// attach moves to the LEFT end of the strip with a Plus glyph, and the
// empty state gains a decorative ambient glow behind headline+composer.
describe('<Chat> composer redesign enhancements', () => {
  afterEach(() => cleanup())

  it('attach button sits at the left end of the control strip and renders a plus glyph', () => {
    renderChat(buildState({}))
    const attach = screen.getByTestId('attach-image-button')
    const pickerToggle = screen.getByTestId('model-picker-toggle')
    // Attach precedes the model pill in DOM order (left end of the strip).
    expect(
      attach.compareDocumentPosition(pickerToggle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    // Plus glyph, not the retired paperclip.
    expect(attach.querySelector('svg.lucide-plus')).not.toBeNull()
    expect(attach.querySelector('svg.lucide-paperclip')).toBeNull()
  })

  it('renders the ambient glow on the empty state only, as a decorative non-interactive layer', () => {
    // The glow rides the /chat/new empty-state seat (`emptyState` prop),
    // not merely a zero-message conversation.
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: { conversation: buildState({}) },
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <CodecContext.Provider value={mockCodecForChat}>
            <TooltipProvider>
              <Chat emptyState />
            </TooltipProvider>
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>,
    )
    const glow = screen.getByTestId('composer-glow')
    expect(glow.getAttribute('aria-hidden')).toBe('true')
    expect(glow.className).toContain('pointer-events-none')
    cleanup()

    // Active conversation (non-empty-state seat) → no glow.
    renderChat(buildState({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }))
    expect(screen.queryByTestId('composer-glow')).toBeNull()
  })
})

describe('<Chat> modality warning chip', () => {
  // The composer reads `useSelectedModel().modelInfo` directly now —
  // the catalog's per-operator probe is the single source of truth.
  // Tests stub the hook return to drive the modality branch.
  type StubInfo = {
    inputModalities: string[]
    outputModalities: string[]
    servesImageGen?: boolean
    servesImageEdit?: boolean
  } | null
  function withModelInfo(info: StubInfo) {
    mockUseSelectedModel.mockReturnValue({
      operator: {
        id: 1n,
        ownerAddr: 'A'.padEnd(58, 'A'),
        signingAddr: 'B'.padEnd(58, 'B'),
        signingPubKey: new Uint8Array(32),
        nfdAppId: 0n,
        baseUrl: 'http://op.example',
      },
      modelInfo: info,
      selectedOperatorId: 1n,
      selectedModelId: 'test-model',
      isStale: false,
    })
  }

  beforeEach(() => {
    // Modality-warning tests don't depend on the active binding —
    // setup-env's default suffices. No env stubs needed any more
    // (NODE_URL / NODE_RECIPIENT / MODEL were retired).
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
    // Restore the default mock for subsequent describes.
    mockUseSelectedModel.mockReturnValue({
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
    })
  })

  async function stagePngThen() {
    const input = screen.getByTestId('attach-image-input') as HTMLInputElement
    const file = new File([new Uint8Array(64)], 'a.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)
    await screen.findByTestId('staged-attachment-chip')
  }

  it('shows when model declares text-only input modalities and an image is staged', async () => {
    withModelInfo({
      inputModalities: ['text'],
      outputModalities: ['text'],
    })
    renderChat(buildState({}))
    await stagePngThen()
    const warn = await screen.findByTestId('modality-warning')
    expect(warn.textContent).toMatch(/doesn't declare image input/)
  })

  it('does not show for an image-edit model, which needs the staged image as its seed', async () => {
    // Regression: the projection used to re-derive the modality check without
    // the servesImageEdit carve-out, so an edit model warned about exactly the
    // attachment it requires.
    withModelInfo({
      inputModalities: ['text'],
      outputModalities: ['image'],
      servesImageEdit: true,
    })
    renderChat(buildState({}))
    await stagePngThen()
    expect(screen.queryByTestId('modality-warning')).toBeNull()
  })

  it('explains the drop on a generation-only model, which cannot read attachments', async () => {
    // Keyed on the resolved route, not the declaration: this model declares
    // image INPUT and still cannot consume one, because the generations request
    // body has no field to carry it.
    withModelInfo({
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      servesImageGen: true,
    })
    renderChat(buildState({}))
    await stagePngThen()
    const warn = await screen.findByTestId('modality-warning')
    expect(warn.textContent).toMatch(/generates images from text/)
  })

  it('does not show when model declares image input', async () => {
    withModelInfo({
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    })
    renderChat(buildState({}))
    await stagePngThen()
    expect(screen.queryByTestId('modality-warning')).toBeNull()
  })

  it('does not show when model info is null (undeclared)', async () => {
    withModelInfo(null)
    renderChat(buildState({}))
    await stagePngThen()
    expect(screen.queryByTestId('modality-warning')).toBeNull()
  })

  it('does not show when no attachment is staged even with modality mismatch', async () => {
    withModelInfo({
      inputModalities: ['text'],
      outputModalities: ['text'],
    })
    renderChat(buildState({}))
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByTestId('modality-warning')).toBeNull()
  })

  it('never blocks submit (canSend stays true with mismatch + draft text)', async () => {
    withModelInfo({
      inputModalities: ['text'],
      outputModalities: ['text'],
    })
    renderChat(buildState({}))
    await stagePngThen()
    // Drop in a draft so canSend short-circuits cleanly without
    // touching the new selection-required gate.
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })
    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
  })
})

describe('<Chat> user message ImageItem rendering', () => {
  afterEach(() => cleanup())

  function seedWithImageMessage(textBefore: string, imageCount: number): ConversationState {
    const conv: Conversation = {
      id: 'c1',
      createdAt: '2026-04-30T00:00:00.000Z',
      updatedAt: '2026-04-30T00:00:00.000Z',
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
    }
    const items: ResponseItem[] = []
    if (textBefore.length > 0) {
      items.push({
        type: 'text',
        id: 't1',
        text: textBefore,
        annotations: [],
      } satisfies TextItem)
    }
    for (let i = 0; i < imageCount; i++) {
      items.push({
        type: 'image',
        id: `i-${i}`,
        mime: 'image/png',
        dataUrl: `data:image/png;base64,AAAA${i}`,
      } satisfies ImageItem)
    }
    const msg: ChatMessage = {
      id: 'u1',
      conversationId: 'c1',
      role: 'user',
      createdAt: '2026-04-30T00:00:01.000Z',
      terminalReason: null,
      dirty: false,
      items,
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
    }
    return {
      conversations: conversationsAdapter.upsertOne(conversationsAdapter.getInitialState(), conv),
      messages: messagesAdapter.upsertMany(messagesAdapter.getInitialState(), [msg]),
      currentConversationId: 'c1',
      hydrationStatus: 'ready',
      error: null,
      lastActualTokens: null,
      openSettlementWindows: {},
    }
  }

  it('renders both text and images on a user turn that carries both', () => {
    renderChat(seedWithImageMessage('look at this', 2))
    const block = screen.getByTestId('user-attachments')
    const imgs = screen.getAllByTestId('user-attachment-image')
    expect(block).toBeTruthy()
    expect(imgs).toHaveLength(2)
    expect(screen.getByText('look at this')).toBeTruthy()
  })

  it('renders no <p> tag when the user turn is image-only', () => {
    const { container } = renderChat(seedWithImageMessage('', 1))
    const imgs = screen.getAllByTestId('user-attachment-image')
    expect(imgs).toHaveLength(1)
    // The user-section <p> for empty text should not render.
    const userSection = container.querySelector('section')
    const ps = userSection?.querySelectorAll('p') ?? []
    expect(ps.length).toBe(0)
  })
})

describe('<Chat> submit with attachments', () => {
  afterEach(() => cleanup())

  it('dispatches a userMessageSubmitted action whose items[] contains text first then images', async () => {
    const { store } = renderChatWithStore(buildState({}))
    const file = new File([new Uint8Array(64)], 'a.png', { type: 'image/png' })
    const input = screen.getByTestId('attach-image-input') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)
    await screen.findByTestId('staged-attachment-chip')

    const textarea = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'caption' } })
    const sendBtn = screen.getByRole('button', { name: 'Send message' })
    fireEvent.click(sendBtn)

    const msgs = Object.values(store.getState().conversation.messages.entities)
    expect(msgs).toHaveLength(1)
    const items = msgs[0]!.items
    expect(items.map((it) => it.type)).toEqual(['text', 'image'])
    expect(items[1].type === 'image' && items[1].mime).toBe('image/png')
    // chip cleared after send
    expect(screen.queryByTestId('staged-attachment-chip')).toBeNull()
  })

  it('allows image-only submit (no text)', async () => {
    const { store } = renderChatWithStore(buildState({}))
    const file = new File([new Uint8Array(64)], 'a.png', { type: 'image/png' })
    const input = screen.getByTestId('attach-image-input') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)
    await screen.findByTestId('staged-attachment-chip')

    const sendBtn = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(sendBtn.disabled).toBe(false)
    fireEvent.click(sendBtn)

    const msgs = Object.values(store.getState().conversation.messages.entities)
    expect(msgs).toHaveLength(1)
    const items = msgs[0]!.items
    expect(items).toHaveLength(1)
    expect(items[0].type).toBe('image')
  })
})

describe('<Chat> auto-compaction render affordance', () => {
  afterEach(() => cleanup())

  it('elides compactedOut messages from the default render and shows a single anchor affordance', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'old-u',
            role: 'user',
            content: 'old user',
            compactedOut: true,
            createdAt: '2026-04-21T00:00:01.000Z',
          },
          {
            id: 'old-a',
            role: 'assistant',
            content: 'old reply',
            terminalReason: 'completed-clean',
            compactedOut: true,
            createdAt: '2026-04-21T00:00:02.000Z',
          },
          {
            id: 'anchor-1',
            role: 'developer',
            content: 'rolled-up summary text',
            compactionAnchor: true,
            createdAt: '2026-04-21T00:00:02.500Z',
          },
          {
            id: 'u-fresh',
            role: 'user',
            content: 'continuing the thread',
            createdAt: '2026-04-21T00:00:03.000Z',
          },
        ],
      }),
    )

    // Default-collapsed: the anchor renders with data-state="closed";
    // the body is forceMount-ed for animation but hidden via
    // data-[state=closed]:hidden, so the user doesn't see the elided
    // messages.
    const anchor = screen.getByTestId('compaction-anchor')
    expect(anchor.getAttribute('data-state')).toBe('closed')
    const body = screen.getByTestId('compaction-anchor-body')
    expect(body.getAttribute('data-state')).toBe('closed')
    // Fresh post-anchor turn renders normally.
    expect(screen.getByText('continuing the thread')).toBeTruthy()
  })

  it('expanding the anchor reveals the original messages with full fidelity, including the rollup summary', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'old-u',
            role: 'user',
            content: 'old user',
            compactedOut: true,
            createdAt: '2026-04-21T00:00:01.000Z',
          },
          {
            id: 'old-a',
            role: 'assistant',
            content: 'old reply',
            terminalReason: 'completed-clean',
            compactedOut: true,
            createdAt: '2026-04-21T00:00:02.000Z',
          },
          {
            id: 'anchor-1',
            role: 'developer',
            content: 'rolled-up summary text',
            compactionAnchor: true,
            createdAt: '2026-04-21T00:00:02.500Z',
          },
          {
            id: 'u-fresh',
            role: 'user',
            content: 'continuing the thread',
            createdAt: '2026-04-21T00:00:03.000Z',
          },
        ],
      }),
    )

    // A thread event, not a dashed box: what happened, then a chevron.
    const trigger = screen.getByTestId('compaction-anchor-trigger')
    expect(trigger.textContent).toBe('2 earlier messages summarized')
    fireEvent.click(trigger)
    expect(trigger.textContent).toBe('2 earlier messages summarized')
    expect(trigger.getAttribute('data-state')).toBe('open')
    expect(screen.getByText('old user')).toBeTruthy()
    expect(screen.getByText('old reply')).toBeTruthy()
    expect(screen.getByText('rolled-up summary text')).toBeTruthy()
  })

  it('renders the in-thread compaction indicator below the most recent user message while compaction is in flight', () => {
    renderChat(
      buildState({
        messages: [
          {
            id: 'u-pending',
            role: 'user',
            content: 'follow-up that triggered compaction',
          },
        ],
        compactionInProgress: true,
      }),
    )
    // A thread event in the operation's own words, not an assistant-shaped
    // turn with an avatar.
    expect(screen.getByTestId('thread-compaction-indicator').textContent).toBe(
      'Summarizing earlier messages…',
    )
    expect(
      within(screen.getByTestId('thread-compaction-indicator')).queryByTestId('message-avatar'),
    ).toBeNull()
  })

  it('renders the in-thread compaction indicator on the manual path (tail is an assistant turn, no pending user message)', () => {
    // Manual-trigger compaction: user clicked the per-turn ring on
    // a completed assistant turn. No pending user message lands
    // beforehand; the indicator still needs to surface so the user
    // gets feedback while the rollup is in flight.
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
          },
        ],
        compactionInProgress: true,
      }),
    )
    expect(screen.getByTestId('thread-compaction-indicator')).toBeTruthy()
  })

  it('does NOT render the in-thread compaction indicator while an assistant slot is streaming', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'q' },
          { id: 'a1', role: 'assistant', content: '' },
        ],
        streamingMessageId: 'a1',
        compactionInProgress: true,
      }),
    )
    expect(screen.queryByTestId('thread-compaction-indicator')).toBeNull()
  })
})

describe('<Chat> error presentation', () => {
  afterEach(() => cleanup())

  it('renders an inline error tile in the thread for a per-turn error with no seated assistant turn', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
        error: {
          kind: 'user',
          copy: "Couldn't reach the node. Check your connection and try again.",
          code: 'reserve_unreachable',
        },
      }),
    )
    const tile = screen.getByTestId('chat-error-tile')
    expect(tile.dataset.code).toBe('reserve_unreachable')
    expect(tile.textContent).toContain("Couldn't reach the node")
    expect(screen.getByTestId('chat-error-retry')).toBeTruthy()
    expect(screen.getByTestId('chat-error-dismiss')).toBeTruthy()
    expect(screen.queryByTestId('composer-blocker')).toBeNull()
  })

  it('clicking the inline tile retry clears the error without appending a duplicate user message', () => {
    // Pre-seat retry: the stream errored before any assistant message
    // was seated. Retry should clear the lingering error and hand off
    // to the listener to stream a fresh turn against the existing
    // user tail — not append a second copy of the user message.
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [{ id: 'u1', role: 'user', content: 'hi' }],
          error: {
            kind: 'user',
            copy: "Couldn't reach the node. Check your connection and try again.",
            code: 'reserve_unreachable',
          },
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    fireEvent.click(screen.getByTestId('chat-error-retry'))
    const after = store.getState().conversation
    const messages = Object.values(after.messages.entities).filter((m): m is ChatMessage => !!m)
    const userMessages = messages.filter((m) => m.role === 'user')
    expect(userMessages).toHaveLength(1)
    expect(userMessages[0].id).toBe('u1')
    expect(after.error).toBeNull()
  })

  it('suppresses the inline tile when the seated assistant turn carries the failure (its status block takes over)', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'partial',
            terminalReason: 'upstream-errored',
          },
        ],
        error: {
          kind: 'user',
          copy: 'The model returned an error. Please try sending the message again.',
          code: 'provider_error',
        },
      }),
    )
    expect(screen.queryByTestId('chat-error-tile')).toBeNull()
    // The reason is the title; the catalog copy, which opens with the same
    // sentence, isn't said twice.
    const block = screen.getByTestId('message-status-block')
    expect(block.textContent).toContain('The model returned an error.')
    expect(block.textContent).toContain('Please try sending the message again.')
    expect(block.textContent?.match(/The model returned an error\./g)).toHaveLength(1)
    expect(screen.getByTestId('message-footer').textContent).not.toContain('returned an error')
  })

  it('renders the composer-blocker for chat_unauthenticated without a retry action', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
        error: {
          kind: 'user',
          copy: 'You need to be signed in to send messages.',
          code: 'chat_unauthenticated',
        },
      }),
    )
    const blocker = screen.getByTestId('composer-blocker')
    expect(blocker.textContent).toContain('Sign in')
    expect(screen.queryByRole('button', { name: 'Start new chat' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()
    expect(screen.queryByTestId('chat-error-tile')).toBeNull()
  })

  it('renders the composer-blocker with a Start new chat action for context_length_exceeded', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
        error: {
          kind: 'user',
          copy: 'This conversation is too long for the current model. Start a new conversation or switch to a model with a larger context window.',
          code: 'context_length_exceeded',
        },
      }),
    )
    const action = screen.getByRole('button', { name: 'Start new chat' })
    expect(action.textContent).toBe('Start new chat')
    expect(screen.queryByRole('button', { name: 'Summarize earlier messages' })).toBeNull()
  })

  // The smallest chat with a cut that keeps the failed exchange: one finished
  // exchange before it. Summarize is offered only while nothing else is running.
  it.each([
    ['idle', {}, true],
    ['streaming', { streamingMessageId: 'a2' }, false],
    ['compacting', { compactionInProgress: true }, false],
  ] as const)(
    'on context_length_exceeded with one exchange to fold, %s',
    (_name, state, offered) => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'turn 1' },
            { id: 'a1', role: 'assistant', content: 'reply 1', terminalReason: 'completed-clean' },
            { id: 'u2', role: 'user', content: 'turn 2' },
            { id: 'a2', role: 'assistant', content: '', terminalReason: 'upstream-errored' },
          ],
          error: {
            kind: 'user',
            copy: 'This conversation is too long for the current model.',
            code: 'context_length_exceeded',
          },
          ...state,
        }),
      )
      expect(screen.getByRole('button', { name: 'Start new chat' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Summarize earlier messages' }) !== null).toBe(
        offered,
      )
    },
  )

  it('offers to summarize on context_length_exceeded when the chat has turns to fold, and runs the manual compaction', () => {
    const exchange = (n: number) => [
      { id: `u${n}`, role: 'user' as const, content: `turn ${n}` },
      {
        id: `a${n}`,
        role: 'assistant' as const,
        content: `reply ${n}`,
        terminalReason: 'completed-clean' as const,
        usageTokens: 100 * n,
      },
    ]
    // The refused turn, as a size refusal leaves it.
    const failed = [
      { id: 'u3', role: 'user' as const, content: 'turn 3' },
      {
        id: 'a3',
        role: 'assistant' as const,
        content: '',
        terminalReason: 'upstream-errored' as const,
      },
    ]
    const seed = buildState({
      messages: [...exchange(1), ...exchange(2), ...failed],
      error: {
        kind: 'user',
        copy: 'This conversation is too long for the current model.',
        code: 'context_length_exceeded',
      },
    })
    const actionLog: string[] = []
    const recorder: Middleware = () => (next) => (action) => {
      if (action && typeof action === 'object' && 'type' in (action as Record<string, unknown>)) {
        actionLog.push((action as { type: string }).type)
      }
      return next(action)
    }
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: { conversation: seed },
      middleware: (getDefault) => getDefault({ serializableCheck }).concat(recorder),
    })
    render(
      <Provider store={store}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <CodecContext.Provider value={mockCodecForChat}>
            <TooltipProvider>
              <Chat conversationId="conv-1" />
            </TooltipProvider>
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>,
    )
    expect(screen.getByRole('button', { name: 'Start new chat' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Summarize earlier messages' }))
    expect(actionLog.filter((t) => t === 'conversation/manualCompactionRequested')).toHaveLength(1)
    expect(store.getState().conversation.error).toBeNull()

    // The summary input was too long as well. Nothing changed, so asking
    // again would fail the same way: the card falls back to a new chat.
    act(() => {
      store.dispatch(
        compactionFailed({
          conversationId: 'conv-1',
          error: {
            kind: 'user',
            copy: 'This conversation is too long for the current model.',
            code: 'context_length_exceeded',
          },
        }),
      )
    })
    expect(screen.getByRole('button', { name: 'Start new chat' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Summarize earlier messages' })).toBeNull()
  })

  it('renders a Retry countdown and disables Retry while retryAfterAt is in the future', () => {
    vi.useFakeTimers()
    try {
      const now = Date.parse('2026-05-13T00:00:00.000Z')
      vi.setSystemTime(now)
      renderChat(
        buildState({
          messages: [{ id: 'u1', role: 'user', content: 'hi' }],
          error: {
            kind: 'user',
            copy: 'Too many requests right now. Please try again shortly.',
            code: 'rate_limited',
            retryAfterAt: now + 12_000,
          },
        }),
      )
      const tile = screen.getByTestId('chat-error-status')
      expect(tile.dataset.cooldown).toBe('true')
      const retry = screen.getByTestId('chat-error-retry') as HTMLButtonElement
      expect(retry.disabled).toBe(true)
      expect(retry.textContent).toContain('Retry in 12s')

      // Tick 5s — countdown moves to 7s, still disabled.
      act(() => {
        vi.advanceTimersByTime(5_000)
      })
      expect(retry.textContent).toContain('Retry in 7s')
      expect(retry.disabled).toBe(true)

      // Pass the deadline — countdown clears, button re-enables.
      act(() => {
        vi.advanceTimersByTime(8_000)
      })
      expect(retry.disabled).toBe(false)
      expect(retry.textContent).toContain('Retry')
      expect(retry.textContent).not.toContain('Retry in')
      expect(tile.dataset.cooldown).toBe('false')
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips the countdown when retryAfterAt is in the past', () => {
    const now = Date.now()
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
        error: {
          kind: 'user',
          copy: 'Too many requests right now. Please try again shortly.',
          code: 'rate_limited',
          retryAfterAt: now - 1_000,
        },
      }),
    )
    const tile = screen.getByTestId('chat-error-status')
    expect(tile.dataset.cooldown).toBe('false')
    const retry = screen.getByTestId('chat-error-retry') as HTMLButtonElement
    expect(retry.disabled).toBe(false)
  })

  it('dismissing the inline tile clears state.error', () => {
    const store = configureStore({
      reducer: { conversation: conversationReducer },
      preloadedState: {
        conversation: buildState({
          messages: [{ id: 'u1', role: 'user', content: 'hi' }],
          error: {
            kind: 'user',
            copy: 'oops',
            code: 'reserve_unreachable',
          },
        }),
      },
    })
    render(
      <Provider store={store}>
        <CodecContext.Provider value={mockCodecForChat}>
          <TooltipProvider>
            <Chat conversationId="conv-1" />
          </TooltipProvider>
        </CodecContext.Provider>
      </Provider>,
    )
    fireEvent.click(screen.getByTestId('chat-error-dismiss'))
    expect(store.getState().conversation.error).toBeNull()
  })
})

// Composer truthfulness under parallel in-flight conversations:
// the composer
// reads streaming state via `selectStreamingMessageIdForCurrentConversation`
// so a stream in conv A does not shut down conv B's composer when B is
// the active conversation. Pin the behaviour with a two-conversation
// seed.
describe('<Chat> composer scoping with another conversation streaming', () => {
  afterEach(() => cleanup())

  it('shows Send (not Stop) and an enabled Send button in B even when A is mid-stream', () => {
    // Seed conv-B as the active conversation with no in-flight stream.
    const seed = buildState({
      conversationId: 'conv-B',
      messages: [],
    })
    // Add conv-A with its own in-flight assistant id. This is the
    // singleton-era trap: an old composer read off `state.streamingMessageId`
    // and would have flipped to Stop here.
    const convA: Conversation = {
      id: 'conv-A',
      createdAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
      dirty: false,
      title: null,
      systemPrompt: '',
      developerContext: '',
      pinnedAt: null,
      streamingMessageId: 'a-running',
      onDevicePhase: null,
      reserveConfirmedAt: null,
      compactionInProgress: false,
      completedSinceLastView: false,
    }
    seed.conversations = conversationsAdapter.upsertOne(seed.conversations, convA)

    renderChat(seed)

    expect(screen.queryByLabelText('Stop streaming')).toBeNull()
    expect(
      (
        screen.getByRole('button', {
          name: 'Send message',
        }) as HTMLButtonElement
      ).getAttribute('aria-label'),
    ).toBe('Send message')
  })

  // Per-conversation `compactionInProgress` scopes the
  // composer compaction gate. A compaction in conv A must NOT gate
  // conv B's composer when B is current.
  it('leaves the composer enabled in B even when A is mid-compaction', () => {
    const seed = buildState({
      conversationId: 'conv-B',
      messages: [],
    })
    const convA: Conversation = {
      id: 'conv-A',
      createdAt: '2026-04-20T00:00:00.000Z',
      updatedAt: '2026-04-20T00:00:00.000Z',
      dirty: false,
      title: null,
      systemPrompt: '',
      developerContext: '',
      pinnedAt: null,
      streamingMessageId: null,
      onDevicePhase: null,
      reserveConfirmedAt: null,
      compactionInProgress: true,
      completedSinceLastView: false,
    }
    seed.conversations = conversationsAdapter.upsertOne(seed.conversations, convA)

    renderChat(seed)

    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })
    const send = screen.getByRole('button', {
      name: 'Send message',
    }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
  })
})

// Auto-mode low-balance: ONE gating rule, parameterized only by what is measured.
// The composer measures the tier against the text-general route representative
// (what Auto dispatches), NOT the persisted manual-override selection — that
// measured target is the whole mechanism, so no account state needs a suppression
// branch on top of it. Regression guard for the false "Balance is too low for this
// model." gate a $0 trial user saw in Auto.
describe('<Chat> Auto-mode low-balance gate', () => {
  const PAID_MODEL = {
    inputModalities: [],
    outputModalities: ['text'],
    contextWindow: 128_000,
    inputUsdPer1m: 3,
    outputUsdPer1m: 15,
  }
  // A catalog row (only `modelId` + `defaultModelInfo` are read by the resolver).
  const row = (modelId: string, info: Record<string, unknown>) =>
    ({
      modelId,
      defaultModelInfo: { inputModalities: ['text'], outputModalities: ['text'], ...info },
    }) as unknown

  const setUnique = (rows: unknown[]) =>
    mockUseUniqueModels.mockReturnValue({
      rows,
      attestedRows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })

  afterEach(() => {
    cleanup()
    mockUseAutoMode.mockReturnValue(false)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: null })
    mockUseUniqueModels.mockReturnValue({
      rows: [],
      attestedRows: [],
      isLoading: false,
      hasResolvedOnce: true,
      error: null,
    })
    mockSession.address = null
  })

  function selectPaidModel() {
    // The persisted (manual-override) pair is a PAID general model — the correct
    // cold-start default even at $0 (the only free model is a specialist).
    mockUseSelectedModel.mockReturnValue({
      operator: DEFAULT_SELECTED_MODEL_OPERATOR,
      modelInfo: PAID_MODEL,
      selectedOperatorId: 1n,
      selectedModelId: 'paid-general',
      isStale: false,
    })
  }

  it('$0 + Auto + paid persisted selection → no gate banner, Send enabled', () => {
    // A $0 trial account: balance below the emergency reserve ⇒ spendable 0 ⇒
    // freeOnly. Auto's text-general representative is the free model, so the tier
    // is measured against a $0 estimate → tier ok → no banner. The pass comes from
    // the measured target alone — there is no free-trial suppression branch behind
    // it.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(true)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 0n })
    setUnique([row('free-general', {}), row('paid-general', PAID_MODEL)])
    selectPaidModel()

    renderChat(buildState({}))
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })

    expect(screen.queryByTestId('low-balance-gate')).toBeNull()
    expect(screen.queryByTestId('low-balance-warning')).toBeNull()
    const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
  })

  it('funded-but-low + Auto → the hard gate FIRES (banner shown, Send disabled)', () => {
    // Spendable just above 0 but below the representative's max-spend ⇒ tier
    // 'gate'. The gate was originally suppressed wholesale in Auto because Auto
    // could route somewhere cheaper than the representative. Now that free models
    // have left a funded account's pool the representative IS what Auto
    // dispatches, so suppressing would only let the turn die at reserve with an
    // error the user can't act on. Blocks pre-send instead.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(true)
    // 500_000 fixed reserve (cold-start, no ALGO price) + 1 ⇒ spendable = 1µUSDC.
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 500_001n })
    setUnique([row('paid-general', PAID_MODEL)])
    selectPaidModel()

    renderChat(buildState({}))
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })

    expect(screen.getByTestId('low-balance-gate')).toBeTruthy()
    const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
  })

  it('funded-but-low + Auto + a free model in the catalog → offers the free-model way out', () => {
    // Blocked, but a free model exists — the card must offer it beside Deposit.
    // Choosing one manually is the sanctioned path now that Auto won't route a
    // funded account there on its own.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(true)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 500_001n })
    setUnique([
      row('paid-general', PAID_MODEL),
      row('free-general', { inputUsdPer1m: 0, outputUsdPer1m: 0 }),
    ])
    selectPaidModel()

    renderChat(buildState({}))
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })

    expect(screen.getByTestId('low-balance-gate')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Use a free model' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Deposit' })).toBeTruthy()
  })

  it('$0 free-trial + Auto with no free model in the catalog → null representative, no gate', () => {
    // The standing guard that deleting the free-trial suppression introduced no
    // false gate. With no free text model, resolveRepresentativeRow REFUSES the
    // paid fallback for a freeOnly account and returns null, so the tier measures
    // a null ModelInfo: undefined rates ⇒ zero estimate ⇒ tier ok. Nothing to
    // suppress — which is why the branch could go. (The dead-end is real, but the
    // designed surface for it is the in-thread add-funds notice, not this gate.)
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(true)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 0n })
    setUnique([row('paid-general', PAID_MODEL)])
    selectPaidModel()

    renderChat(buildState({}))
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })

    expect(screen.queryByTestId('low-balance-gate')).toBeNull()
  })

  it('conversation-driven gate leads with a new chat, not a deposit or a downgrade', () => {
    // The model is affordable for a FRESH turn but not for THIS one — post arm
    // (g) that difference is precisely the conversation, since picker floor and
    // composer estimate are the same estimator differing only by projected
    // input. So the cheapest fix is a new chat on the same model, and the card
    // must say so instead of asking for money or a downgrade.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(false)
    // 100_000 reserve ⇒ 600_000 spendable. PAID_MODEL's fresh-turn floor is
    // ~490_000 (a 32k output budget at $15/1M), so the pick is affordable on an
    // empty chat; 80k carried input tokens add ~$0.24, taking this turn to
    // ~734_000 — above spendable. Exactly the conversation-driven band.
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 700_000n })
    setUnique([row('paid-general', PAID_MODEL)])
    selectPaidModel()

    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hello' },
          { id: 'a1', role: 'assistant', content: 'hi', usageTokens: 80_000 },
        ],
      }),
    )
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })

    expect(screen.getByTestId('low-balance-gate')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start a new chat' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Deposit' })).toBeTruthy()
    // A cheaper-model nudge would be wrong here — this model is fine in a new chat.
    expect(screen.queryByRole('button', { name: 'Use a free model' })).toBeNull()
    expect(screen.getByTestId('low-balance-gate').textContent).toContain(
      'Balance too low for this long conversation.',
    )
  })

  it('withholds the new-chat branch when a big DRAFT gates an empty chat', () => {
    // The projection counts the unsent draft, so a large paste gates on the same
    // arithmetic as a long conversation — but there is no conversation to leave.
    // `onStartNewChat` only navigates to /chat/new, a no-op when you are already
    // there, so offering it would be a button that provably does nothing.
    // Regression.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(false)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 700_000n })
    setUnique([row('paid-general', PAID_MODEL)])
    selectPaidModel()

    renderChat(buildState({}))
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    // ~60k tokens at 4 chars/token: enough input cost to clear spendable on a
    // model whose fresh-turn floor is comfortably under it.
    fireEvent.change(ta, { target: { value: 'x'.repeat(240_000) } })

    // Still gated — the arithmetic is real, only the offered fix was wrong.
    expect(screen.getByTestId('low-balance-gate')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Start a new chat' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Deposit' })).toBeTruthy()
    expect(screen.getByTestId('low-balance-gate').textContent).toContain(
      'Deposit, or switch to a cheaper model.',
    )
  })

  it('manual mode + $0 + paid model → still gates (banner shown, Send disabled)', () => {
    // Manual mode is unchanged: the tier is measured against the picked model, so
    // a $0 user who manually selects a paid model is hard-gated as before.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(false)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 0n })
    selectPaidModel()

    renderChat(buildState({}))
    const ta = screen.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: 'hello' } })

    expect(screen.getByTestId('low-balance-gate')).toBeTruthy()
    const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
  })
})

// The proactive free-allowance card follows the SELECTION, not the account
// state: `resolveFreeQuotaApplies` is the same predicate the sidebar counter
// uses, so the two surfaces can't disagree about whether the next send burns
// quota. Covers the chat-view wiring; the predicate's own truth table lives in
// free-quota-applies.test.ts.
describe('<Chat> free-allowance card', () => {
  const FREE_MODEL = {
    inputModalities: [],
    outputModalities: ['text'],
    inputUsdPer1m: 0,
    outputUsdPer1m: 0,
  }
  const PAID_MODEL = {
    inputModalities: [],
    outputModalities: ['text'],
    inputUsdPer1m: 3,
    outputUsdPer1m: 15,
  }

  const selectModel = (modelInfo: typeof FREE_MODEL | typeof PAID_MODEL, modelId: string) =>
    mockUseSelectedModel.mockReturnValue({
      operator: DEFAULT_SELECTED_MODEL_OPERATOR,
      modelInfo,
      selectedOperatorId: 1n,
      selectedModelId: modelId,
      isStale: false,
    })

  afterEach(() => {
    cleanup()
    mockUseAutoMode.mockReturnValue(false)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: null })
    mockUseFreeQuota.mockReturnValue(null)
    mockSession.address = null
    restoreDefaultSelectedModel()
  })

  // 500_000 fixed reserve (cold-start, no ALGO price) ⇒ spendable $0.50.
  const fundedBalance = { usdcBaseUnits: 1_000_000n, usdcOptedIn: true }

  it('shows the count for a FUNDED account sitting on an explicit free pick', () => {
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAccountBalance.mockReturnValue(fundedBalance)
    mockUseFreeQuota.mockReturnValue({
      remaining: 17,
      limit: 20,
      resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
    })
    selectModel(FREE_MODEL, 'free-general')

    renderChat(buildState({}))

    const card = screen.getByTestId('free-quota-remaining')
    expect(card.textContent).toContain('17 of 20 free messages left today')
  })

  it('hides it once the same funded account switches back to a paid model', () => {
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAccountBalance.mockReturnValue(fundedBalance)
    mockUseFreeQuota.mockReturnValue({
      remaining: 17,
      limit: 20,
      resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
    })
    selectModel(PAID_MODEL, 'paid-general')

    renderChat(buildState({}))

    expect(screen.queryByTestId('free-quota-remaining')).toBeNull()
  })

  it('shows the count in the sub-reserve band, which the old raw-$0 predicate missed', () => {
    // $0.07 held against a $0.50 cold-start reserve ⇒ spendable 0 ⇒ freeOnly:
    // the account routes exactly like a $0 one and drains allowance. Auto + a
    // persisted PAID pair, the shape that used to hide the card entirely.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAutoMode.mockReturnValue(true)
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 70_000n, usdcOptedIn: true })
    mockUseFreeQuota.mockReturnValue({
      remaining: 4,
      limit: 20,
      resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
    })
    selectModel(PAID_MODEL, 'paid-general')

    renderChat(buildState({}))

    expect(screen.getByTestId('free-quota-remaining').textContent).toContain(
      '4 of 20 free messages left today',
    )
  })

  it('stays hidden for a sub-reserve account that was never provisioned', () => {
    // The opt-in is load-bearing: freeTicketAllowance reports a full N/N for any
    // address, but this one can't open a ticket to spend a single one.
    mockSession.address = 'Z'.padEnd(58, 'Z')
    mockUseAccountBalance.mockReturnValue({ usdcBaseUnits: 70_000n, usdcOptedIn: false })
    mockUseFreeQuota.mockReturnValue({
      remaining: 17,
      limit: 20,
      resetAtMs: Date.now() + 3 * 60 * 60 * 1000,
    })
    selectModel(PAID_MODEL, 'paid-general')

    renderChat(buildState({}))

    expect(screen.queryByTestId('free-quota-remaining')).toBeNull()
  })
})

describe('<Chat> message anatomy', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  describe('footer meta', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-10-07T18:00:00.000Z'))
    })

    it('reads age · Stopped · cost on a stopped turn, after the actions', async () => {
      const finishedAt = '2026-10-07T14:41:04.000Z'
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'partial',
              terminalReason: 'user-aborted',
              createdAt: '2026-10-07T14:40:00.000Z',
              finishedAt,
              microUsdcCharged: 500,
            },
          ],
        }),
      )
      const footer = screen.getByTestId('message-footer')
      const meta = within(footer).getByTestId('message-meta')
      // 18:00 − 14:41: an age, not a clock time, and no duration for users.
      expect(meta.textContent).toBe('3 hr ago·Stopped·$0.0005')
      const time = within(meta).getByTestId('message-time')
      expect(time.getAttribute('dateTime')).toBe(finishedAt)
      const row = within(footer).getByTestId('message-action-row')
      expect(row.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      // The hover holds the full moment, and — in a dev build like this test
      // run — how long the turn took.
      act(() => time.focus())
      fireEvent.focus(time)
      const detail = await screen.findAllByText(
        `${formatTurnTimestamp(new Date(finishedAt))} · took 1m 4s`,
      )
      expect(detail.length).toBeGreaterThan(0)
    })

    it('ages a row from before finish times were kept by its seat time, with no duration', async () => {
      const createdAt = '2026-10-07T14:40:00.000Z'
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'reply',
              terminalReason: 'completed-clean',
              createdAt,
            },
          ],
        }),
      )
      expect(screen.getByTestId('message-meta').textContent).toBe('3 hr ago')
      const time = screen.getByTestId('message-time')
      act(() => time.focus())
      fireEvent.focus(time)
      const detail = await screen.findAllByText(formatTurnTimestamp(new Date(createdAt)))
      expect(detail.length).toBeGreaterThan(0)
      expect(screen.queryByText(/took/)).toBeNull()
    })
  })

  it('draws the caret only on text still arriving', () => {
    const { unmount } = renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          { id: 'a1', role: 'assistant', content: 'Here are the headlines' },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('assistant-text').getAttribute('data-caret')).toBe('on')
    unmount()
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'Here are the headlines',
            terminalReason: 'completed-clean',
          },
        ],
      }),
    )
    expect(screen.getByTestId('assistant-text').hasAttribute('data-caret')).toBe(false)
  })

  it('moves the caret off text once a later step lands after it', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            customItems: [
              { type: 'text', id: 't1', text: 'Let me look that up.', annotations: [] },
              {
                type: 'zs_tool_call',
                id: 'h1',
                callId: 'c1',
                tool: 'zs_web_search',
                status: 'in_progress',
              },
            ],
          },
        ],
        streamingMessageId: 'a1',
      }),
    )
    expect(screen.getByTestId('assistant-text').hasAttribute('data-caret')).toBe(false)
  })

  it('renders nothing after the footer of the last turn', () => {
    renderChat(
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'reply',
            terminalReason: 'completed-clean',
            usageTokens: 600,
          },
        ],
      }),
    )
    const footer = screen.getByTestId('message-footer')
    expect(footer.nextElementSibling).toBeNull()
    expect(screen.queryByTestId('step-run-line')).toBeNull()
  })

  describe('cut-off row', () => {
    it('names the cut-off briefly and keeps the full explanation for the tooltip', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: 'The three biggest risks are',
              terminalReason: 'completed-clean',
              incompleteReason: 'max_output_tokens',
            },
          ],
        }),
      )
      const row = screen.getByTestId('message-incomplete-notice')
      expect(row.textContent).toBe('Cut off: the model hit its output limit')
      // It ends the body, before the footer, and isn't red.
      expect(row.className).not.toContain('destructive')
      expect(
        row.compareDocumentPosition(screen.getByTestId('message-footer')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      // The long copy rides along for coarse pointers, where no tooltip opens.
      expect(screen.getByText(/reached its output-token limit/)).toBeTruthy()
    })

    it('uses the content filter’s own copy as its label', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'hi' },
            {
              id: 'a1',
              role: 'assistant',
              content: '',
              terminalReason: 'completed-clean',
              incompleteReason: 'content_filter',
            },
          ],
        }),
      )
      expect(screen.getByTestId('message-incomplete-notice').textContent).toBe(
        'Response withheld by a content filter. Try rephrasing your request.',
      )
    })
  })

  describe('user turn', () => {
    const doc: DocumentItem = {
      type: 'document',
      id: 'd1',
      name: 'q3-board-update.pdf',
      mime: 'application/pdf',
      text: 'board',
      bytes: 1536,
    }

    it('puts attachments above the bubble and the actions below it', () => {
      renderChat(
        buildState({
          messages: [
            {
              id: 'u1',
              role: 'user',
              content: '',
              customItems: [
                doc,
                { type: 'text', id: 'u1-t', text: 'Summarize this', annotations: [] },
              ],
            },
          ],
        }),
      )
      const bubble = screen.getByTestId('user-message-bubble')
      const card = screen.getByTestId('user-attachment-document')
      expect(bubble.contains(card)).toBe(false)
      expect(card.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(
        bubble.compareDocumentPosition(screen.getByTestId('user-message-copy')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(card.textContent).toContain('q3-board-update.pdf')
      expect(card.textContent).toContain('PDF · 1.5 KB')
    })

    it('keeps attachments in place while the message is edited', () => {
      renderChat(
        buildState({
          messages: [
            {
              id: 'u1',
              role: 'user',
              content: '',
              customItems: [
                doc,
                { type: 'text', id: 'u1-t', text: 'Summarize this', annotations: [] },
              ],
            },
          ],
        }),
      )
      fireEvent.click(screen.getByTestId('user-message-edit'))
      const editor = screen.getByTestId('user-message-editor')
      const card = screen.getByTestId('user-attachment-document')
      expect(card.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })
  })

  describe('edit mode', () => {
    const thread = () =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'first' },
          { id: 'a1', role: 'assistant', content: 'reply one', terminalReason: 'completed-clean' },
          { id: 'u2', role: 'user', content: 'second' },
          { id: 'a2', role: 'assistant', content: 'reply two', terminalReason: 'completed-clean' },
        ],
      })
    const section = (id: string) =>
      document.querySelector(`section[data-message-id="${id}"]`) as HTMLElement

    it('dims what the edit replaces and says how much, until it is cancelled', () => {
      renderChat(thread())
      fireEvent.click(screen.getAllByTestId('user-message-edit')[0])
      expect(section('u1').className).not.toContain('opacity-40')
      for (const id of ['a1', 'u2', 'a2']) expect(section(id).className).toContain('opacity-40')
      const event = screen.getByTestId('edit-replaces-event')
      expect(event.textContent).toBe('Sending replaces the 3 messages below')
      // It sits between the editor and the first turn it would replace.
      expect(
        section('u1').compareDocumentPosition(event) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(
        event.compareDocumentPosition(section('a1')) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      fireEvent.click(screen.getByTestId('user-message-edit-cancel'))
      expect(screen.queryByTestId('edit-replaces-event')).toBeNull()
      for (const id of ['a1', 'u2', 'a2']) {
        expect(section(id).className).not.toContain('opacity-40')
      }
    })

    it('names the single reply an edit of the last user turn replaces', () => {
      renderChat(thread())
      fireEvent.click(screen.getAllByTestId('user-message-edit')[1])
      expect(screen.getByTestId('edit-replaces-event').textContent).toBe(
        'Sending replaces the reply below',
      )
      expect(section('u1').className).not.toContain('opacity-40')
      expect(section('a2').className).toContain('opacity-40')
    })

    it('keeps one editor open at a time, and the dimming with it', () => {
      renderChat(thread())
      fireEvent.click(screen.getAllByTestId('user-message-edit')[0])
      fireEvent.click(screen.getByTestId('user-message-edit'))
      // u1's editor closed when u2's opened; only what u2's edit replaces dims.
      expect(screen.getAllByTestId('user-message-editor')).toHaveLength(1)
      expect(within(section('u2')).getByTestId('user-message-editor')).toBeTruthy()
      expect(section('a1').className).not.toContain('opacity-40')
      expect(section('a2').className).toContain('opacity-40')
      fireEvent.click(screen.getByTestId('user-message-edit-cancel'))
      expect(screen.queryByTestId('user-message-editor')).toBeNull()
      expect(screen.queryByTestId('edit-replaces-event')).toBeNull()
    })

    it('calls a lone user turn below a message, not a reply', () => {
      renderChat(
        buildState({
          messages: [
            { id: 'u1', role: 'user', content: 'first' },
            { id: 'u2', role: 'user', content: 'sent after a failure' },
          ],
        }),
      )
      fireEvent.click(screen.getAllByTestId('user-message-edit')[0])
      expect(screen.getByTestId('edit-replaces-event').textContent).toBe(
        'Sending replaces the message below',
      )
    })

    it('says nothing when there is nothing below to replace', () => {
      renderChat(buildState({ messages: [{ id: 'u1', role: 'user', content: 'only' }] }))
      fireEvent.click(screen.getByTestId('user-message-edit'))
      expect(screen.queryByTestId('edit-replaces-event')).toBeNull()
    })

    it('shows the key hint while Send is available', () => {
      renderChat(thread())
      fireEvent.click(screen.getAllByTestId('user-message-edit')[0])
      const editor = screen.getByTestId('user-message-editor')
      expect(within(editor).queryByTestId('user-message-edit-helper')).toBeNull()
      expect(editor.textContent).toContain('Esc cancel')
      expect(editor.textContent).toContain('↵ send')
      expect(
        (within(editor).getByTestId('user-message-edit-save') as HTMLButtonElement).disabled,
      ).toBe(false)
    })

    it('swaps the key hint for the reason Send is unavailable', () => {
      mockUseSelectedModel.mockReturnValue({
        operator: null,
        modelInfo: null,
        selectedOperatorId: null,
        selectedModelId: null,
        isStale: false,
      })
      try {
        renderChat(thread())
        fireEvent.click(screen.getAllByTestId('user-message-edit')[0])
        const editor = screen.getByTestId('user-message-editor')
        expect(within(editor).getByTestId('user-message-edit-helper').textContent).toBe(
          'Pick a model to send the edit.',
        )
        expect(editor.textContent).not.toContain('Esc')
        expect(
          (within(editor).getByTestId('user-message-edit-save') as HTMLButtonElement).disabled,
        ).toBe(true)
      } finally {
        restoreDefaultSelectedModel()
      }
    })
  })

  describe('a tool round its turn ended mid-flight', () => {
    const turn = (terminalReason: ChatMessage['terminalReason'], streaming = false) =>
      buildState({
        messages: [
          { id: 'u1', role: 'user', content: 'headlines?' },
          {
            id: 'a1',
            role: 'assistant',
            content: 'Here are some of today',
            terminalReason,
            zsToolCalls: [
              {
                tool: 'zs_web_search',
                status: 'in_progress',
                action: { type: 'search', query: 'top news' },
              },
            ],
          },
        ],
        streamingMessageId: streaming ? 'a1' : null,
      })

    it('stops shimmering and says the turn was stopped', () => {
      renderChat(turn('user-aborted'))
      const strip = screen.getByTestId('zs-tool-activity')
      expect(strip.textContent).toBe('Searching for “top news” · stopped')
      expect(strip.querySelector('.shimmer')).toBeNull()
      expect(strip.getAttribute('role')).toBeNull()
    })

    it('says failed when the turn failed, and interrupted when it never ended', () => {
      renderChat(turn('transport-broken'))
      expect(screen.getByTestId('zs-tool-activity-ended').textContent).toBe(' · failed')
      cleanup()
      renderChat(turn(null))
      expect(screen.getByTestId('zs-tool-activity-ended').textContent).toBe(' · interrupted')
    })

    it('reads as done when the turn still finished clean', () => {
      renderChat(turn('completed-clean'))
      const strip = screen.getByTestId('zs-tool-activity')
      expect(strip.textContent).toBe('Searched for “top news”')
      expect(strip.querySelector('.shimmer')).toBeNull()
    })

    it('still shimmers while its turn is streaming', () => {
      renderChat(turn(null, true))
      const strip = screen.getByTestId('zs-tool-activity')
      expect(strip.querySelector('.shimmer')).not.toBeNull()
      expect(screen.queryByTestId('zs-tool-activity-ended')).toBeNull()
    })
  })

  it('draws a pre-seat failure as the picked model’s turn', () => {
    renderChat(
      buildState({
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
        error: { kind: 'user', copy: 'The operator is busy right now.', code: 'rate_limited' },
      }),
    )
    const tile = screen.getByTestId('chat-error-tile')
    expect(within(tile).getByTestId('message-avatar').getAttribute('data-model-id')).toBe(
      'test-model',
    )
    expect(within(tile).getByText('test-model')).toBeTruthy()
    expect(within(tile).getByTestId('chat-error-status').textContent).toContain(
      'The operator is busy right now.',
    )
  })
})

describe('<Chat> adaptive grouping', () => {
  afterEach(() => cleanup())

  const at = (sec: number) => new Date(Date.UTC(2026, 9, 8, 12, 0, sec)).toISOString()
  const thought = (id: string, from?: number, to?: number): ReasoningItem => ({
    type: 'reasoning',
    id,
    text: `Weighing the sources for ${id}.`,
    ...(from !== undefined ? { startedAt: at(from) } : {}),
    ...(to !== undefined ? { endedAt: at(to) } : {}),
  })
  const round = (id: string, tool: string, over: Partial<ZsToolCallItem> = {}): ZsToolCallItem => ({
    type: 'zs_tool_call',
    id,
    callId: `c-${id}`,
    tool,
    status: 'completed',
    ...over,
  })
  const answer = (id: string, text = 'Here is what I found.'): TextItem => ({
    type: 'text',
    id,
    text,
    annotations: [],
  })
  const turn = (items: ResponseItem[], streaming = false) =>
    buildState({
      messages: [
        { id: 'u1', role: 'user', content: 'news?' },
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          customItems: items,
          ...(streaming ? {} : { terminalReason: 'completed-clean' as const }),
        },
      ],
      streamingMessageId: streaming ? 'a1' : null,
    })
  const stacks = () => screen.getAllByTestId('step-stack')
  // search → think → read 3 pages → think: four rows (`#2a`'s example).
  const longRun = (stamped = true): ResponseItem[] => [
    round('s1', 'zs_web_search', stamped ? { startedAt: at(0), endedAt: at(2) } : {}),
    stamped ? thought('r1', 2, 4) : thought('r1'),
    ...['p1', 'p2', 'p3'].map((id) =>
      round(id, 'zs_web_read', stamped ? { startedAt: at(5), endedAt: at(7) } : {}),
    ),
    stamped ? thought('r2', 7, 8) : thought('r2'),
  ]

  it('a run of 3 rows stays an open stack', () => {
    renderChat(
      turn([
        round('s1', 'zs_web_search'),
        thought('r1', 0, 2),
        round('p1', 'zs_web_read'),
        answer('t'),
      ]),
    )
    const [stack] = stacks()
    expect(stack.getAttribute('data-run')).toBe('open')
    expect(screen.queryByTestId('step-run-summary')).toBeNull()
    expect(screen.getAllByTestId('zs-tool-activity')).toHaveLength(2)
  })

  it('a run of 4 rows folds into one summary row: icons, words and the time it took', () => {
    renderChat(turn([...longRun(), answer('t')]))
    const [stack] = stacks()
    expect(stack.getAttribute('data-run')).toBe('folded')
    expect(stack.children).toHaveLength(1)
    expect(screen.getByTestId('step-run-summary-label').textContent).toBe(
      'Searched the web and read 3 pages',
    )
    // Search, then read; thoughts add no icon.
    const trigger = screen.getByTestId('step-run-summary-trigger')
    expect(trigger.querySelectorAll('[data-slot="step-icon"]')).toHaveLength(2)
    // 0–4s, then 5–8s: the gap between them isn't counted.
    expect(screen.getByTestId('step-run-duration').textContent).toBe('7s')
    expect(screen.getByTestId('step-run-summary').getAttribute('data-state')).toBe('closed')
  })

  it('opens to the timeline: every row, thoughts as two lines that still open in full', () => {
    renderChat(turn([...longRun(), answer('t')]))
    fireEvent.click(screen.getByTestId('step-run-summary-trigger'))
    expect(screen.getByTestId('step-run-summary').getAttribute('data-state')).toBe('open')
    const timeline = screen.getByTestId('step-timeline')
    expect(within(timeline).getAllByTestId('step-timeline-step')).toHaveLength(4)
    const previews = within(timeline).getAllByTestId('reasoning-preview')
    expect(previews).toHaveLength(2)
    expect(previews[0].className).toContain('line-clamp-2')
    expect(previews[0].textContent).toBe('Weighing the sources for r1.')
    // The chevron opens the whole thought, and the preview steps aside.
    fireEvent.click(within(timeline).getAllByTestId('reasoning-disclosure-summary')[0])
    expect(within(timeline).getAllByTestId('reasoning-preview')).toHaveLength(1)
  })

  it('answer text never folds; each run decides for itself', () => {
    renderChat(
      turn([
        round('s0', 'zs_web_search'),
        answer('t1', 'Found the roadmap.'),
        ...longRun(),
        answer('t2'),
      ]),
    )
    expect(stacks().map((s) => s.getAttribute('data-run'))).toEqual(['open', 'folded'])
    expect(screen.getAllByTestId('assistant-text').map((t) => t.textContent)).toEqual([
      'Found the roadmap.',
      'Here is what I found.',
    ])
  })

  it('a turn saved before stamps: the summary row has no time', () => {
    renderChat(turn([...longRun(false), answer('t')]))
    expect(screen.getByTestId('step-run-summary-label').textContent).toBe(
      'Searched the web and read 3 pages',
    )
    expect(screen.queryByTestId('step-run-duration')).toBeNull()
  })

  it('while live, the run is one line, updated in place as steps change', () => {
    const { store } = renderChat(turn([thought('r1', 0)], true))
    const line = screen.getByTestId('step-run-line')
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Thinking…')
    act(() => {
      store.dispatch(
        outputItemOpened({
          messageId: 'a1',
          item: round('s1', 'zs_web_search', {
            status: 'in_progress',
            action: { type: 'search', query: 'top news' },
          }),
          at: at(3),
        }),
      )
    })
    expect(screen.getByTestId('step-run-line')).toBe(line)
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Searching for “top news”…')
    act(() => {
      store.dispatch(
        zsToolCallStatusChanged({
          messageId: 'a1',
          itemId: 's1',
          status: 'completed',
          at: at(5),
        }),
      )
    })
    // The pause after a settled step is the line's too, not a row below it.
    expect(screen.getByTestId('step-run-line')).toBe(line)
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Reviewing results…')
    // One line (and its live region), nothing below it.
    expect(stacks()).toHaveLength(1)
    expect([...stacks()[0].children].map((c) => c.getAttribute('data-testid'))).toEqual([
      'step-run-line',
      'step-run-live-region',
    ])
  })

  it('settles once, when answer text begins: a short run grows into its stack below the line', () => {
    const { store } = renderChat(
      turn([round('s1', 'zs_web_search', { startedAt: at(0), endedAt: at(2) })], true),
    )
    expect(stacks()[0].getAttribute('data-run')).toBe('live')
    act(() => {
      store.dispatch(textDeltaAppended({ messageId: 'a1', itemId: 't', delta: 'Here.', at: at(3) }))
    })
    expect(screen.queryByTestId('step-run-line')).toBeNull()
    expect(stacks()[0].getAttribute('data-run')).toBe('open')
    expect(screen.getByTestId('zs-tool-activity').textContent).toBe('Searched the web')
  })

  it('a long run opened while live stays open as it settles into its summary row', () => {
    const { store } = renderChat(turn(longRun(), true))
    fireEvent.click(screen.getByTestId('step-run-line-trigger'))
    expect(screen.getByTestId('step-run-line').getAttribute('data-state')).toBe('open')
    act(() => {
      store.dispatch(streamTerminated({ messageId: 'a1', reason: 'completed-clean' }))
    })
    expect(screen.queryByTestId('step-run-line')).toBeNull()
    expect(screen.getByTestId('step-run-summary').getAttribute('data-state')).toBe('open')
  })

  it('announces the step, never the counter', () => {
    const startedAt = new Date(Date.now() - 12_000).toISOString()
    renderChat(turn([{ ...thought('r1'), startedAt }], true))
    const counter = screen.getByTestId('step-run-live-elapsed')
    expect(counter.textContent).toBe('12s')
    expect(counter.getAttribute('aria-hidden')).toBe('true')
    expect(counter.closest('[role="status"]')).toBeNull()
    // The region is outside the line's button, whose contents aren't
    // reliably announced.
    const region = screen.getByTestId('step-run-live-region')
    expect(region.getAttribute('role')).toBe('status')
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.textContent).toBe('Thinking…')
    expect(region.closest('button')).toBeNull()
    expect(screen.getByTestId('step-run-line').querySelector('[role="status"]')).toBeNull()
  })

  it('counts only client calls that ran: one refused in a stamped turn takes no time', () => {
    const docs = (id: string, over: Partial<ToolCallItem> = {}): ToolCallItem => ({
      type: 'tool_call',
      id,
      name: 'zerosignal_docs',
      arguments: '{}',
      ...over,
    })
    renderChat(
      turn([
        round('s1', 'zs_web_search', { startedAt: at(0), endedAt: at(2) }),
        thought('r1', 2, 3),
        docs('d1', { startedAt: at(3), endedAt: at(4) }),
        thought('r2', 4, 5),
        // Never ran (refused, say): no stamps, and no time.
        docs('d2'),
        answer('t'),
      ]),
    )
    expect(screen.getByTestId('step-run-summary-label').textContent).toBe(
      'Searched the web and the ZeroSignal docs',
    )
    expect(screen.getByTestId('step-run-duration').textContent).toBe('5s')
  })

  it('a folded run of nothing but thoughts reads as one, with its icon', () => {
    const blank = (id: string): TextItem => answer(id, '  ')
    renderChat(
      turn([
        thought('r1', 0, 1),
        blank('b1'),
        thought('r2', 1, 2),
        blank('b2'),
        thought('r3', 2, 3),
        blank('b3'),
        thought('r4', 3, 5),
      ]),
    )
    expect(screen.getByTestId('step-run-summary-label').textContent).toBe('Thought for 5s')
    const trigger = screen.getByTestId('step-run-summary-trigger')
    expect(trigger.querySelectorAll('[data-slot="step-icon"] svg')).toHaveLength(1)
  })

  it('the first delta of an answer leaves the line on its step, icon and count intact', () => {
    const startedAt = new Date(Date.now() - 12_000).toISOString()
    renderChat(turn([{ ...thought('r1'), startedAt }, answer('t', '')], true))
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Thinking…')
    expect(screen.getByTestId('step-run-live-elapsed').textContent).toBe('12s')
    expect(
      screen.getByTestId('step-run-line-trigger').querySelector('[data-slot="step-icon"] svg'),
    ).not.toBeNull()
  })

  it('an image on its way keeps its run live above the loader, and it settles only once', () => {
    const { store } = renderChat(
      turn(
        [
          round('s1', 'zs_web_search', { startedAt: at(0), endedAt: at(1) }),
          round('g1', 'zs_image_generation', { status: 'in_progress', startedAt: at(1) }),
        ],
        true,
      ),
    )
    expect(stacks()[0].getAttribute('data-run')).toBe('live')
    expect(screen.getByTestId('step-run-live-label').textContent).toBe('Generating an image…')
    act(() => {
      store.dispatch(
        zsToolCallStatusChanged({
          messageId: 'a1',
          itemId: 'g1',
          status: 'completed',
          at: at(9),
        }),
      )
    })
    // Still the one live run, not a settled one that went live again.
    expect(stacks()[0].getAttribute('data-run')).toBe('live')
  })

  it('a thought with no text (reasoning the model kept encrypted) has nothing to open', () => {
    renderChat(
      turn([
        round('l1', 'zs_web_search'),
        { type: 'reasoning', id: 'r1', text: '' },
        round('p1', 'zs_web_read'),
        { type: 'reasoning', id: 'r2', text: '  ' },
        answer('t'),
      ]),
    )
    fireEvent.click(screen.getByTestId('step-run-summary-trigger'))
    const timeline = screen.getByTestId('step-timeline')
    const thoughts = within(timeline).getAllByTestId('reasoning-disclosure')
    expect(thoughts.map((t) => t.textContent)).toEqual(['Thought', 'Thought'])
    // No chevron, no empty body, no blank preview.
    for (const t of thoughts) expect(t.querySelector('button, svg.lucide-chevron-down')).toBeNull()
    expect(within(timeline).queryByTestId('reasoning-preview')).toBeNull()
    expect(within(timeline).queryByTestId('reasoning-disclosure-body')).toBeNull()
  })
})
