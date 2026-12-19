import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { Provider } from 'react-redux'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { useState } from 'react'

import { ChatSearchModal } from './chat-search-modal'
import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  type Conversation,
  type ConversationState,
} from '../state/conversation/slice'
import { SidebarProvider } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { setMatchMediaMobile } from '../test/use-mobile'
import { ensureBuilt, isBuilt, search as searchImpl } from './conversation-body-index'
import type { BodySearchHit } from './conversation-body-index'
import { serializableCheck } from '../state/serializable'

// The body-search engine and codec/conceal hooks are mocked so the modal test
// exercises rendering/interaction, not decrypt/IDB or BM25 ranking (those have
// their own unit suites). `search` is a vi.fn whose return value each test
// crafts; `requestScrollToMessage` is spied for the jump-to-message assertion;
// conceal is a mutable flag.
const mocks = vi.hoisted(() => ({
  requestScrollToMessage: vi.fn(),
  concealValue: { current: false },
  // Stable object reference — the modal's search effect lists `codec` as a
  // dependency, so a fresh object each render would loop.
  codec: {},
}))

vi.mock('./conversation-body-index', () => ({
  ensureBuilt: vi.fn().mockResolvedValue(undefined),
  // Warm index by default so tests exercise hydrated results, not the indexing
  // state. The indexing test flips isBuilt to false and defers ensureBuilt.
  isBuilt: vi.fn(() => true),
  search: vi.fn((): BodySearchHit[] => []),
}))
vi.mock('../state/provider', () => ({
  useCodec: () => mocks.codec,
}))
vi.mock('../lib/conceal-titles', () => ({
  useConcealTitles: () => mocks.concealValue.current,
}))
vi.mock('./pending-scroll-signal', () => ({
  requestScrollToMessage: mocks.requestScrollToMessage,
}))

const search = searchImpl as unknown as Mock
const ensureBuiltMock = ensureBuilt as unknown as Mock
const isBuiltMock = isBuilt as unknown as Mock

function mkHit(over: Partial<BodySearchHit> & { conversationId: string }): BodySearchHit {
  return {
    title: 'Untitled',
    messageId: `${over.conversationId}-m1`,
    role: 'user',
    createdAt: '2026-05-13T00:00:00.000Z',
    compactedOut: false,
    score: 1,
    segments: [
      { text: 'the ', isMatch: false },
      { text: 'match', isMatch: true },
    ],
    ...over,
  }
}

// Date bucketing is local-time and "now"-relative. Tests compute their
// fixture `updatedAt` values relative to *real* `Date.now()` rather
// than installing fake timers — vitest fake timers freeze the router's
// microtask scheduling and the modal never mounts.
function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString()
}

beforeEach(() => {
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
  search.mockReset()
  search.mockReturnValue([])
  ensureBuiltMock.mockReset()
  ensureBuiltMock.mockResolvedValue(undefined)
  isBuiltMock.mockReset()
  isBuiltMock.mockReturnValue(true)
  mocks.requestScrollToMessage.mockReset()
  mocks.concealValue.current = false
})

afterEach(() => {
  cleanup()
  // The mobile test replaces window.matchMedia + innerWidth process-wide.
  setMatchMediaMobile(false)
})

function mkConv(overrides: Partial<Conversation> & { id: string }): Conversation {
  return {
    createdAt: '2026-05-13T00:00:00.000Z',
    updatedAt: '2026-05-13T00:00:00.000Z',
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
    ...overrides,
  }
}

function buildState(
  conversations: Conversation[],
  currentConversationId: string | null = null,
): ConversationState {
  return {
    conversations: conversationsAdapter.upsertMany(
      conversationsAdapter.getInitialState(),
      conversations,
    ),
    messages: messagesAdapter.getInitialState(),
    currentConversationId,
    hydrationStatus: 'ready',
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

// Render the modal inside a Provider + Router + SidebarProvider stack
// so `useRouter` and `useSidebar` both resolve. The modal is opened by
// default; tests that need to toggle it can reach the harness's setter
// via the returned controls.
async function renderModal(seed: ConversationState) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })

  function Harness() {
    const [open, setOpen] = useState(true)
    return (
      <TooltipProvider>
        <SidebarProvider>
          <ChatSearchModal open={open} onOpenChange={setOpen} />
        </SidebarProvider>
      </TooltipProvider>
    )
  }

  const rootRoute = createRootRoute({ component: Harness })
  const chatNewRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat/new',
    component: () => null,
  })
  const chatIdRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat/$id',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([chatNewRoute, chatIdRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>,
    )
  })
  await waitFor(() => expect(screen.getByTestId('chat-search-input')).toBeTruthy())
  return { ...utils, store, router }
}

describe('<ChatSearchModal>', () => {
  it('renders the New Chat row and all conversations grouped by recency', async () => {
    await renderModal(
      buildState([
        mkConv({
          id: 'a',
          title: 'Weather chat',
          updatedAt: daysAgoIso(0),
        }),
        mkConv({
          id: 'b',
          title: 'Recipe ideas',
          updatedAt: daysAgoIso(1),
        }),
        mkConv({
          id: 'c',
          title: 'Vacation planning',
          updatedAt: daysAgoIso(30),
        }),
      ]),
    )

    expect(screen.getByTestId('chat-search-new')).toBeTruthy()
    expect(screen.getByTestId('chat-search-result-a')).toBeTruthy()
    expect(screen.getByTestId('chat-search-result-b')).toBeTruthy()
    expect(screen.getByTestId('chat-search-result-c')).toBeTruthy()
    expect(screen.getByTestId('chat-search-bucket-today')).toBeTruthy()
    expect(screen.getByTestId('chat-search-bucket-yesterday')).toBeTruthy()
    expect(screen.getByTestId('chat-search-bucket-older')).toBeTruthy()
  })

  it('renders a body-search hit with a highlighted snippet', async () => {
    search.mockReturnValue([
      mkHit({
        conversationId: 'a',
        title: 'Weather chat',
        segments: [
          { text: 'discussing ', isMatch: false },
          { text: 'quaternion', isMatch: true },
          { text: ' rotations', isMatch: false },
        ],
      }),
    ])
    await renderModal(buildState([mkConv({ id: 'a', title: 'Weather chat' })]))
    fireEvent.change(screen.getByTestId('chat-search-input'), {
      target: { value: 'quaternion' },
    })
    const row = await screen.findByTestId('chat-search-result-a')
    expect(row.textContent).toContain('quaternion')
    // The matched span is tinted (colour-only highlight, no <mark> box). The
    // snippet renders the matched token in its own span.
    const highlighted = Array.from(row.querySelectorAll('span')).some(
      (s) => s.textContent === 'quaternion',
    )
    expect(highlighted).toBe(true)
    // New Chat row is always present regardless of query.
    expect(screen.getByTestId('chat-search-new')).toBeTruthy()
  })

  it('shows an empty-state message when the search returns no hits', async () => {
    search.mockReturnValue([])
    await renderModal(buildState([mkConv({ id: 'a', title: 'Weather' })]))
    fireEvent.change(screen.getByTestId('chat-search-input'), {
      target: { value: 'nope' },
    })
    expect(await screen.findByTestId('chat-search-empty')).toBeTruthy()
    expect(screen.queryByTestId('chat-search-result-a')).toBeNull()
  })

  it('marks a hit inside a compacted segment', async () => {
    search.mockReturnValue([mkHit({ conversationId: 'a', compactedOut: true })])
    await renderModal(buildState([mkConv({ id: 'a', title: 'Old chat' })]))
    fireEvent.change(screen.getByTestId('chat-search-input'), {
      target: { value: 'archaeopteryx' },
    })
    expect(await screen.findByTestId('chat-search-compacted-a')).toBeTruthy()
  })

  it('blurs inactive search-result rows when conceal is on, but not the active one', async () => {
    // Concealment applies to search results too, matching the browse list: the
    // active conversation (and the default-selected first row) stay legible.
    mocks.concealValue.current = true
    search.mockReturnValue([
      mkHit({ conversationId: 'active' }),
      mkHit({ conversationId: 'other' }),
    ])
    await renderModal(
      buildState(
        [mkConv({ id: 'active', title: 'Active' }), mkConv({ id: 'other', title: 'Other' })],
        'active',
      ),
    )
    fireEvent.change(screen.getByTestId('chat-search-input'), {
      target: { value: 'match' },
    })
    const other = await screen.findByTestId('chat-search-result-other')
    const active = screen.getByTestId('chat-search-result-active')
    expect(other.querySelector('.blur-sm')).toBeTruthy()
    expect(active.querySelector('.blur-sm')).toBeNull()
  })

  it('blurs inactive titles in the default recency list when conceal is on', async () => {
    mocks.concealValue.current = true
    await renderModal(
      buildState(
        [
          mkConv({ id: 'active', title: 'Active', updatedAt: daysAgoIso(0) }),
          mkConv({ id: 'other', title: 'Other', updatedAt: daysAgoIso(0) }),
        ],
        'active',
      ),
    )
    // No query → the recency-bucketed list is showing (not search results).
    const other = screen.getByTestId('chat-search-result-other')
    const active = screen.getByTestId('chat-search-result-active')
    expect(other.querySelector('.blur-sm')).toBeTruthy()
    expect(active.querySelector('.blur-sm')).toBeNull()
  })

  // Concealment is no longer viewport-gated — the quick-toggle lives in the
  // chat-list "…" menu, which the mobile drawer reaches, so a phone that
  // turned it on must actually get the blur. The "hover to reveal" hint is
  // the one part that stays desktop-only: touch has no `:hover`.
  it('still blurs on a mobile viewport, and drops the hover hint there', async () => {
    setMatchMediaMobile(true)
    mocks.concealValue.current = true
    await renderModal(
      buildState(
        [
          mkConv({ id: 'active', title: 'Active', updatedAt: daysAgoIso(0) }),
          mkConv({ id: 'other', title: 'Other', updatedAt: daysAgoIso(0) }),
        ],
        'active',
      ),
    )
    expect(screen.getByTestId('chat-search-result-other').querySelector('.blur-sm')).toBeTruthy()
    expect(screen.queryByText('hover to reveal')).toBeNull()
  })

  it('shows the hover-reveal hint on a desktop viewport', async () => {
    mocks.concealValue.current = true
    await renderModal(
      buildState([mkConv({ id: 'other', title: 'Other', updatedAt: daysAgoIso(0) })], 'active'),
    )
    expect(screen.getByText('hover to reveal')).toBeTruthy()
  })

  it('selecting a hit latches the jump target and navigates to the conversation', async () => {
    search.mockReturnValue([mkHit({ conversationId: 'abc', messageId: 'msg-42' })])
    const { router } = await renderModal(buildState([mkConv({ id: 'abc', title: 'Hello' })]))
    fireEvent.change(screen.getByTestId('chat-search-input'), {
      target: { value: 'match' },
    })
    fireEvent.click(await screen.findByTestId('chat-search-result-abc'))
    expect(mocks.requestScrollToMessage).toHaveBeenCalledWith('abc', 'msg-42')
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/abc'))
    await waitFor(() => expect(screen.queryByTestId('chat-search-input')).toBeNull())
  })

  it('clicking the New Chat row navigates to /chat/new and closes the modal', async () => {
    const { router } = await renderModal(buildState([]))
    fireEvent.click(screen.getByTestId('chat-search-new'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/new'))
    await waitFor(() => expect(screen.queryByTestId('chat-search-input')).toBeNull())
  })

  it('navigates rows with arrow keys and opens the selected one on Enter', async () => {
    const { router } = await renderModal(
      buildState([
        mkConv({ id: 'a', title: 'Weather chat', updatedAt: daysAgoIso(0) }),
        mkConv({ id: 'b', title: 'Recipe ideas', updatedAt: daysAgoIso(1) }),
      ]),
    )
    const input = screen.getByTestId('chat-search-input')
    // Browse rows are [New chat, a, b]; default selection lands on the first
    // conversation (a). ArrowDown moves to b, Enter opens it.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/b'))
  })

  it('shows a loading skeleton (no partial results) while indexing, then hydrates', async () => {
    isBuiltMock.mockReturnValue(false)
    let resolveBuild: () => void = () => {}
    ensureBuiltMock.mockImplementation(
      () =>
        new Promise<void>((r) => {
          resolveBuild = r
        }),
    )
    search.mockReturnValue([
      mkHit({
        conversationId: 'cap',
        title: 'First Capital',
        segments: [
          { text: 'the ', isMatch: false },
          { text: 'capital', isMatch: true },
        ],
      }),
    ])
    await renderModal(buildState([mkConv({ id: 'cap', title: 'First Capital' })]))
    fireEvent.change(screen.getByTestId('chat-search-input'), {
      target: { value: 'capital' },
    })
    // While the message index builds: only the skeleton shows — no partial
    // (title-only) results that would re-sort when body results arrive.
    expect(await screen.findByTestId('chat-search-indexing-skeleton')).toBeTruthy()
    expect(screen.queryByTestId('chat-search-result-cap')).toBeNull()
    // Finish indexing → skeleton is replaced by the full ranked results.
    await act(async () => {
      resolveBuild()
    })
    await waitFor(() => expect(screen.queryByTestId('chat-search-indexing-skeleton')).toBeNull())
    expect(screen.getByTestId('chat-search-result-cap')).toBeTruthy()
  })
})
