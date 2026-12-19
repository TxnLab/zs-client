/* @vitest-environment jsdom */
import 'fake-indexeddb/auto'
import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setActiveCredentialId } from '../persistence/idb'
import { serializableCheck } from '../state/serializable'

setActiveCredentialId('test-credential')
import { Provider } from 'react-redux'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  isRedirect,
  redirect,
} from '@tanstack/react-router'

import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  type Conversation,
  type ConversationState,
} from '../state/conversation/slice'
import { CodecContext } from '../state/provider'
import { Route as ChatRoute } from './chat'
import { setSessionRouteGate } from '../auth/route-gate'
import type { EncryptionCodec } from '../persistence/index'

// The catalog hooks pull in @tanstack/react-query consumers; stub
// them out so the route-level tests don't have to wire up the real
// chain-read.
vi.mock('../operators/catalog', () => ({
  useOperatorCatalog: () => ({
    rows: [],
    isLoading: false,
    hasResolvedOnce: true,
    error: null,
  }),
  // Return a ready selection so the composer Send gate is open in
  // tests that exercise first-send route navigation.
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
      | { imageToolRateMicroUsdc?: number; imageEditToolRateMicroUsdc?: number }
      | null
      | undefined,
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

import { ChatViewLayout, Chat } from '../chat/chat-view'
import { ANY_COMPOSER_PLACEHOLDER } from '../chat/composer-placeholders'

const mockCodec: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

function buildState(input: {
  conversations?: Conversation[]
  currentConversationId?: string | null
}): ConversationState {
  return {
    conversations: conversationsAdapter.upsertMany(
      conversationsAdapter.getInitialState(),
      input.conversations ?? [],
    ),
    messages: messagesAdapter.getInitialState(),
    currentConversationId: input.currentConversationId ?? null,
    hydrationStatus: 'ready',
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

function mkConv(id: string, overrides?: Partial<Conversation>): Conversation {
  return {
    id,
    createdAt: '2026-04-21T00:00:00.000Z',
    updatedAt: '2026-04-21T00:00:00.000Z',
    dirty: false,
    title: id.toUpperCase(),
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

beforeEach(() => {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {}
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

interface MountOpts {
  initialPath: string
  state: ConversationState
}

async function mountAt({ initialPath, state }: MountOpts) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: state },
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  // Mirror the production tree shape: /chat parent layout with
  // /chat/index → redirect, /chat/new, and /chat/$id child routes.
  const rootRoute = createRootRoute()
  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: 'chat',
    component: () => (
      <ChatViewLayout>
        <Outlet />
      </ChatViewLayout>
    ),
  })
  const chatIndexRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: '/',
    beforeLoad: () => {
      throw redirect({ to: '/chat/new', replace: true })
    },
  })
  const chatNewRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: 'new',
    component: () => <Chat emptyState />,
  })
  const chatIdRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: '$id',
    component: function ChatById() {
      const { id } = chatIdRoute.useParams()
      return <Chat conversationId={id} />
    },
  })

  const router = createRouter({
    routeTree: rootRoute.addChildren([
      chatRoute.addChildren([chatIndexRoute, chatNewRoute, chatIdRoute]),
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    defaultPreload: false,
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <CodecContext.Provider value={mockCodec}>
            <RouterProvider router={router} />
          </CodecContext.Provider>
        </QueryClientProvider>
      </Provider>,
    )
  })
  return { router, store, utils }
}

describe('/chat dynamic routing', () => {
  it('redirects /chat to /chat/new', async () => {
    const { router } = await mountAt({
      initialPath: '/chat',
      state: buildState({}),
    })
    expect(router.state.location.pathname).toBe('/chat/new')
  })

  it('redirects /chat?<qs> to /chat/new (strips query)', async () => {
    const { router } = await mountAt({
      initialPath: '/chat?ref=1',
      state: buildState({}),
    })
    expect(router.state.location.pathname).toBe('/chat/new')
  })

  it('renders empty-state composer centering on /chat/new', async () => {
    const { utils } = await mountAt({
      initialPath: '/chat/new',
      state: buildState({}),
    })
    const surfaces = utils.getAllByTestId('chat-surface')
    expect(surfaces.length).toBeGreaterThan(0)
    for (const surface of surfaces) {
      expect(surface.dataset.emptyState).toBe('true')
      expect(surface.className).toContain('justify-center')
    }
  })

  it('renders bottom-anchored layout on /chat/$id', async () => {
    const { utils } = await mountAt({
      initialPath: '/chat/conv-1',
      state: buildState({
        conversations: [mkConv('conv-1')],
      }),
    })
    const surfaces = utils.getAllByTestId('chat-surface')
    expect(surfaces.length).toBeGreaterThan(0)
    for (const surface of surfaces) {
      expect(surface.dataset.emptyState).toBe('false')
      expect(surface.className).not.toContain('justify-center')
    }
  })

  it('redirects unknown conversation ids on /chat/$id to /chat/new (silent 404)', async () => {
    const { router } = await mountAt({
      initialPath: '/chat/does-not-exist',
      state: buildState({
        conversations: [mkConv('something-else')],
      }),
    })
    // Mount-side effect runs after first paint; flush microtasks.
    await act(async () => {
      await Promise.resolve()
    })
    expect(router.state.location.pathname).toBe('/chat/new')
  })

  it('aligns slice currentConversationId from the route param on /chat/$id', async () => {
    const { router, store } = await mountAt({
      initialPath: '/chat/conv-1',
      state: buildState({
        conversations: [mkConv('conv-1'), mkConv('conv-2')],
        currentConversationId: 'conv-2',
      }),
    })
    expect(router.state.location.pathname).toBe('/chat/conv-1')
    // The route → slice alignment for /chat/$id flows through
    // `switchConversation`, which awaits an IndexedDB read before
    // dispatching `currentConversationSet`. A single microtask flush
    // isn't enough; wait until the slice reflects the route param.
    await waitFor(() => expect(store.getState().conversation.currentConversationId).toBe('conv-1'))
  })

  it('forces slice currentConversationId to null on /chat/new', async () => {
    const { store } = await mountAt({
      initialPath: '/chat/new',
      state: buildState({
        conversations: [mkConv('conv-1')],
        currentConversationId: 'conv-1',
      }),
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(store.getState().conversation.currentConversationId).toBeNull()
  })

  it('first send on /chat/new replace-navigates to /chat/$id', async () => {
    const { router, store, utils } = await mountAt({
      initialPath: '/chat/new',
      state: buildState({}),
    })
    expect(router.state.location.pathname).toBe('/chat/new')

    // Type something and click Send. The catalog mock is wired to a
    // ready selection (operator + modelId set), so the composer Send
    // gate is open.
    const textarea = utils.getByPlaceholderText(ANY_COMPOSER_PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set
      setter?.call(textarea, 'first message')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendBtn = utils.getByRole('button', { name: 'Send message' })
    await act(async () => {
      sendBtn.click()
      await Promise.resolve()
    })

    // The conversation id materialized via conversationCreated() and
    // the route replaced /chat/new with /chat/$id.
    const newId = store.getState().conversation.currentConversationId
    expect(newId).not.toBeNull()
    expect(router.state.location.pathname).toBe(`/chat/${newId}`)
  })

  it('back from /chat/$id (after replace) goes to the entry before /chat/new, not back to /chat/new', async () => {
    // History posture invariant: replace-navigate from /chat/new to
    // /chat/$id keeps the back stack pointing at whatever route the
    // user came from before /chat/new — not at /chat/new itself.
    const { router } = await mountAt({
      initialPath: '/',
      state: buildState({
        conversations: [mkConv('conv-1')],
      }),
    })
    expect(router.state.location.pathname).toBe('/')
    await act(async () => {
      await router.navigate({ to: '/chat/new' })
    })
    expect(router.state.location.pathname).toBe('/chat/new')
    // Replace-navigate as the composer does on first send.
    await act(async () => {
      await router.navigate({
        to: '/chat/$id',
        params: { id: 'conv-1' },
        replace: true,
      })
    })
    expect(router.state.location.pathname).toBe('/chat/conv-1')
    await act(async () => {
      router.history.back()
      await Promise.resolve()
    })
    // Back should land on the original entry ('/'), skipping
    // /chat/new because it was replaced.
    expect(router.state.location.pathname).toBe('/')
  })
})

// The mirrored tree above has no auth gate, so the real route's `beforeLoad`
// is exercised directly (same shape as the /recover guard test).
describe('/chat signed-out guard', () => {
  const beforeLoad = (ChatRoute.options as { beforeLoad?: () => void }).beforeLoad

  afterEach(() => {
    setSessionRouteGate({ ready: false, hasPublicKey: false, hasWarmRecord: false })
  })

  it('sends a visitor with no session to /login, never the marketing /', () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: false })
    let thrown: unknown
    try {
      beforeLoad!()
    } catch (e) {
      thrown = e
    }
    expect(isRedirect(thrown)).toBe(true)
    expect((thrown as { options: { to?: string } }).options.to).toBe('/login')
  })

  it('admits a warm-but-locked visitor (the lock panel handles it)', () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: true })
    expect(() => beforeLoad!()).not.toThrow()
  })

  it('does not bounce before the session gate has resolved', () => {
    setSessionRouteGate({ ready: false, hasPublicKey: false, hasWarmRecord: false })
    expect(() => beforeLoad!()).not.toThrow()
  })
})
