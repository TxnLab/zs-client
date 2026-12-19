import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore, type ReactNode } from 'react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

// A store-backed session whose `warmStart` flips publicKey non-null and then
// runs the real router.invalidate() — the exact production sequence we suspect
// resets the lock overlay. The router handle is injected after the router is
// built (see renderReveal).
const sessionStore = {
  router: null as { invalidate: () => Promise<void> } | null,
  state: {
    ready: true,
    mode: 'warm',
    publicKey: null as Uint8Array | null,
    address: null as string | null,
    hasWarmRecord: true,
    warmRecord: null,
    sign: vi.fn(),
    warmStart: async () => {
      sessionStore.set({ publicKey: new Uint8Array([1, 2, 3]), address: 'ADDR' })
      await sessionStore.router?.invalidate()
      return { address: 'ADDR' }
    },
  },
  listeners: new Set<() => void>(),
  set(patch: Record<string, unknown>) {
    this.state = { ...this.state, ...patch }
    this.listeners.forEach((l) => l())
  },
  subscribe(cb: () => void) {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  },
  reset() {
    this.state = { ...this.state, publicKey: null, address: null }
  },
}

vi.mock('../auth/session-provider', () => ({
  useSession: () =>
    useSyncExternalStore(
      (cb) => sessionStore.subscribe(cb),
      () => sessionStore.state,
    ),
}))

// Stub the heavy chrome children so mounting the chat is cheap — we're testing
// the gate/overlay lifecycle, not the chat surface.
vi.mock('../funding/use-autoswap', () => ({ useAutoswap: () => {} }))
vi.mock('./conversation-sidebar', () => ({
  ConversationSidebar: () => <aside data-testid="sidebar" />,
}))
vi.mock('./active-conversation-actions-menu', () => ({
  ActiveConversationActionsMenu: () => null,
}))
vi.mock('../onboarding/onboarding-context', () => ({
  OnboardingProvider: ({ children }: { children: ReactNode }) => children,
  useOnboarding: () => ({ fundingRequired: false, restore: () => {} }),
}))
vi.mock('../onboarding/onboarding-modal', () => ({ OnboardingModal: () => null }))
vi.mock('./settings-modal', () => ({ SettingsModal: () => null }))
vi.mock('./balance-funds-modal', () => ({ BalanceFundsModal: () => null }))
vi.mock('./solana-funds-modal', () => ({ SolanaFundsModal: () => null }))
vi.mock('./chat-search-modal', () => ({ ChatSearchModal: () => null }))

import { ChatViewLayout } from './chat-view'
import { disarmReveal } from './session-lock-reveal-latch'
import { beginLogout, endLogout } from '../auth/logout-transition'

afterEach(() => {
  cleanup()
  sessionStore.reset()
  // The reveal latch is module-level — clear it so it doesn't leak between tests.
  disarmReveal()
  // Same for the logout-in-flight latch.
  endLogout()
})

// Faithfully reproduce production: unlocking flips publicKey and the provider's
// router.invalidate() REMOUNTS the chat layout. We force that by keying the
// layout on publicKey, so the test exercises the remount the real bug rode in
// on — and proves the latch keeps the overlay alive across it.
function KeyedChatLayout() {
  const s = useSyncExternalStore(
    (cb) => sessionStore.subscribe(cb),
    () => sessionStore.state,
  )
  return (
    <div key={s.publicKey ? 'unlocked' : 'locked'}>
      <ChatViewLayout>
        <Outlet />
      </ChatViewLayout>
    </div>
  )
}

async function renderReveal() {
  const rootRoute = createRootRoute()
  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat',
    component: KeyedChatLayout,
  })
  const childRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: 'x',
    component: () => <div data-testid="chat-child" />,
  })
  const recoverRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/recover',
    component: () => null,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([chatRoute.addChildren([childRoute]), recoverRoute]),
    history: createMemoryHistory({ initialEntries: ['/chat/x'] }),
  })
  sessionStore.router = router
  await router.load()
  await act(async () => {
    render(<RouterProvider router={router} />)
  })
  return router
}

describe('session lock reveal lifecycle', () => {
  it('keeps the overlay mounted and enters the exit beat after warmStart resolves', async () => {
    await renderReveal()
    // Locked: panel present, chrome absent.
    expect(screen.getByRole('heading', { name: 'Session locked' })).toBeTruthy()
    expect(screen.queryByTestId('sidebar')).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Unlock with passkey' }))
    })

    // After warmStart flips publicKey, the layout REMOUNTS (key flip). The
    // overlay must survive that remount via the latch: chrome mounts beneath,
    // the panel re-mounts straight into the exit beat (held "Unlocking…"
    // label), rather than vanishing instantly.
    await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeNull())
    expect(screen.queryByRole('heading', { name: 'Session locked' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Unlocking…' })).toBeTruthy()
  })

  it('suppresses the lock panel while an explicit logout is in flight (multi-profile teardown)', async () => {
    // Regression for the recurring logout lock-card flash. The store-backed
    // session is seeded in the exact mid-logout state a multi-profile teardown
    // exposes: ready, publicKey null (worker cleared), hasWarmRecord still true
    // (clear()'s trailing refreshAnyWarm() reconciled it back true from another
    // profile's on-disk record). Without the logout-in-flight latch, lockNeeded
    // trips and the panel flashes on /chat before useLogout's full-page load
    // of '/' lands.
    await renderReveal()
    // Baseline: this is genuinely the lock state, so the panel shows...
    expect(screen.getByRole('heading', { name: 'Session locked' })).toBeTruthy()

    // ...until a logout arms the latch — then the panel must be suppressed
    // even though (publicKey null, hasWarmRecord true) still reads as "locked".
    await act(async () => {
      beginLogout()
    })
    expect(screen.queryByRole('heading', { name: 'Session locked' })).toBeNull()

    // And it returns once the latch clears (e.g. a logout that bailed before
    // navigating, or any non-logout path back into the lock state).
    await act(async () => {
      endLogout()
    })
    expect(screen.queryByRole('heading', { name: 'Session locked' })).not.toBeNull()
  })

  it('hard-swaps with no exit beat when prefers-reduced-motion is set (intended fallback)', async () => {
    const original = window.matchMedia
    window.matchMedia = ((query: string) =>
      ({
        matches: query.includes('prefers-reduced-motion: reduce'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        onchange: null,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia
    try {
      await renderReveal()
      const button = screen.getByRole('button', {
        name: 'Unlock with passkey',
      }) as HTMLButtonElement
      await act(async () => {
        fireEvent.click(button)
      })
      // Under reduced motion the panel hands off immediately — the overlay
      // unmounts at once and only the chat remains (the design's hard-swap
      // fallback; never leave content mid-animation at opacity 0).
      await waitFor(() => expect(screen.queryByTestId('sidebar')).not.toBeNull())
      expect(screen.queryByRole('heading', { name: 'Session locked' })).toBeNull()
    } finally {
      window.matchMedia = original
    }
  })
})
