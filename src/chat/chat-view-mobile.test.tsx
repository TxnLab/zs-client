/* @vitest-environment jsdom */
import 'fake-indexeddb/auto'
import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Provider } from 'react-redux'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  type ConversationState,
} from '../state/conversation/slice'
import { CodecContext } from '../state/provider'
import type { EncryptionCodec } from '../persistence/index'
import { setMatchMediaMobile } from '../test/use-mobile'
import { serializableCheck } from '../state/serializable'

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

import { ChatViewLayout, Chat } from './chat-view'

const mockCodec: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

function emptyState(): ConversationState {
  return {
    conversations: conversationsAdapter.getInitialState(),
    messages: messagesAdapter.getInitialState(),
    currentConversationId: null,
    hydrationStatus: 'ready',
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

beforeEach(() => {
  // Drive the mobile branch *before* render — useIsMobile reads the
  // window dimensions inside its mount-only effect.
  setMatchMediaMobile(true)
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {}
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
})

afterEach(() => {
  cleanup()
  setMatchMediaMobile(false)
  vi.restoreAllMocks()
})

async function mountChatNew() {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: emptyState() },
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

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
  const chatNewRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: 'new',
    component: () => <Chat emptyState />,
  })

  const router = createRouter({
    routeTree: rootRoute.addChildren([chatRoute.addChildren([chatNewRoute])]),
    history: createMemoryHistory({ initialEntries: ['/chat/new'] }),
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
  return { utils, router, store }
}

describe('chat-view mobile reflow', () => {
  it('renders the floating panel-toggle on the chat surface', async () => {
    await mountChatNew()
    const trigger = screen.getByTestId('mobile-sidebar-trigger')
    expect(trigger).toBeTruthy()
    // The trigger sits inside the frosted corner pill; the absolute
    // positioning + `lg:hidden` gate (this sidebar toggle is mobile-only)
    // live on that wrapper.
    const pill = trigger.parentElement!
    expect(pill.className).toContain('lg:hidden')
    expect(pill.className).toContain('absolute')
  })

  it('opens the sidebar sheet when the floating trigger is clicked', async () => {
    await mountChatNew()
    // Sheet is closed by default; the dialog role does not appear yet.
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-sidebar-trigger'))
    })
    // shadcn's mobile branch wraps the sidebar contents in a Radix
    // Dialog — the Sheet exposes role="dialog".
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeTruthy()
    // The sidebar's CHATS group is inside the open sheet. (No conversations are
    // seeded here, so the list is the empty state rather than the role="list".)
    expect(screen.getByText('CHATS')).toBeTruthy()
  })

  it('centers the empty-state composer at all breakpoints (including mobile)', async () => {
    const { utils } = await mountChatNew()
    const surfaces = utils.getAllByTestId('chat-surface')
    expect(surfaces.length).toBeGreaterThan(0)
    for (const surface of surfaces) {
      expect(surface.dataset.emptyState).toBe('true')
      expect(surface.className).toContain('justify-center')
      // No longer bottom-anchored on mobile — the quick-action pills below
      // the composer made that layout read awkwardly, so it's centered at
      // every width now.
      expect(surface.className).not.toContain('justify-end')
    }
  })

  it('reduces outer gutters at mobile widths (px-2 base, md:px-4)', async () => {
    const { utils } = await mountChatNew()
    const surface = utils.getAllByTestId('chat-surface')[0]
    expect(surface.className).toContain('px-2')
    expect(surface.className).toContain('md:px-4')
  })

  it('applies safe-area-inset-bottom padding on the composer wrapper', async () => {
    const { utils } = await mountChatNew()
    const card = utils.getAllByTestId('composer-card')[0]
    // card → relative notice-context wrapper → outer composer wrapper (safe-area)
    const wrapper = card.parentElement?.parentElement as HTMLElement
    expect(wrapper).toBeTruthy()
    expect(wrapper.className).toContain('pb-[max(1rem,env(safe-area-inset-bottom))]')
  })

  it('dismisses the sidebar sheet when New Chat is clicked', async () => {
    await mountChatNew()
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-sidebar-trigger'))
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    // The sheet renders its own New Chat button (the sidebar's pinned
    // top-nav). Click it; the sheet should close.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /New Chat/ }))
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('flex-grows the model-picker pill and truncates the model label', async () => {
    const { utils } = await mountChatNew()
    const triggers = utils.getAllByTestId('model-picker-toggle')
    expect(triggers.length).toBeGreaterThan(0)
    for (const trigger of triggers) {
      expect(trigger.className).toContain('flex-1')
      expect(trigger.className).toContain('min-w-0')
      expect(trigger.className).toContain('max-w-fit')
      expect(trigger.className).toContain('md:flex-initial')
    }
    const labels = utils.getAllByTestId('model-picker-current')
    for (const label of labels) {
      expect(label.className).toContain('truncate')
    }
  })
})
