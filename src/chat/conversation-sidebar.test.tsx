import { useEffect } from 'react'
import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Provider } from 'react-redux'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { ConversationSidebar } from './conversation-sidebar'
import conversationReducer, {
  conversationsAdapter,
  messagesAdapter,
  type Conversation,
  type ConversationState,
} from '../state/conversation/slice'
import { CodecContext } from '../state/provider'
import { SidebarProvider, useSidebar } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { getConcealTitles, setConcealTitles } from '../lib/conceal-titles'
import { setMatchMediaMobile } from '../test/use-mobile'
import { setRail } from '../rail/rail'
import { setActiveCredentialId } from '../auth/active-credential'
import { abbreviateAddress } from '../lib/address'
import type { EncryptionCodec } from '../persistence/index'
import { serializableCheck } from '../state/serializable'

const TEST_ADDRESS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWX'

// Sidebar row click + New Chat navigate via the router rather than
// dispatching slice actions directly. Tests assert on the resulting
// `router.state.location.pathname` rather than spying on a slice
// dispatch.

const sessionClearMock = vi.fn(async () => {})
const clipboardWriteTextMock = vi.fn(async () => {})
const exportConversationAsMarkdownMock = vi.fn(async (..._args: unknown[]) => {})

// The export action's download side-effect (Blob + anchor click) isn't
// under test here — the serializer has its own unit suite. Stub the
// orchestrator so these tests assert the row → confirm → export wiring.
vi.mock('./export-conversation-markdown', () => ({
  exportConversationAsMarkdown: (...args: unknown[]) => exportConversationAsMarkdownMock(...args),
}))

// The local-dev close-out dialog runs a real algod pre-flight on open. Stub it so
// selecting the menu item doesn't reach the network — the pre-flight logic has
// its own suite (../algorand/dev-closeout-preflight.test.ts).
vi.mock('../algorand/dev-closeout-preflight', () => ({
  CLOSEOUT_MAX_ASSETS: 15,
  resolveCloseoutTarget: () => '',
  preflightCloseout: async () => ({
    kind: 'blocked',
    snapshot: {},
    reasons: [{ code: 'target-is-source' }],
  }),
}))

// The local-dev close-out entry needs a credentialId (it keys the local wipe),
// so it is mutable here: null models a pre-unlock session, where the item must
// not render.
let mockCredentialId: string | null = 'aabbccdd'

const TEST_SOLANA_ADDRESS = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    clear: sessionClearMock,
    address: TEST_ADDRESS,
    solanaAddress: TEST_SOLANA_ADDRESS,
    credentialId: mockCredentialId,
    sign: async () => new Uint8Array(64),
  }),
}))

// The balance / free-quota queries hit algod and resolve env-driven config
// that isn't relevant to most tests. Stub the hooks to controllable values
// (mutated per-test) so the sidebar renders without firing the network call.
let mockUsdcBaseUnits: bigint | null = null
// Provisioned by default: the free-quota readout requires the vUSDC opt-in, so
// a $0 account only counts as a free-trial account once it can actually open a
// (free) ticket. The never-provisioned case flips this false.
let mockUsdcOptedIn: boolean | null = true
let mockFreeQuota: { remaining: number; limit: number; resetAtMs: number } | null = null
const balanceReads: Array<[string | null, string | undefined]> = []
const freeQuotaReads: Array<string | null> = []
vi.mock('../funding/use-account-balance', () => ({
  useAccountBalance: (address: string | null, rail?: string) => {
    balanceReads.push([address, rail])
    return { usdcBaseUnits: mockUsdcBaseUnits, usdcOptedIn: mockUsdcOptedIn }
  },
}))
vi.mock('../funding/use-free-quota', () => ({
  useFreeQuota: (address: string | null) => {
    freeQuotaReads.push(address)
    return mockFreeQuota
  },
}))

// The free-quota line now gates on the CURRENT selection, so the sidebar reads
// the model selection + auto-mode posture. `useSelectedModel` pulls in the
// TanStack-backed operator catalog and this tree mounts no QueryClientProvider,
// so stub both. null modelInfo models an unresolved/stale selection.
let mockModelInfo: { inputUsdPer1m?: number; outputUsdPer1m?: number } | null = null
let mockAutoMode = false
vi.mock('../operators/catalog', async () => ({
  ...(await vi.importActual<typeof import('../operators/catalog')>('../operators/catalog')),
  useSelectedModel: () => ({
    operator: null,
    modelInfo: mockModelInfo,
    builtinTools: [],
    selectedOperatorId: null,
    selectedModelId: null,
    isStale: false,
    hasResolvedOnce: true,
  }),
  useAutoMode: () => mockAutoMode,
}))
// Real affordability reads the balance + protocol fee. The mock derives
// spendable from the mocked balance exactly as production does — subtract the
// emergency reserve, floor at 0 — because the reserve carve-out is load-bearing
// here: an account holding LESS than the reserve has zero spendable and is
// free-model-only despite a non-zero balance. Hardcoding freeOnly would make
// that band untestable.
// Mirrors FIXED_MIN_USDC_RESERVE_MICROUSDC (cold-start, no ALGO price). Kept a
// literal rather than imported: this is read inside a hoisted `vi.mock` factory,
// where referencing an imported binding is an initialization hazard.
const FIXED_RESERVE = 100_000n
vi.mock('./model-affordability', async () => ({
  ...(await vi.importActual<typeof import('./model-affordability')>('./model-affordability')),
  useAffordability: () => {
    const spendable =
      mockUsdcBaseUnits === null
        ? null
        : mockUsdcBaseUnits > FIXED_RESERVE
          ? mockUsdcBaseUnits - FIXED_RESERVE
          : 0n
    return {
      spendableMicroUsdc: spendable,
      feeBps: 0,
      isAffordable: () => true,
      freeOnly: spendable !== null && spendable <= 0n,
      funded: spendable !== null && spendable > 0n,
      isFree: (info: { inputUsdPer1m?: number; outputUsdPer1m?: number } | null | undefined) =>
        info != null && info.inputUsdPer1m === 0 && info.outputUsdPer1m === 0,
    }
  },
}))

const FREE_MODEL = { inputUsdPer1m: 0, outputUsdPer1m: 0 }
const PAID_MODEL = { inputUsdPer1m: 3, outputUsdPer1m: 15 }

// jsdom polyfills required by Radix DropdownMenu's pointer-event flow
// and shadcn Sidebar's useIsMobile hook (matchMedia).
beforeEach(() => {
  mockUsdcBaseUnits = null
  mockUsdcOptedIn = true
  mockFreeQuota = null
  mockModelInfo = null
  mockAutoMode = false
  mockCredentialId = 'aabbccdd'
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
  Object.assign(navigator, {
    clipboard: { writeText: clipboardWriteTextMock },
  })
})

const mockCodec: EncryptionCodec = {
  encrypt: async () => new Uint8Array(),
  decrypt: async () => '',
}

function mkConv(overrides: Partial<Conversation> & { id: string }): Conversation {
  return {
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
    ...overrides,
  }
}

function buildState(
  conversations: Conversation[],
  currentId: string | null = null,
  hydrationStatus: ConversationState['hydrationStatus'] = 'ready',
): ConversationState {
  return {
    conversations: conversationsAdapter.upsertMany(
      conversationsAdapter.getInitialState(),
      conversations,
    ),
    messages: messagesAdapter.getInitialState(),
    currentConversationId: currentId,
    hydrationStatus,
    error: null,
    lastActualTokens: null,
    openSettlementWindows: {},
  }
}

const onOpenSettingsMock = vi.fn()
const onOpenFundingMock = vi.fn()
const onOpenSearchMock = vi.fn()
const onOpenShortcutsMock = vi.fn()

// Below `lg` the sidebar renders as a Sheet that starts closed, so none of
// its tree is in the DOM until something opens it. Test-only opener for the
// mobile branch (there is no SidebarTrigger inside this render).
function OpenMobileDrawer() {
  const { setOpenMobile } = useSidebar()
  useEffect(() => {
    setOpenMobile(true)
  }, [setOpenMobile])
  return null
}

async function renderSidebar(seed: ConversationState, { mobile = false } = {}) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
    preloadedState: { conversation: seed },
  })
  // The sidebar's New Chat seat and conversation rows navigate via
  // the router. The route tree
  // covers both terminal seats so `router.navigate({ to: '/chat/$id'
  // })` actually resolves, and the test asserts on the resulting
  // `router.state.location.pathname` rather than spying on a slice
  // dispatch.
  const rootRoute = createRootRoute({
    component: () => (
      <TooltipProvider>
        <SidebarProvider>
          {mobile && <OpenMobileDrawer />}
          <ConversationSidebar
            onOpenSettings={onOpenSettingsMock}
            onOpenFunding={onOpenFundingMock}
            onOpenSearch={onOpenSearchMock}
            onOpenShortcuts={onOpenShortcutsMock}
          />
        </SidebarProvider>
      </TooltipProvider>
    ),
  })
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
        <CodecContext.Provider value={mockCodec}>
          <RouterProvider router={router} />
        </CodecContext.Provider>
      </Provider>,
    )
  })
  await waitFor(() => expect(screen.getByRole('button', { name: /New Chat/ })).toBeTruthy())
  return { ...utils, store, router }
}

// Radix DropdownMenu opens on pointer down, not click — fireEvent.click
// alone does not trigger the open transition in jsdom.
function openProfileMenu() {
  const trigger = screen.getByRole('button', { name: /Open profile menu/ })
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
  fireEvent.click(trigger)
}

// Each conversation row's actions (pin/rename/export/delete) live behind a
// per-row kebab DropdownMenu. Open it the same way as the profile menu.
function openRowMenu(id: string) {
  const trigger = screen.getByTestId(`conversation-actions-${id}`)
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
  fireEvent.click(trigger)
}

describe('<ConversationSidebar>', () => {
  afterEach(() => {
    cleanup()
    sessionClearMock.mockClear()
    clipboardWriteTextMock.mockClear()
    exportConversationAsMarkdownMock.mockClear()
    onOpenSettingsMock.mockClear()
    onOpenFundingMock.mockClear()
    onOpenSearchMock.mockClear()
    onOpenShortcutsMock.mockClear()
  })

  it('renders all conversations sorted by updatedAt descending, using decrypted titles or fallback', async () => {
    const state = buildState(
      [
        mkConv({
          id: 'a',
          title: 'Oldest chat',
          updatedAt: '2026-04-20T00:00:00.000Z',
        }),
        mkConv({
          id: 'b',
          title: 'Newest chat',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
        mkConv({
          id: 'c',
          title: null,
          updatedAt: '2026-04-21T00:00:00.000Z',
        }),
      ],
      'b',
    )
    await renderSidebar(state)
    const list = screen.getByRole('list', { name: 'Chat list' })
    const items = within(list)
      .getAllByRole('button')
      .filter((b) => {
        const label = b.getAttribute('aria-label') ?? ''
        // Exclude the per-row action controls (kebab trigger + inline
        // quick-delete); keep only the row navigation buttons (whose label is
        // the conversation title).
        return !label.startsWith('Chat actions') && !label.startsWith('Delete chat:')
      })
    expect(items.map((b) => b.textContent)).toEqual(['Newest chat', 'New chat', 'Oldest chat'])
  })

  it('reads the paying account’s balance on each rail, and the free allowance only on Algorand', async () => {
    balanceReads.length = 0
    freeQuotaReads.length = 0
    await renderSidebar(buildState([]))
    expect(balanceReads.at(-1)).toEqual([TEST_ADDRESS, 'algorand'])
    expect(freeQuotaReads.at(-1)).toBe(TEST_ADDRESS)
    cleanup()

    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    try {
      setRail('solana', mockCredentialId)
      await renderSidebar(buildState([]))
      expect(balanceReads.at(-1)).toEqual([TEST_SOLANA_ADDRESS, 'solana'])
      expect(freeQuotaReads.at(-1)).toBeNull()
    } finally {
      localStorage.clear()
      vi.unstubAllEnvs()
    }
  })

  // Faucet USDC prints exactly like real USDC, one Settings switch away from it.
  it('marks a Solana devnet balance as test money, and an Algorand one not at all', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    setActiveCredentialId(mockCredentialId)
    try {
      await renderSidebar(buildState([]))
      expect(screen.queryByTestId('sidebar-test-money')).toBeNull()
      cleanup()

      await act(async () => setRail('solana', mockCredentialId))
      await renderSidebar(buildState([]))
      expect(screen.getByTestId('sidebar-test-money').textContent).toBe('test money')
      cleanup()

      vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
      await renderSidebar(buildState([]))
      expect(screen.queryByTestId('sidebar-test-money')).toBeNull()
    } finally {
      localStorage.clear()
      setActiveCredentialId(null)
      vi.unstubAllEnvs()
    }
  })

  // Algorand is every passkey's until it opts into Solana, mainnet included.
  it('shows the Algorand account until the passkey opts into Solana', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    setActiveCredentialId(mockCredentialId)
    try {
      balanceReads.length = 0
      freeQuotaReads.length = 0
      await renderSidebar(buildState([]))
      expect(balanceReads.at(-1)).toEqual([TEST_ADDRESS, 'algorand'])
      expect(freeQuotaReads.at(-1)).toBe(TEST_ADDRESS)
      expect(screen.getAllByText(abbreviateAddress(TEST_ADDRESS)).length).toBeGreaterThan(0)
      expect(screen.queryByText(abbreviateAddress(TEST_SOLANA_ADDRESS))).toBeNull()
      cleanup()

      await act(async () => setRail('solana', mockCredentialId))
      await renderSidebar(buildState([]))
      expect(screen.getAllByText(abbreviateAddress(TEST_SOLANA_ADDRESS)).length).toBeGreaterThan(0)
      cleanup()

      localStorage.clear()
      await act(async () => setRail('algorand', mockCredentialId))
      freeQuotaReads.length = 0
      await renderSidebar(buildState([]))
      expect(screen.getAllByText(abbreviateAddress(TEST_ADDRESS)).length).toBeGreaterThan(0)
      expect(freeQuotaReads.at(-1)).toBe(TEST_ADDRESS)
    } finally {
      setActiveCredentialId(null)
      localStorage.clear()
      vi.unstubAllEnvs()
    }
  })

  it('shows the empty state under CHATS when there are no conversations', async () => {
    await renderSidebar(buildState([]))
    expect(screen.getByText('Your chats will appear here.')).toBeTruthy()
    expect(screen.getByText('Stored privately on this device.')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Chat list' })).toBeNull()
  })

  it('shows the loading skeleton (not the empty state) while history is hydrating', async () => {
    await renderSidebar(buildState([], null, 'loading'))
    expect(screen.getByTestId('conversation-list-skeleton')).toBeTruthy()
    expect(screen.queryByText('Your chats will appear here.')).toBeNull()
  })

  it('shows the loading skeleton while hydration is still idle', async () => {
    await renderSidebar(buildState([], null, 'idle'))
    expect(screen.getByTestId('conversation-list-skeleton')).toBeTruthy()
    expect(screen.queryByText('Your chats will appear here.')).toBeNull()
  })

  it('shows the empty state once hydration resolves with no conversations', async () => {
    await renderSidebar(buildState([], null, 'ready'))
    expect(screen.getByText('Your chats will appear here.')).toBeTruthy()
    expect(screen.queryByTestId('conversation-list-skeleton')).toBeNull()
  })

  it('hides the empty state once a conversation exists', async () => {
    await renderSidebar(buildState([mkConv({ id: 'a', title: 'A' })], 'a'))
    expect(screen.queryByText('Your chats will appear here.')).toBeNull()
    expect(screen.getByRole('list', { name: 'Chat list' })).toBeTruthy()
  })

  it('highlights the current conversation via aria-current', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'A' }),
        mkConv({
          id: 'b',
          title: 'B',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    await renderSidebar(state)
    const current = screen.getByText('A').closest('button')!
    const other = screen.getByText('B').closest('button')!
    expect(current.getAttribute('aria-current')).toBe('true')
    expect(other.getAttribute('aria-current')).toBeNull()
  })

  it('New Chat button navigates to /chat/new (no slice dispatch on click)', async () => {
    const { store, router } = await renderSidebar(buildState([]))
    expect(store.getState().conversation.currentConversationId).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /New Chat/ }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/new'))
    // No conversation was materialized — id-assignment timing is
    // on-first-send, not on New Chat click.
    expect(store.getState().conversation.currentConversationId).toBeNull()
    expect(store.getState().conversation.conversations.ids).toHaveLength(0)
  })

  it('Log out menu item calls session.clear()', async () => {
    await renderSidebar(buildState([]))
    // Open the profile dropdown so Log out is reachable.
    openProfileMenu()
    const logout = await screen.findByRole('menuitem', { name: /Log out/ })
    fireEvent.click(logout)
    await Promise.resolve()
    expect(sessionClearMock).toHaveBeenCalledTimes(1)
  })

  it('Account settings menu item invokes onOpenSettings with the account category', async () => {
    await renderSidebar(buildState([]))
    openProfileMenu()
    const accountSettings = await screen.findByTestId('profile-menu-account-settings')
    // The item is not a Link — it triggers the in-app settings menu.
    expect(accountSettings.tagName).not.toBe('A')
    expect(accountSettings.getAttribute('href')).toBeNull()
    fireEvent.click(accountSettings)
    expect(onOpenSettingsMock).toHaveBeenCalledTimes(1)
    expect(onOpenSettingsMock).toHaveBeenCalledWith('account')
  })

  it('Keyboard shortcuts menu item invokes onOpenShortcuts', async () => {
    await renderSidebar(buildState([]))
    openProfileMenu()
    const shortcuts = await screen.findByTestId('profile-menu-shortcuts')
    fireEvent.click(shortcuts)
    expect(onOpenShortcutsMock).toHaveBeenCalledTimes(1)
  })

  it('Sidebar Settings button invokes onOpenSettings with no initial category', async () => {
    await renderSidebar(buildState([]))
    const settingsBtn = await screen.findByTestId('sidebar-settings-button')
    fireEvent.click(settingsBtn)
    expect(onOpenSettingsMock).toHaveBeenCalledTimes(1)
    expect(onOpenSettingsMock).toHaveBeenCalledWith()
  })

  it('profile row shows the middle-truncated address as its label', async () => {
    await renderSidebar(buildState([]))
    const trigger = screen.getByRole('button', { name: /Open profile menu/ })
    expect(trigger.textContent).toContain('ABCD…UVWX')
    expect(trigger.textContent).not.toContain(TEST_ADDRESS)
  })

  it('profile-menu header copy button copies the FULL address and keeps the menu open', async () => {
    await renderSidebar(buildState([]))
    openProfileMenu()
    const copyBtn = await screen.findByTestId('sidebar-copy-address')
    fireEvent.click(copyBtn)
    // The display is truncated; the clipboard must never be.
    expect(clipboardWriteTextMock).toHaveBeenCalledTimes(1)
    expect(clipboardWriteTextMock).toHaveBeenCalledWith(TEST_ADDRESS)
    // A plain button in the label, not a menu item — copying must not close
    // the menu, so the Copied flash stays visible where the user clicked.
    expect(screen.getByText('Balance & funds')).toBeTruthy()
  })

  it('the per-row menu Delete opens AlertDialog and confirming dispatches conversationDeleted', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Keep me' }),
        mkConv({
          id: 'b',
          title: 'Delete me',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    openRowMenu('b')
    fireEvent.click(await screen.findByTestId('conversation-delete-b'))

    // The menu selection should not navigate the router — the alertdialog
    // takes over.
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/Delete "Delete me"\?/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(store.getState().conversation.conversations.ids).not.toContain('b')
    })
    expect(store.getState().conversation.conversations.ids).toContain('a')
  })

  it('the inline quick-delete opens the confirm dialog on a plain click', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Delete me' })], 'a')
    const { store } = await renderSidebar(state)

    fireEvent.click(await screen.findByTestId('conversation-delete-inline-a'))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/Delete "Delete me"\?/)).toBeTruthy()
    // Plain click only opens the dialog — nothing removed until confirm.
    expect(store.getState().conversation.conversations.ids).toContain('a')
  })

  // Cmd-click (macOS) / Ctrl-click (other) bypasses the confirm dialog. Both
  // modifiers are fired so the assertion holds regardless of the UA-derived
  // IS_MAC branch active under jsdom.
  it('Cmd/Ctrl-click on the inline quick-delete deletes immediately with no dialog', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Keep me' }),
        mkConv({
          id: 'b',
          title: 'Delete me',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    fireEvent.click(await screen.findByTestId('conversation-delete-inline-b'), {
      metaKey: true,
      ctrlKey: true,
    })

    await waitFor(() => {
      expect(store.getState().conversation.conversations.ids).not.toContain('b')
    })
    expect(store.getState().conversation.conversations.ids).toContain('a')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('Cmd/Ctrl-click on the per-row menu Delete bypasses the confirm dialog', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Keep me' }),
        mkConv({
          id: 'b',
          title: 'Delete me',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    openRowMenu('b')
    fireEvent.click(await screen.findByTestId('conversation-delete-b'), {
      metaKey: true,
      ctrlKey: true,
    })

    await waitFor(() => {
      expect(store.getState().conversation.conversations.ids).not.toContain('b')
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('cancelling the AlertDialog leaves the conversation intact', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Keep me' })], 'a')
    const { store } = await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-delete-a'))

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(store.getState().conversation.conversations.ids).toContain('a')
  })

  it('deleting the currently-active conversation drops currentConversationId to null', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({
          id: 'b',
          title: 'Other',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-delete-a'))

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(store.getState().conversation.currentConversationId).toBeNull()
    })
  })

  it('Select to Delete enters select mode and suppresses the per-row action menu', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({
          id: 'b',
          title: 'Other',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    await renderSidebar(state)

    const menuTrigger = screen.getByRole('button', {
      name: 'Chat list actions',
    })
    fireEvent.pointerDown(menuTrigger, { button: 0, pointerType: 'mouse' })
    fireEvent.click(menuTrigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Select to Delete/ }))

    // The per-row kebab action menus are gone in select mode.
    expect(screen.queryByTestId('conversation-actions-a')).toBeNull()
    expect(screen.queryByTestId('conversation-actions-b')).toBeNull()
    // Cancel button is visible to exit select mode.
    expect(screen.getByRole('button', { name: 'Cancel selection' })).toBeTruthy()
  })

  it('Select all to Delete pre-checks every row, and bulk-delete trash confirms removal', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'One' }),
        mkConv({
          id: 'b',
          title: 'Two',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    const menuTrigger = screen.getByRole('button', {
      name: 'Chat list actions',
    })
    fireEvent.pointerDown(menuTrigger, { button: 0, pointerType: 'mouse' })
    fireEvent.click(menuTrigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Select all to Delete/ }))

    // The header trash button reports the current selected count via
    // aria-label, which is the most stable assertion in jsdom.
    const bulkTrash = await screen.findByRole('button', {
      name: 'Delete 2 selected chats',
    })
    fireEvent.click(bulkTrash)

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/Delete 2 chats\?/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(store.getState().conversation.conversations.ids).toHaveLength(0)
    })
  })

  it('Cancel selection exits select mode without deleting anything', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Keep me' })], 'a')
    const { store } = await renderSidebar(state)

    const menuTrigger = screen.getByRole('button', {
      name: 'Chat list actions',
    })
    fireEvent.pointerDown(menuTrigger, { button: 0, pointerType: 'mouse' })
    fireEvent.click(menuTrigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Select all to Delete/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Cancel selection' }))

    // Back to normal mode — the per-row action menu is reachable again.
    expect(screen.getByTestId('conversation-actions-a')).toBeTruthy()
    expect(store.getState().conversation.conversations.ids).toContain('a')
  })

  it('Search button invokes onOpenSearch', async () => {
    await renderSidebar(buildState([]))
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(onOpenSearchMock).toHaveBeenCalledTimes(1)
  })

  it('clicking a conversation row navigates to /chat/$id', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'A' }),
        mkConv({
          id: 'b',
          title: 'B',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'b',
    )
    const { router } = await renderSidebar(state)

    fireEvent.click(screen.getByText('A'))

    await waitFor(() => expect(router.state.location.pathname).toBe('/chat/a'))
  })

  it('the rename action is reachable from any row, including non-active rows', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({
          id: 'b',
          title: 'Other',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    await renderSidebar(state)
    // Non-active row 'b' exposes a Rename action via its kebab menu.
    openRowMenu('b')
    expect(await screen.findByTestId('conversation-rename-b')).toBeTruthy()
  })

  it('renaming a non-active conversation from its menu dispatches conversationRenamed without changing the active row', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({
          id: 'b',
          title: 'Other',
          updatedAt: '2026-04-22T00:00:00.000Z',
        }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    openRowMenu('b')
    fireEvent.click(await screen.findByTestId('conversation-rename-b'))
    const input = await screen.findByTestId('conversation-rename-input-b')
    fireEvent.change(input, { target: { value: 'Renamed offscreen' } })
    fireEvent.click(screen.getByTestId('conversation-rename-confirm-b'))

    expect(store.getState().conversation.conversations.entities['b']?.title).toBe(
      'Renamed offscreen',
    )
    // The active conversation pointer is untouched.
    expect(store.getState().conversation.currentConversationId).toBe('a')
    expect(store.getState().conversation.conversations.entities['a']?.title).toBe('Active')
  })

  it('clicking the menu Rename enters edit mode with the current title pre-filled and selected', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Old title' })], 'a')
    await renderSidebar(state)
    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-rename-a'))
    const input = await screen.findByTestId('conversation-rename-input-a')
    expect((input as HTMLInputElement).value).toBe('Old title')
  })

  it('confirming the rename dispatches conversationRenamed with the trimmed title', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Old title' })], 'a')
    const { store } = await renderSidebar(state)
    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-rename-a'))
    const input = await screen.findByTestId('conversation-rename-input-a')
    fireEvent.change(input, { target: { value: '  New title  ' } })
    fireEvent.click(screen.getByTestId('conversation-rename-confirm-a'))
    expect(store.getState().conversation.conversations.entities['a']?.title).toBe('New title')
    // Edit mode dismissed after confirm.
    await waitFor(() => expect(screen.queryByTestId('conversation-rename-input-a')).toBeNull())
  })

  it('pressing Enter in the rename input also commits', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Old title' })], 'a')
    const { store } = await renderSidebar(state)
    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-rename-a'))
    const input = await screen.findByTestId('conversation-rename-input-a')
    fireEvent.change(input, { target: { value: 'Via Enter' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(store.getState().conversation.conversations.entities['a']?.title).toBe('Via Enter')
  })

  it('cancelling leaves the title unchanged and dismisses edit mode', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Original' })], 'a')
    const { store } = await renderSidebar(state)
    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-rename-a'))
    const input = await screen.findByTestId('conversation-rename-input-a')
    fireEvent.change(input, { target: { value: 'discarded' } })
    fireEvent.click(screen.getByTestId('conversation-rename-cancel-a'))
    expect(store.getState().conversation.conversations.entities['a']?.title).toBe('Original')
    await waitFor(() => expect(screen.queryByTestId('conversation-rename-input-a')).toBeNull())
  })

  it('pressing Escape cancels the rename', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Original' })], 'a')
    const { store } = await renderSidebar(state)
    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-rename-a'))
    const input = await screen.findByTestId('conversation-rename-input-a')
    fireEvent.change(input, { target: { value: 'discarded' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(store.getState().conversation.conversations.entities['a']?.title).toBe('Original')
  })

  it('committing an empty title clears it to null so the auto-derive path re-engages on the next send', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Set title' })], 'a')
    const { store } = await renderSidebar(state)
    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-rename-a'))
    const input = await screen.findByTestId('conversation-rename-input-a')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(screen.getByTestId('conversation-rename-confirm-a'))
    expect(store.getState().conversation.conversations.entities['a']?.title).toBeNull()
  })

  it('the export action is reachable from any row, including non-active rows', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state)
    openRowMenu('b')
    expect(await screen.findByTestId('conversation-export-b')).toBeTruthy()
  })

  it('the menu Export opens the plaintext-warning confirm before any file is produced', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Export me' })], 'a')
    await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-export-a'))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText(/unencrypted plaintext/i)).toBeTruthy()
    expect(exportConversationAsMarkdownMock).not.toHaveBeenCalled()
  })

  it('confirming the export warning invokes the export for that conversation', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Export me' })], 'a')
    await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-export-a'))

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Export' }))

    await waitFor(() => expect(exportConversationAsMarkdownMock).toHaveBeenCalledTimes(1))
    // Images default to off (placeholder, readable file).
    expect(exportConversationAsMarkdownMock).toHaveBeenCalledWith(
      mockCodec,
      { id: 'a', title: 'Export me' },
      { includeImages: false },
    )
  })

  it('toggling "Include images" passes includeImages: true to the export', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Export me' })], 'a')
    await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-export-a'))

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Include images/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Export' }))

    await waitFor(() => expect(exportConversationAsMarkdownMock).toHaveBeenCalledTimes(1))
    expect(exportConversationAsMarkdownMock).toHaveBeenCalledWith(
      mockCodec,
      { id: 'a', title: 'Export me' },
      { includeImages: true },
    )
  })

  it('cancelling the export warning produces no export', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Export me' })], 'a')
    await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-export-a'))

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(exportConversationAsMarkdownMock).not.toHaveBeenCalled()
  })

  it('pinning a conversation lifts it into the PINNED section and out of CHATS', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Pin me' }),
        mkConv({ id: 'b', title: 'Leave me', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    const { store } = await renderSidebar(state)

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-pin-a'))

    await waitFor(() =>
      expect(store.getState().conversation.conversations.entities['a']?.pinnedAt).toBeTruthy(),
    )
    // 'Pin me' now lives under the Pinned list; 'Leave me' stays in CHATS.
    const pinnedList = screen.getByRole('list', { name: 'Pinned chats' })
    expect(within(pinnedList).getByText('Pin me')).toBeTruthy()
    const chatsList = screen.getByRole('list', { name: 'Chat list' })
    expect(within(chatsList).queryByText('Pin me')).toBeNull()
    expect(within(chatsList).getByText('Leave me')).toBeTruthy()
  })

  it('the menu offers Unpin for a pinned conversation and unpinning returns it to CHATS', async () => {
    const state = buildState(
      [mkConv({ id: 'a', title: 'Pinned chat', pinnedAt: '2026-04-21T00:00:00.000Z' })],
      'a',
    )
    const { store } = await renderSidebar(state)

    // Starts in the Pinned section.
    const pinnedList = screen.getByRole('list', { name: 'Pinned chats' })
    expect(within(pinnedList).getByText('Pinned chat')).toBeTruthy()

    openRowMenu('a')
    fireEvent.click(await screen.findByTestId('conversation-pin-a'))

    await waitFor(() =>
      expect(store.getState().conversation.conversations.entities['a']?.pinnedAt).toBeNull(),
    )
    // Pinned section is gone; the row is back in CHATS.
    expect(screen.queryByRole('list', { name: 'Pinned chats' })).toBeNull()
    const chatsList = screen.getByRole('list', { name: 'Chat list' })
    expect(within(chatsList).getByText('Pinned chat')).toBeTruthy()
  })

  it('orders the PINNED section by pin time, newest first', async () => {
    const state = buildState(
      [
        mkConv({
          id: 'a',
          title: 'Pinned earlier',
          pinnedAt: '2026-04-21T00:00:00.000Z',
          updatedAt: '2026-04-25T00:00:00.000Z',
        }),
        mkConv({
          id: 'b',
          title: 'Pinned later',
          pinnedAt: '2026-04-23T00:00:00.000Z',
          updatedAt: '2026-04-20T00:00:00.000Z',
        }),
      ],
      'a',
    )
    await renderSidebar(state)

    const pinnedList = screen.getByRole('list', { name: 'Pinned chats' })
    const titles = within(pinnedList)
      .getAllByRole('button')
      .map((b) => b.textContent)
      .filter((t) => t === 'Pinned later' || t === 'Pinned earlier')
    // Newest pin (b) on top, regardless of updatedAt.
    expect(titles).toEqual(['Pinned later', 'Pinned earlier'])
  })
})

// Parallel-streams sidebar affordances.
// Each row
// subscribes to its own `streamingMessageId` and `completedSinceLastView`
// off the conversation entity so multiple rows can independently
// reflect in-flight / just-finished state.
describe('<ConversationSidebar> per-row activity affordances', () => {
  afterEach(() => {
    cleanup()
    sessionClearMock.mockClear()
  })

  it('renders a streaming indicator on the row whose conversation has streamingMessageId set', async () => {
    const state = buildState(
      [mkConv({ id: 'a', title: 'A', streamingMessageId: 'a1' }), mkConv({ id: 'b', title: 'B' })],
      'b',
    )
    await renderSidebar(state)
    expect(screen.queryByTestId('conversation-streaming-indicator-a')).toBeTruthy()
    expect(screen.queryByTestId('conversation-streaming-indicator-b')).toBeNull()
  })

  it('renders a compacting indicator on a non-current row mid-compaction', async () => {
    // The rollup summariser doesn't set streamingMessageId — it streams
    // into a local var. Without a separate compaction signal the user
    // would have no sidebar awareness that a non-active conversation
    // is mid-compaction.
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'A', compactionInProgress: true }),
        mkConv({ id: 'b', title: 'B' }),
      ],
      'b',
    )
    await renderSidebar(state)
    expect(screen.queryByTestId('conversation-compacting-indicator-a')).toBeTruthy()
    expect(screen.queryByTestId('conversation-streaming-indicator-a')).toBeNull()
  })

  it('renders a completion dot when a non-current conversation has completedSinceLastView set', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'A', completedSinceLastView: true }),
        mkConv({ id: 'b', title: 'B' }),
      ],
      'b',
    )
    await renderSidebar(state)
    expect(screen.queryByTestId('conversation-completed-dot-a')).toBeTruthy()
    expect(screen.queryByTestId('conversation-completed-dot-b')).toBeNull()
  })

  it('suppresses the indicator on the current row (composer is the source of truth for the active conversation)', async () => {
    // Even if the entity carries a true completedSinceLastView (which
    // the reducer should already have cleared on currentConversationSet,
    // but the renderer guards belt-and-braces) the current row stays
    // clean. Same applies to streamingMessageId on the current row —
    // the composer Stop button conveys the state authoritatively.
    const state = buildState(
      [
        mkConv({
          id: 'a',
          title: 'A',
          completedSinceLastView: true,
          streamingMessageId: 'a1',
        }),
      ],
      'a',
    )
    await renderSidebar(state)
    expect(screen.queryByTestId('conversation-activity-slot-a')).toBeNull()
    expect(screen.queryByTestId('conversation-streaming-indicator-a')).toBeNull()
    expect(screen.queryByTestId('conversation-completed-dot-a')).toBeNull()
  })

  it('renders no slot at all on a quiescent non-current row', async () => {
    // Right-side placement: no reserved slot, no left padding waste on
    // the ~95% of rows that are idle.
    const state = buildState(
      [mkConv({ id: 'a', title: 'A' }), mkConv({ id: 'b', title: 'B' })],
      'b',
    )
    await renderSidebar(state)
    expect(screen.queryByTestId('conversation-activity-slot-a')).toBeNull()
  })
})

// Conceal chat titles (privacy toggle) — blurs inactive titles in the
// desktop sidebar. Persisted device-wide in localStorage via
// `../lib/conceal-titles`; the sidebar reads the live hook, so these tests
// drive the real preference (no module mock) and assert on the title
// span's blur class + the profile-menu quick-toggle. jsdom's default
// innerWidth (1024) is at/above the `lg` breakpoint, so the sidebar
// renders its desktop (non-mobile) tree and concealment is active.
describe('<ConversationSidebar> conceal chat titles', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    localStorage.clear()
    // The mobile test replaces window.matchMedia + innerWidth process-wide.
    setMatchMediaMobile(false)
  })

  const titleClass = (id: string) => screen.getByTestId(`conversation-title-${id}`).className
  // Re-queried on each use: the button's label flips with the preference, so
  // a captured reference would go stale across a toggle.
  const concealButton = () => screen.getByTestId('chat-list-conceal-titles')

  it('blurs inactive titles and leaves the active one legible when the preference is on', async () => {
    setConcealTitles(true)
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
        mkConv({ id: 'c', title: 'Another', updatedAt: '2026-04-23T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state)

    expect(titleClass('a')).not.toContain('blur-sm')
    expect(titleClass('b')).toContain('blur-sm')
    expect(titleClass('c')).toContain('blur-sm')
  })

  it('gives concealed rows the hover-reveal class so hovering un-blurs the title', async () => {
    setConcealTitles(true)
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state)

    // Row hover un-blurs via a pure-CSS `group-hover` toggle (the desktop
    // peek). jsdom can't evaluate the pseudo-class, so assert the utility
    // is present on the concealed row and absent on the active one.
    expect(titleClass('b')).toContain('group-hover/menu-item:blur-none')
    expect(titleClass('a')).not.toContain('group-hover/menu-item:blur-none')
  })

  it('keeps a concealed row revealed while its kebab menu is open', async () => {
    setConcealTitles(true)
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state)

    expect(titleClass('b')).toContain('blur-sm')

    // Opening the kebab moves focus into the portaled menu, so the CSS
    // hover-reveal lapses; the title must stay legible until it closes.
    openRowMenu('b')
    await waitFor(() => expect(titleClass('b')).not.toContain('blur-sm'))
  })

  it('does not blur any titles when the preference is off', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state)

    expect(getConcealTitles()).toBe(false)
    expect(titleClass('a')).not.toContain('blur-sm')
    expect(titleClass('b')).not.toContain('blur-sm')
  })

  it('the header eye button flips the preference and conceals the rows', async () => {
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state)

    expect(getConcealTitles()).toBe(false)
    expect(titleClass('b')).not.toContain('blur-sm')

    fireEvent.click(concealButton())

    expect(getConcealTitles()).toBe(true)
    await waitFor(() => expect(titleClass('b')).toContain('blur-sm'))

    fireEvent.click(concealButton())

    expect(getConcealTitles()).toBe(false)
    await waitFor(() => expect(titleClass('b')).not.toContain('blur-sm'))
  })

  // The button is the state readout as well as the control: the label and
  // `aria-pressed` name the action, so a screen reader isn't left guessing
  // which way the icon points.
  it('labels the eye button by the action it performs', async () => {
    await renderSidebar(buildState([mkConv({ id: 'a', title: 'Active' })], 'a'))

    expect(concealButton().getAttribute('aria-label')).toBe('Conceal chat titles')
    expect(concealButton().getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(concealButton())

    await waitFor(() => expect(concealButton().getAttribute('aria-label')).toBe('Show chat titles'))
    expect(concealButton().getAttribute('aria-pressed')).toBe('true')
  })

  // The point of the move: below `lg` the sidebar is a drawer, and the header
  // eye is where the preference is reachable in one tap. Both halves have to
  // hold — the button is rendered there, and concealment is no longer
  // viewport-gated, so tapping it actually blurs the drawer's rows.
  it('is in the drawer header and conceals its rows on a mobile viewport', async () => {
    setMatchMediaMobile(true)
    const state = buildState(
      [
        mkConv({ id: 'a', title: 'Active' }),
        mkConv({ id: 'b', title: 'Other', updatedAt: '2026-04-22T00:00:00.000Z' }),
      ],
      'a',
    )
    await renderSidebar(state, { mobile: true })

    expect(titleClass('b')).not.toContain('blur-sm')

    fireEvent.click(concealButton())

    expect(getConcealTitles()).toBe(true)
    await waitFor(() => expect(titleClass('b')).toContain('blur-sm'))
    expect(titleClass('a')).not.toContain('blur-sm')
  })

  // Select mode swaps the header actions for Delete/Cancel; the eye goes with
  // them, and blurring is suppressed there so rows stay pickable.
  it('is absent in select mode', async () => {
    await renderSidebar(buildState([mkConv({ id: 'a', title: 'Active' })], 'a'))

    const menuTrigger = screen.getByRole('button', { name: 'Chat list actions' })
    fireEvent.pointerDown(menuTrigger, { button: 0, pointerType: 'mouse' })
    fireEvent.click(menuTrigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Select to Delete/ }))

    await screen.findByRole('button', { name: 'Cancel selection' })
    expect(screen.queryByTestId('chat-list-conceal-titles')).toBeNull()
  })

  // The toggle moved out of the profile menu so the mobile drawer reaches it;
  // it must not linger in both places.
  it('is not in the profile menu', async () => {
    const state = buildState([mkConv({ id: 'a', title: 'Active' })], 'a')
    await renderSidebar(state)

    openProfileMenu()
    await screen.findByTestId('profile-menu-shortcuts')
    expect(screen.queryByTestId('profile-menu-conceal-titles')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /Conceal chat titles/ })).toBeNull()
  })

  // The "…" beside it is disabled with an empty list (both its items are
  // delete actions); the eye is not — the preference outlives the list.
  it('stays live when there are no conversations', async () => {
    await renderSidebar(buildState([], null))

    // jsdom dispatches into a disabled button, so the flip below would pass
    // either way — assert the button itself is live.
    expect((concealButton() as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(concealButton())

    expect(getConcealTitles()).toBe(true)
  })
})

// Free-message allowance pill beneath the balance (profile trigger + dropdown).
// Gated on the CURRENT SELECTION, not spend history — the line answers "what
// will my next message cost". Always shown for a $0 free-trial account (free
// models are its only send path); for a funded account only while a FREE model
// is selected, including the untouched Y/Y state; hidden in Auto for funded
// accounts (Auto no longer routes them free) and whenever the allowance is
// unknown. Single-line "N / M free", no reset phrase.
describe('<ConversationSidebar> free-quota pill', () => {
  afterEach(() => cleanup())

  const inHours = (h: number) => Date.now() + h * 60 * 60 * 1000

  it('shows the count on the sidebar row and NOT in the menu, for a $0 trial account', async () => {
    mockUsdcBaseUnits = 0n
    mockFreeQuota = { remaining: 17, limit: 20, resetAtMs: inHours(3) }
    await renderSidebar(buildState([]))

    // Trigger (collapsed-rail column, always in the DOM in the expanded tree).
    expect(screen.getByTestId('sidebar-free-quota').textContent).toBe('17 / 20 free')
    // The menu header carries the raw/spendable breakdown instead — the counter
    // is deliberately not duplicated there.
    openProfileMenu()
    await screen.findByTestId('menu-balance')
    expect(screen.queryByTestId('menu-free-quota')).toBeNull()
  })

  it('shows a trial account at full allowance', async () => {
    mockUsdcBaseUnits = 0n
    mockFreeQuota = { remaining: 20, limit: 20, resetAtMs: inHours(24) }
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-free-quota').textContent).toBe('20 / 20 free')
  })

  it('hides the pill for a $0 account that was never provisioned', async () => {
    // The contract reports a full allowance for ANY address, so a
    // never-provisioned account reads 20/20 while the send gate blocks it from
    // spending a single one. Don't promise what we refuse to deliver.
    mockUsdcBaseUnits = 0n
    mockUsdcOptedIn = false
    mockFreeQuota = { remaining: 20, limit: 20, resetAtMs: inHours(24) }
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })

  it('hides the pill for an unprovisioned account holding an explicit free pick', async () => {
    // The opt-in guards both arms of resolveFreeQuotaApplies, so picking a free
    // model manually no longer routes around it. Previously this account was shown
    // the full counter while the send gate refused every ticket in it.
    mockUsdcBaseUnits = 0n
    mockUsdcOptedIn = false
    mockModelInfo = FREE_MODEL
    mockFreeQuota = { remaining: 20, limit: 20, resetAtMs: inHours(24) }
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })

  it('shows a funded account on a free model at FULL allowance', async () => {
    // The most useful moment for the line: before sending anything it says this
    // turn won't draw down the balance. The old history-based rule hid it here.
    mockUsdcBaseUnits = 5_000_000n
    mockModelInfo = FREE_MODEL
    mockFreeQuota = { remaining: 20, limit: 20, resetAtMs: inHours(24) }
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-free-quota').textContent).toBe('20 / 20 free')
  })

  it('hides the pill for a funded account on a PAID model, however much it has spent', async () => {
    // The reported bug: history-gating could only ever turn the line on within a
    // window, so it survived the switch back to a paid model and said nothing
    // useful about the next send.
    mockUsdcBaseUnits = 5_000_000n
    mockModelInfo = PAID_MODEL
    mockFreeQuota = { remaining: 12, limit: 20, resetAtMs: inHours(2) }
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })

  it('hides the pill for a funded account in Auto mode', async () => {
    // Auto no longer routes funded accounts to free models, so no free-quota
    // signal applies — even mid-window with allowance already spent.
    mockUsdcBaseUnits = 5_000_000n
    mockAutoMode = true
    mockModelInfo = FREE_MODEL
    mockFreeQuota = { remaining: 12, limit: 20, resetAtMs: inHours(2) }
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })

  it('keeps the pill for a free-trial account in Auto mode', async () => {
    // Trial accounts still route free in Auto, so the count still applies.
    mockUsdcBaseUnits = 0n
    mockAutoMode = true
    mockModelInfo = PAID_MODEL // the persisted manual-override pair; Auto ignores it
    mockFreeQuota = { remaining: 17, limit: 20, resetAtMs: inHours(3) }
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-free-quota').textContent).toBe('17 / 20 free')
  })

  it('keeps the pill in Auto for a sub-reserve balance (non-zero, zero spendable)', async () => {
    // $0.07 held against a $0.10 emergency reserve ⇒ spendable 0 ⇒ the router
    // treats this exactly like a $0 account and Auto sends it to a free model,
    // burning allowance. Gating on a raw `usdcBaseUnits === 0n` would put this
    // band in neither the trial arm nor the funded arm and hide the count while
    // it drains — which is what the count exists to prevent.
    mockUsdcBaseUnits = 70_000n
    mockAutoMode = true
    mockModelInfo = PAID_MODEL
    mockFreeQuota = { remaining: 17, limit: 20, resetAtMs: inHours(3) }
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-free-quota').textContent).toBe('17 / 20 free')
  })

  it('still hides the pill for a sub-reserve balance that was never provisioned', async () => {
    // The opt-in guard survives the spendable-based rewrite: the contract reports
    // 20/20 for any address, and an unprovisioned one can't spend a single one.
    mockUsdcBaseUnits = 70_000n
    mockUsdcOptedIn = false
    mockAutoMode = true
    mockFreeQuota = { remaining: 20, limit: 20, resetAtMs: inHours(24) }
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })

  it('hides the pill for a funded account whose selection is unresolved or stale', async () => {
    // Don't guess: an unresolved selection resolves modelInfo to null, which is
    // not-free, so the line stays hidden.
    mockUsdcBaseUnits = 5_000_000n
    mockModelInfo = null
    mockFreeQuota = { remaining: 12, limit: 20, resetAtMs: inHours(2) }
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })

  it('hides the pill when the allowance is unknown (null)', async () => {
    mockUsdcBaseUnits = 0n
    mockFreeQuota = null
    await renderSidebar(buildState([]))
    expect(screen.queryByTestId('sidebar-free-quota')).toBeNull()
  })
})

describe('<ConversationSidebar> local-dev close-out entry', () => {
  afterEach(() => cleanup())

  // Local-dev test-account close-out. `import.meta.env.DEV` is true under
  // vitest, so this is the positive control for the DEV-gated entry — the
  // negative control is `pnpm run verify:dce`, which asserts none of it reaches
  // a production bundle.
  it('offers the local-dev Close test account entry, styled destructive', async () => {
    await renderSidebar(buildState([]))
    openProfileMenu()
    const item = await screen.findByTestId('profile-menu-close-test-account')
    expect(item.getAttribute('data-variant')).toBe('destructive')
    expect(item.textContent).toContain('Close test account')
  })

  it('sits above Log out so the two destructive-ish actions are not adjacent by accident', async () => {
    await renderSidebar(buildState([]))
    openProfileMenu()
    const items = await screen.findAllByRole('menuitem')
    const closeIndex = items.findIndex(
      (el) => el.getAttribute('data-testid') === 'profile-menu-close-test-account',
    )
    const logoutIndex = items.findIndex((el) => /Log out/.test(el.textContent ?? ''))
    expect(closeIndex).toBeGreaterThan(-1)
    expect(logoutIndex).toBe(closeIndex + 1)
  })

  it('opens the close-out dialog on select, without closing the session', async () => {
    await renderSidebar(buildState([]))
    openProfileMenu()
    fireEvent.click(await screen.findByTestId('profile-menu-close-test-account'))
    // Assert only that the dialog mounted and that selecting the item did not
    // log the user out — the dialog's own behavior is covered in
    // ./dev/close-test-account-dialog.test.tsx.
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('MainNet with real funds')
    expect(sessionClearMock).not.toHaveBeenCalled()
  })

  it('hides the entry when no credentialId is loaded (pre-unlock)', async () => {
    // The local wipe is keyed by credentialId, so without one there is nothing
    // the tool could clean up.
    mockCredentialId = null
    await renderSidebar(buildState([]))
    openProfileMenu()
    await screen.findByTestId('profile-menu-account-settings')
    expect(screen.queryByTestId('profile-menu-close-test-account')).toBeNull()
  })
})

// The displayed balance is SPENDABLE, not raw — the number every gate already
// reads, so the chip can no longer disagree with a wall of locked model rows.
// Raw survives in exactly one place on this surface: the profile-menu header's
// two-amount breakdown line. The reserve here is the $0.10 cold-start floor
// (FIXED_RESERVE).
describe('<ConversationSidebar> spendable balance display', () => {
  afterEach(() => cleanup())

  // The reserve tooltip opens on HOVER only. Radix's menu runs a roving
  // tabindex over menu items, so a label's contents sit outside both the arrow
  // ring and the Tab order — confirmed in-browser. Deliberate, not a gap: the
  // "Balance & funds" item one arrow-press below is the canonical home of this
  // explanation. Asserting a focus path here would pin behaviour the product
  // doesn't have.
  async function hoverSpendable() {
    const trigger = await screen.findByText('spendable')
    await act(async () => {
      fireEvent.pointerMove(trigger, { pointerType: 'mouse' })
    })
  }

  it('shows spendable, not raw, on the sidebar row', async () => {
    mockUsdcBaseUnits = 16_160_000n // $16.16 raw → $16.06 spendable
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-balance').textContent).toBe('$16.06')
  })

  it('reads $0.00 in the sub-reserve band, beside the free counter', async () => {
    // The band the whole arm exists for: money in the account, nothing spendable.
    // States A ($0 raw) and B (sub-reserve) become visually identical.
    mockUsdcBaseUnits = 70_000n // $0.07 raw → $0.00 spendable
    mockFreeQuota = { remaining: 20, limit: 20, resetAtMs: Date.now() + 3_600_000 }
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-balance').textContent).toBe('$0.00')
    expect(screen.getByTestId('sidebar-free-quota').textContent).toBe('20 / 20 free')
  })

  it('renders the em dash while the balance is still loading', async () => {
    mockUsdcBaseUnits = null
    await renderSidebar(buildState([]))
    expect(screen.getByTestId('sidebar-balance').textContent).toBe('—')
  })

  it('shows BOTH amounts on one line in the menu header, spendable last', async () => {
    mockUsdcBaseUnits = 16_160_000n
    await renderSidebar(buildState([]))
    openProfileMenu()
    const line = await screen.findByTestId('menu-balance')
    expect(line.textContent).toBe('$16.16·$16.06spendable')
  })

  it('keeps both amounts in the sub-reserve band', async () => {
    mockUsdcBaseUnits = 70_000n
    await renderSidebar(buildState([]))
    openProfileMenu()
    const line = await screen.findByTestId('menu-balance')
    expect(line.textContent).toBe('$0.07·$0.00spendable')
  })

  it('collapses to ONE amount when raw and spendable are equal', async () => {
    // Never "$0.00 · $0.00 spendable" — the duplicate reads as a rendering bug.
    mockUsdcBaseUnits = 0n
    await renderSidebar(buildState([]))
    openProfileMenu()
    const line = await screen.findByTestId('menu-balance')
    // Bare amount: with only one figure on screen, "spendable" would be
    // labelling a distinction that isn't there.
    expect(line.textContent).toBe('$0.00')
    expect(line.textContent).not.toContain('·')
  })

  it('renders the em dash in the menu while the balance is loading', async () => {
    mockUsdcBaseUnits = null
    await renderSidebar(buildState([]))
    openProfileMenu()
    expect((await screen.findByTestId('menu-balance')).textContent).toBe('—')
  })

  it('discloses the reserve as min(raw, reserve), never the floor constant', async () => {
    // A $0.07 account has $0.07 held back. Quoting "$0.10" would claim more is
    // reserved than the account holds.
    mockUsdcBaseUnits = 70_000n
    await renderSidebar(buildState([]))
    openProfileMenu()
    await hoverSpendable()
    // Radix renders the content twice (visible + a visually-hidden a11y copy).
    expect(
      (await screen.findAllByText(/^\$0\.07 is kept aside for network fees\./)).length,
    ).toBeGreaterThan(0)
  })

  it('discloses the full reserve once the balance clears it', async () => {
    mockUsdcBaseUnits = 16_160_000n
    await renderSidebar(buildState([]))
    openProfileMenu()
    await hoverSpendable()
    expect(
      (await screen.findAllByText(/^\$0\.10 is kept aside for network fees\./)).length,
    ).toBeGreaterThan(0)
  })

  it('offers Balance & funds on the Solana rail', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    try {
      setRail('solana', mockCredentialId)
      await renderSidebar(buildState([]))
      openProfileMenu()
      fireEvent.click(await screen.findByText('Balance & funds'))
      expect(onOpenFundingMock).toHaveBeenCalledTimes(1)
    } finally {
      localStorage.clear()
      vi.unstubAllEnvs()
    }
  })

  // Solana holds no reserve back, so there is nothing to explain.
  it('says nothing about a reserve on the Solana rail', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    try {
      setRail('solana', mockCredentialId)
      mockUsdcBaseUnits = 16_160_000n
      await renderSidebar(buildState([]))
      openProfileMenu()
      await screen.findByTestId('menu-balance')
      // The affordability mock holds Algorand's reserve back on either rail,
      // so the spendable label shows; hovering it must still explain nothing.
      await hoverSpendable()
      // Wait for the tooltip to open before asserting what it says.
      const tips = await screen.findAllByRole('tooltip')
      for (const tip of tips) expect(tip.textContent).not.toMatch(/kept aside/)
    } finally {
      localStorage.clear()
      vi.unstubAllEnvs()
    }
  })

  it('says nothing about the reserve at $0 — no label, no tooltip', async () => {
    // Same rule as the deposit modal: a free-trial account has nothing reserved,
    // so there is no carve-out to explain, no affordance promising one, and
    // nothing for the word "spendable" to distinguish.
    mockUsdcBaseUnits = 0n
    await renderSidebar(buildState([]))
    openProfileMenu()
    await screen.findByTestId('menu-balance')
    expect(screen.queryByText('spendable')).toBeNull()
    expect(screen.queryByText(/kept aside for network fees/)).toBeNull()
  })
})
