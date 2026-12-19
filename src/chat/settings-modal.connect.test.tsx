// Settings with ZeroSignal Connect on: a move the app check holds back sends
// the user to App accounts, where the apps that hold it are switched off. The
// flag is read when the modal's modules load, so it is set before they are.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TooltipProvider } from '@/components/ui/tooltip'

vi.hoisted(() => vi.stubEnv('VITE_ZS_CONNECT', '1'))

vi.mock('../connect/move-gate', () => ({
  checkConnectMoveGate: async () => ({
    kind: 'blocked',
    apps: [{ origin: 'https://a.example' }],
    message: 'Before you move, switch off a.example.',
    action: 'Open App accounts',
  }),
}))
vi.mock('../connect/ui/app-accounts-section', () => ({
  AppAccountsSection: () => <div data-testid="app-accounts-stand-in" />,
}))
vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    address: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWX',
    client: {},
    credentialId: 'credA',
  }),
}))
vi.mock('../lib/version-check', async () => ({
  ...(await vi.importActual<typeof import('../lib/version-check')>('../lib/version-check')),
  requestVersionCheck: () => {},
}))

const { SettingsModal } = await import('./settings-modal')

// Stubbed envs are restored before each test; the components read it again
// as they render.
beforeEach(() => {
  vi.stubEnv('VITE_ZS_CONNECT', '1')
})
afterEach(() => {
  cleanup()
})
afterAll(() => {
  vi.unstubAllEnvs()
})

describe('<SettingsModal> with Connect', () => {
  it('opens App accounts from a move the app check held', async () => {
    const rootRoute = createRootRoute({
      component: () => (
        <TooltipProvider>
          <SettingsModal open onOpenChange={() => {}} />
        </TooltipProvider>
      ),
    })
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
    await router.load()
    await act(async () => {
      render(<RouterProvider router={router} />)
    })
    fireEvent.click(await screen.findByTestId('settings-nav-account'))
    fireEvent.click(await screen.findByTestId('settings-move-account'))
    fireEvent.click(await screen.findByRole('button', { name: 'Open App accounts' }))
    expect(await screen.findByTestId('app-accounts-stand-in')).toBeTruthy()
  })
})
