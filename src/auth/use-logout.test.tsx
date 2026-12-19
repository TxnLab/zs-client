/* @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act, render } from '@testing-library/react'

import { useLogout } from './use-logout'
import { getLogoutInFlight, endLogout } from './logout-transition'

// Swappable clear() implementation per test (suspend / reject).
let clearImpl: () => Promise<void> = async () => {}
const leaveForMarketing = vi.fn()
const invalidate = vi.fn(async () => {})

vi.mock('./session-provider', () => ({
  useSession: () => ({ clear: () => clearImpl() }),
}))

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ invalidate }),
}))

vi.mock('../lib/marketing-links', () => ({
  leaveForMarketing: (...args: unknown[]) => leaveForMarketing(...args),
}))

let captured: ReturnType<typeof useLogout> | null = null
function Harness() {
  captured = useLogout()
  return null
}

describe('useLogout — logout-in-flight latch', () => {
  beforeEach(() => {
    captured = null
    leaveForMarketing.mockClear()
    invalidate.mockClear()
    clearImpl = async () => {}
    // Defensive: the latch is module-level — never leak an armed state.
    endLogout()
  })

  it('arms the latch before clear() and keeps it armed through the full-page exit', async () => {
    let releaseClear: (() => void) | null = null
    clearImpl = () =>
      new Promise<void>((resolve) => {
        releaseClear = resolve
      })

    render(<Harness />)
    expect(captured).not.toBeNull()
    expect(getLogoutInFlight()).toBe(false)

    let logoutPromise: Promise<void>
    await act(async () => {
      logoutPromise = captured!.logout()
      // Let beginLogout() + the suspended clear() flush.
      await Promise.resolve()
    })

    // clear() is suspended → the latch is armed and the exit hasn't run yet.
    // This is the exact flash window the latch must cover.
    expect(getLogoutInFlight()).toBe(true)
    expect(leaveForMarketing).not.toHaveBeenCalled()

    await act(async () => {
      releaseClear!()
      await logoutPromise!
    })

    // A document load to '/', never a router transition, and the latch is
    // still armed: location.assign() returns before the unload, so disarming
    // here would reopen the flash window.
    expect(leaveForMarketing).toHaveBeenCalledWith('/')
    expect(getLogoutInFlight()).toBe(true)
    // No gate re-run on the way out: it would redirect to /login and paint the
    // sign-in card until the new document lands.
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('clears the latch and re-runs the route gate when clear() throws', async () => {
    clearImpl = async () => {
      throw new Error('worker boom')
    }

    render(<Harness />)
    expect(getLogoutInFlight()).toBe(false)

    await act(async () => {
      // The failure surfaces to the caller rather than resolving quietly.
      await expect(captured!.logout()).rejects.toThrow('worker boom')
    })

    // Mandatory: a thrown clear() must NOT leave the latch stuck — that would
    // freeze the chat surface in its blank teardown state.
    expect(getLogoutInFlight()).toBe(false)
    expect(leaveForMarketing).not.toHaveBeenCalled()
    // The provider skipped its invalidate while the latch was armed, and
    // clear() may have nulled the key: without this the user can sit on a
    // blank /chat.
    expect(invalidate).toHaveBeenCalledTimes(1)
    // The Log out button is usable again, not stuck on "Logging out…".
    expect(captured!.loggingOut).toBe(false)
  })
})
