/* @vitest-environment jsdom */
// "Move to a new account" and the ZeroSignal Connect check in front of it.
// With the flag on the check runs first and only a clear result opens the
// move's dialog; with it off the button opens the dialog as it always has, and
// the check is never reached.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  gate: vi.fn(),
  navigate: vi.fn(async () => {}),
  clear: vi.fn(async () => {}),
}))

vi.mock('../../connect/move-gate', () => ({
  checkConnectMoveGate: (args: unknown) => m.gate(args),
}))
vi.mock('../../auth/session-provider', () => ({
  useSession: () => ({
    client: { name: 'client' },
    address: 'MAIN',
    credentialId: 'credA',
    clear: m.clear,
  }),
}))
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ navigate: m.navigate }) }))
vi.mock('../../auth/display-name', () => ({
  DISPLAY_NAME_MAX: 40,
  useDisplayName: () => ({ name: '', loaded: true, setName: vi.fn() }),
}))
vi.mock('../../rail/payer', () => ({ usePayer: () => ({ rail: 'algorand', address: 'MAIN' }) }))
vi.mock('../../rail/rail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rail/rail')>()),
  solanaRailAvailable: () => false,
  useRail: () => 'algorand',
}))
vi.mock('../../rail/rail-choice', () => ({
  RailChoiceButtons: () => null,
  railChoiceDescription: () => '',
  useSwitchRail: () => vi.fn(),
}))
vi.mock('../../migration/migration-source', () => ({
  setMigrationSourceCredentialId: vi.fn(),
}))
vi.mock('../../auth/route-gate', () => ({ setRecoveryInFlight: vi.fn() }))

const { AccountSection } = await import('./account-section')

const start = () => screen.getByTestId('settings-move-account')
const moveDialog = () => screen.queryByText('Move to a new account?')

beforeEach(() => {
  vi.clearAllMocks()
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe('AccountSection move entry, with Connect', () => {
  beforeEach(() => vi.stubEnv('VITE_ZS_CONNECT', '1'))

  it('checks the apps first, as the signed-in account, and opens the dialog when clear', async () => {
    m.gate.mockResolvedValue({ kind: 'clear' })
    render(<AccountSection />)
    fireEvent.click(start())
    expect(moveDialog()).toBeNull()
    await waitFor(() => expect(moveDialog()).toBeTruthy())
    expect(m.gate).toHaveBeenCalledWith({
      client: { name: 'client' },
      mainAddress: 'MAIN',
      credentialId: 'credA',
      slot: 'primary',
    })
    expect(screen.queryByTestId('settings-move-held')).toBeNull()
  })

  it('holds the move, says why, and opens App accounts, when apps block it', async () => {
    const open = vi.fn()
    m.gate.mockResolvedValue({
      kind: 'blocked',
      apps: [{ origin: 'https://a.example' }],
      message: 'Switch a.example off first.',
      action: 'Open the apps',
    })
    render(<AccountSection onOpenAppAccounts={open} />)
    fireEvent.click(start())
    const held = await screen.findByTestId('settings-move-held')
    expect(held.textContent).toContain('Switch a.example off first.')
    expect(moveDialog()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open the apps' }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(m.navigate).not.toHaveBeenCalled()
  })

  it('holds the move with a retry when the apps cannot be read, and opens once they can', async () => {
    m.gate.mockResolvedValueOnce({
      kind: 'unreadable',
      message: 'Couldn’t check.',
      retryable: true,
    })
    render(<AccountSection />)
    fireEvent.click(start())
    expect((await screen.findByTestId('settings-move-held')).textContent).toContain(
      'Couldn’t check.',
    )
    expect(moveDialog()).toBeNull()
    m.gate.mockResolvedValueOnce({ kind: 'clear' })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(moveDialog()).toBeTruthy())
    expect(m.gate).toHaveBeenCalledTimes(2)
  })

  it('offers no retry for a check that cannot change', async () => {
    m.gate.mockResolvedValue({ kind: 'unreadable', message: 'Account changed.', retryable: false })
    render(<AccountSection />)
    fireEvent.click(start())
    await screen.findByTestId('settings-move-held')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('disables the button while the check runs', async () => {
    let resolve: (v: unknown) => void = () => {}
    m.gate.mockReturnValue(new Promise((r) => (resolve = r)))
    render(<AccountSection />)
    fireEvent.click(start())
    await waitFor(() => expect((start() as HTMLButtonElement).disabled).toBe(true))
    await act(async () => resolve({ kind: 'clear' }))
    await waitFor(() => expect((start() as HTMLButtonElement).disabled).toBe(false))
  })

  it('holds the move when the check itself throws', async () => {
    m.gate.mockRejectedValue(new Error('chunk failed'))
    render(<AccountSection />)
    fireEvent.click(start())
    expect(await screen.findByTestId('settings-move-held')).toBeTruthy()
    expect(moveDialog()).toBeNull()
  })
})

describe('AccountSection move entry, without Connect', () => {
  beforeEach(() => vi.stubEnv('VITE_ZS_CONNECT', ''))

  it('opens the dialog at once and never reaches the check', async () => {
    render(<AccountSection />)
    fireEvent.click(start())
    expect(moveDialog()).toBeTruthy()
    await new Promise((r) => setTimeout(r, 10))
    expect(m.gate).not.toHaveBeenCalled()
    expect(screen.queryByTestId('settings-move-held')).toBeNull()
  })

  it('goes on to /migrate from the dialog as before', async () => {
    render(<AccountSection />)
    fireEvent.click(start())
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(m.navigate).toHaveBeenCalledWith({ to: '/migrate' }))
    expect(m.gate).not.toHaveBeenCalled()
  })
})
