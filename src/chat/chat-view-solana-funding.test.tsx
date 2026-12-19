import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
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

// Every lane in the Algorand Balance & funds is Algorand's, and the auto-swap
// keeps the Algorand account's ALGO float: on the Solana rail, Deposit has to
// open the Solana panel and the auto-swap has to stay off.

const ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const CREDENTIAL = 'aabbccdd'

const seen = vi.hoisted(() => ({
  autoswap: [] as Array<string | null>,
  settings: [] as Array<{ open: boolean; initialCategory?: string }>,
  funding: [] as boolean[],
  solanaFunding: [] as boolean[],
}))

vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    ready: true,
    mode: 'warm',
    publicKey: new Uint8Array([1, 2, 3]),
    address: ADDRESS,
    credentialId: CREDENTIAL,
    hasWarmRecord: true,
    warmRecord: null,
    sign: vi.fn(),
    warmStart: async () => {},
  }),
}))
vi.mock('../auth/active-credential', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/active-credential')>()),
  getActiveCredentialId: () => CREDENTIAL,
}))
vi.mock('../funding/use-autoswap', () => ({
  useAutoswap: (address: string | null) => {
    seen.autoswap.push(address)
  },
}))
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
vi.mock('./settings-modal', () => ({
  SettingsModal: (p: { open: boolean; initialCategory?: string }) => {
    seen.settings.push({ open: p.open, initialCategory: p.initialCategory })
    return null
  },
}))
vi.mock('./balance-funds-modal', () => ({
  BalanceFundsModal: (p: { open: boolean }) => {
    seen.funding.push(p.open)
    return null
  },
}))
vi.mock('./solana-funds-modal', () => ({
  SolanaFundsModal: (p: { open: boolean }) => {
    seen.solanaFunding.push(p.open)
    return null
  },
}))
vi.mock('./chat-search-modal', () => ({ ChatSearchModal: () => null }))

import { setRail } from '../rail/rail'
import { setActiveCredentialId } from '../auth/active-credential'
import { ChatViewLayout } from './chat-view'
import { requestFundingOpen } from './funding-open-signal'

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

describe('ChatViewLayout on each rail', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    seen.autoswap.length = 0
    seen.settings.length = 0
    seen.funding.length = 0
    seen.solanaFunding.length = 0
  })

  afterEach(() => {
    cleanup()
    setActiveCredentialId(null)
    localStorage.clear()
    vi.unstubAllEnvs()
  })

  it('on Solana, Deposit opens the Solana panel, and the auto-swap stays off', async () => {
    setRail('solana', CREDENTIAL)
    await renderLayout()
    act(() => requestFundingOpen())
    await waitFor(() => expect(seen.solanaFunding.at(-1)).toBe(true))
    expect(seen.funding.at(-1)).toBe(false)
    expect(seen.autoswap.length).toBeGreaterThan(0)
    expect(seen.autoswap.every((a) => a === null)).toBe(true)
  })

  it('follows a switch to Solana made while the layout is mounted', async () => {
    setRail('algorand', CREDENTIAL)
    await renderLayout()
    act(() => setRail('solana', CREDENTIAL))
    act(() => requestFundingOpen())
    await waitFor(() => expect(seen.solanaFunding.at(-1)).toBe(true))
    expect(seen.funding.at(-1)).toBe(false)
    expect(seen.autoswap.at(-1)).toBeNull()
  })

  it('on Algorand, Deposit opens Balance & funds, and the auto-swap runs', async () => {
    setRail('algorand', CREDENTIAL)
    await renderLayout()
    act(() => requestFundingOpen())
    await waitFor(() => expect(seen.funding.at(-1)).toBe(true))
    expect(seen.solanaFunding.at(-1)).toBe(false)
    expect(seen.autoswap.at(-1)).toBe(ADDRESS)
  })

  // It sets up and tops up the Algorand account, which a passkey on Solana
  // doesn't pay from; one that hasn't opted in pays on Algorand.
  it('runs the auto-swap for a passkey that hasn’t chosen, and stops it on Solana', async () => {
    setActiveCredentialId(CREDENTIAL)
    await renderLayout()
    await waitFor(() => expect(seen.autoswap.at(-1)).toBe(ADDRESS))
    act(() => setRail('solana', CREDENTIAL))
    await waitFor(() => expect(seen.autoswap.at(-1)).toBeNull())
  })

  it('mounts no Solana panel in a build without the Solana rail', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '')
    await renderLayout()
    expect(seen.solanaFunding).toEqual([])
  })
})
