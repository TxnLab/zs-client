import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'

// The onboarding lane gating rides entirely on the props ChatViewLayout hands
// OnboardingProvider — `showCardLane={!isStaticBuild()}` and
// `cardLaneEnabled={hasUnifold()}`. The onboarding suite exercises those flags
// by passing them BY HAND, so a regression in this wiring (say, a hardcoded
// `true`) would leave every suite green while the static build grows a
// dead-end card lane. Capture the real mount's props and pin the predicates.
const providerProps: Array<{ showCardLane?: boolean; cardLaneEnabled?: boolean }> = []

vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    ready: true,
    mode: 'warm',
    publicKey: new Uint8Array([1, 2, 3]),
    address: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
    hasWarmRecord: true,
    warmRecord: null,
    sign: vi.fn(),
    warmStart: async () => {},
  }),
}))

// Stub the heavy chrome children so mounting the chat is cheap — the wiring
// under test is the OnboardingProvider mount, not the chat surface.
vi.mock('../funding/use-autoswap', () => ({ useAutoswap: () => {} }))
vi.mock('./conversation-sidebar', () => ({
  ConversationSidebar: () => <aside data-testid="sidebar" />,
}))
vi.mock('./active-conversation-actions-menu', () => ({
  ActiveConversationActionsMenu: () => null,
}))
vi.mock('../onboarding/onboarding-context', () => ({
  OnboardingProvider: ({
    children,
    ...props
  }: {
    children: ReactNode
    showCardLane?: boolean
    cardLaneEnabled?: boolean
  }) => {
    providerProps.push(props)
    return children
  },
  useOnboarding: () => ({ fundingRequired: false, restore: () => {} }),
}))
vi.mock('../onboarding/onboarding-modal', () => ({ OnboardingModal: () => null }))
vi.mock('./settings-modal', () => ({ SettingsModal: () => null }))
vi.mock('./balance-funds-modal', () => ({ BalanceFundsModal: () => null }))
vi.mock('./solana-funds-modal', () => ({ SolanaFundsModal: () => null }))
vi.mock('./chat-search-modal', () => ({ ChatSearchModal: () => null }))

import { ChatViewLayout } from './chat-view'

async function renderLayout() {
  const rootRoute = createRootRoute()
  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/chat',
    component: () => (
      <ChatViewLayout>
        <Outlet />
      </ChatViewLayout>
    ),
  })
  const childRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: 'x',
    component: () => <div data-testid="chat-child" />,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([chatRoute.addChildren([childRoute])]),
    history: createMemoryHistory({ initialEntries: ['/chat/x'] }),
  })
  render(<RouterProvider router={router} />)
  await waitFor(() => expect(screen.getByTestId('sidebar')).toBeTruthy())
}

describe('ChatViewLayout funding-lane wiring', () => {
  beforeEach(() => {
    providerProps.length = 0
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllEnvs()
  })

  it('backed build with Unifold configured: card lane on and enabled', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    await renderLayout()
    expect(providerProps.at(-1)).toMatchObject({ showCardLane: true, cardLaneEnabled: true })
  })

  it('static build: the card lane is not offered at all', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '1')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', '')
    await renderLayout()
    expect(providerProps.at(-1)).toMatchObject({ showCardLane: false, cardLaneEnabled: false })
  })

  it('backed build without a Unifold key: lane visible but disabled', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', '')
    await renderLayout()
    expect(providerProps.at(-1)).toMatchObject({ showCardLane: true, cardLaneEnabled: false })
  })
})
