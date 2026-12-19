import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { SessionLockPanel } from './session-lock-panel'
import { disarmReveal } from './session-lock-reveal-latch'
import { PasskeyCeremonyError, authenticatorServiceUnavailableSentence } from '../auth/webauthn'
import { withoutChip } from '../test/menu-chip'

// Mutable so a test can seed `publicKey` — the panel's phase initializer reads
// it at mount to decide 'locked' vs 'exiting' (the post-unlock remount).
const { warmStartMock, sessionMock } = vi.hoisted(() => {
  const warmStartMock = vi.fn()
  return {
    warmStartMock,
    sessionMock: { publicKey: null as Uint8Array | null, warmStart: warmStartMock },
  }
})

vi.mock('../auth/session-provider', () => ({
  useSession: () => sessionMock,
}))

afterEach(() => {
  cleanup()
  warmStartMock.mockReset()
  sessionMock.publicKey = null
  // Clicking arms the module-level reveal latch — clear it between tests.
  disarmReveal()
})

// The recover link is a TanStack <Link>, so the panel needs a router context.
// A minimal in-memory router with a /recover stub satisfies it; load it before
// rendering so the root component is mounted (not the pending state).
async function renderPanel(props: Partial<Parameters<typeof SessionLockPanel>[0]> = {}) {
  const rootRoute = createRootRoute({ component: () => <SessionLockPanel {...props} /> })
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
  await act(async () => {
    render(<RouterProvider router={router} />)
  })
}

describe('<SessionLockPanel>', () => {
  it('renders heading, body, and unlock button', async () => {
    warmStartMock.mockResolvedValue({})
    await renderPanel()
    expect(screen.getByRole('heading', { name: 'Session locked' })).toBeTruthy()
    expect(screen.getByText('Unlock to see your conversation history')).toBeTruthy()
    const button = screen.getByRole('button', { name: 'Unlock with passkey' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
  })

  it('focuses the unlock button on mount so Enter starts the ceremony', async () => {
    warmStartMock.mockResolvedValue({})
    await renderPanel()
    const button = screen.getByRole('button', { name: 'Unlock with passkey' })
    await waitFor(() => expect(document.activeElement).toBe(button))
  })

  it('does not take focus when it mounts mid-reveal (post-unlock remount)', async () => {
    // Unlocking flips publicKey non-null and remounts this panel's host, so the
    // fresh panel initializes at 'exiting' with the chat chrome mounting
    // beneath. Focusing there would yank focus out of the surface being
    // revealed. Note two mechanisms enforce this — the effect's 'locked' gate
    // and the button being `disabled` through the exit — so this pins the
    // behavior, not either guard on its own.
    warmStartMock.mockResolvedValue({})
    sessionMock.publicKey = new Uint8Array(32)
    await renderPanel()
    expect(screen.getByRole('button', { name: 'Unlocking…' })).toBeTruthy()
    // Let a full frame elapse — the focus effect defers through rAF, so
    // asserting straight after mount would pass even with the gate removed.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve))
    })
    expect(document.activeElement).toBe(document.body)
  })

  it('offers a Recover link pointing at /recover', async () => {
    warmStartMock.mockResolvedValue({})
    await renderPanel()
    const link = screen.getByRole('link', { name: 'Recover' }) as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/recover')
  })

  it('disables the button and shows Unlocking… while warmStart is in flight', async () => {
    warmStartMock.mockImplementation(() => new Promise(() => {}))
    await renderPanel()
    const button = screen.getByRole('button', { name: 'Unlock with passkey' }) as HTMLButtonElement
    fireEvent.click(button)
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain('Unlocking…')
  })

  it('holds the Unlocking… label and disabled state through the exit, then calls onExited', async () => {
    warmStartMock.mockResolvedValue({})
    const onExited = vi.fn()
    await renderPanel({ onExited })
    const button = screen.getByRole('button', { name: 'Unlock with passkey' }) as HTMLButtonElement
    fireEvent.click(button)
    // The success path enters the exit beat; the label and disabled state must
    // not revert to the idle "Unlock with passkey" while the card is leaving.
    await waitFor(() => expect(onExited).toHaveBeenCalledTimes(1))
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain('Unlocking…')
    expect(screen.queryByRole('button', { name: 'Unlock with passkey' })).toBeNull()
  })

  // /connect skips its Approve prompt on this callback, so it must mean "this
  // panel's own ceremony succeeded" and nothing else.
  it('reports the unlocked account once its own warmStart resolves', async () => {
    warmStartMock.mockResolvedValue({ address: 'ACCOUNT' })
    const onUnlocked = vi.fn()
    await renderPanel({ onUnlocked })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock with passkey' }))
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledExactlyOnceWith('ACCOUNT'))
  })

  it('does not report an unlock when warmStart rejects', async () => {
    warmStartMock.mockRejectedValue(new Error('boom'))
    const onUnlocked = vi.fn()
    await renderPanel({ onUnlocked })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock with passkey' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unlock with passkey' })))
    expect(onUnlocked).not.toHaveBeenCalled()
  })

  // Mounting with a key already loaded is the post-unlock remount, or a
  // session that arrived from another tab: no ceremony ran in this instance.
  it('does not report an unlock when it mounts mid-reveal', async () => {
    sessionMock.publicKey = new Uint8Array(32)
    const onUnlocked = vi.fn()
    const onExited = vi.fn()
    await renderPanel({ onUnlocked, onExited })
    await waitFor(() => expect(onExited).toHaveBeenCalledTimes(1))
    expect(onUnlocked).not.toHaveBeenCalled()
    expect(warmStartMock).not.toHaveBeenCalled()
  })

  it('shows the error tile and re-enables the button when warmStart rejects', async () => {
    warmStartMock.mockRejectedValue(new Error('boom'))
    const onExited = vi.fn()
    await renderPanel({ onExited })
    const button = screen.getByRole('button', { name: 'Unlock with passkey' }) as HTMLButtonElement
    await waitFor(() => expect(document.activeElement).toBe(button))
    fireEvent.click(button)
    // A real browser blurs the button the moment it becomes `disabled`; jsdom
    // leaves focus sitting on it (and blur() is a no-op on a non-focusable
    // element), so move focus off by hand. Without this the assertion below
    // would pass on focus that simply never left, whether or not the panel
    // re-armed it.
    screen.getByRole('link', { name: 'Recover' }).focus()
    expect(document.activeElement).not.toBe(button)
    await waitFor(() => expect(screen.getByText('Unlock failed. Try again.')).toBeTruthy())
    expect(screen.getByText(/boom/)).toBeTruthy()
    expect(button.disabled).toBe(false)
    expect(onExited).not.toHaveBeenCalled()
    // Back at 'locked', Enter must be re-armed for the retry.
    await waitFor(() => expect(document.activeElement).toBe(button))
  })

  it('names the unreachable-authenticator failure instead of steering to retry', async () => {
    // The Android in-app-browser lockout: the browser cannot bind to the
    // platform authenticator service, so the ceremony rejects with
    // NotSupportedError before a picker is drawn and no retry in this browser
    // can succeed. The tile names the cause, points at the real browser app,
    // and keeps the raw line beneath. Only this branch is testable — jsdom has
    // no authenticator service to fail to bind to.
    warmStartMock.mockRejectedValue(
      new PasskeyCeremonyError(
        'assert',
        new DOMException('Error connecting to Web Authentication service.', 'NotSupportedError'),
      ),
    )
    await renderPanel()
    const button = screen.getByRole('button', { name: 'Unlock with passkey' }) as HTMLButtonElement
    fireEvent.click(button)
    await waitFor(() =>
      expect(screen.getByText('This browser can’t reach your passkeys')).toBeTruthy(),
    )
    expect(screen.getByText(withoutChip(authenticatorServiceUnavailableSentence()))).toBeTruthy()
    expect(
      screen.getByText(
        'NotSupportedError: [assert] Error connecting to Web Authentication service.',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/try again/i)).toBeNull()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy()
    expect(button.disabled).toBe(false)
  })

  it('invokes session.warmStart once per click; a retry after an error fires it again', async () => {
    warmStartMock.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({})
    await renderPanel()
    const button = screen.getByRole('button', { name: 'Unlock with passkey' }) as HTMLButtonElement
    fireEvent.click(button)
    await waitFor(() => expect(warmStartMock).toHaveBeenCalledTimes(1))
    // The error path returns the panel to 'locked' and re-enables the button.
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(warmStartMock).toHaveBeenCalledTimes(2))
  })
})
