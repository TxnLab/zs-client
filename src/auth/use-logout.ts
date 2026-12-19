import { useCallback, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { leaveForMarketing } from '../lib/marketing-links'
import { useSession } from './session-provider'
import { beginLogout, endLogout } from './logout-transition'

// Explicit-logout flow shared between the sidebar profile-row Log out
// menu item and the settings modal Log out button. Single code path,
// two trigger seats: full revocation (worker zeroise + IDB record delete +
// slice cleartext wipe) followed by navigation to '/'. Distinct from
// the inactivity-watchdog path that may skip the IDB delete depending
// on the user's posture preference — here the user signals
// end-of-session intent so the warm record is removed.
//
// '/' is a full document load, not a router transition: behind the
// zerosignal.ai proxy it belongs to the marketing front project, so the SPA
// has nothing to render there (see src/lib/marketing-links.ts).
export function useLogout(): {
  loggingOut: boolean
  logout: () => Promise<void>
} {
  const session = useSession()
  // Undefined in unit tests that render a consumer outside a <RouterProvider>.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined
  const [loggingOut, setLoggingOut] = useState(false)

  const logout = useCallback(async () => {
    if (loggingOut) return
    setLoggingOut(true)
    // Arm the logout-in-flight latch BEFORE clear() so chat-view's lockNeeded
    // is suppressed across the WHOLE teardown — clear() AND the unload that
    // follows. clear()'s trailing refreshAnyWarm() can reconcile
    // hasAnyWarmRecord back true from other on-disk profiles while publicKey is
    // already null, which would otherwise flash <SessionLockPanel> on /chat
    // before the next document replaces this one.
    //
    // On success the latch is deliberately NEVER disarmed: location.assign()
    // returns long before the document unloads, so disarming after it would
    // reopen exactly the flash window above. It dies with the document. On
    // failure it must be disarmed, or the chat surface freezes in its blank
    // teardown state. See ./logout-transition.ts.
    //
    // The session provider skips its route-gate invalidate while the latch is
    // armed, so a failure must re-run the gate itself: clear() may already
    // have nulled the key, and nothing else guarantees /chat's guard runs
    // again.
    beginLogout()
    try {
      await session.clear()
    } catch (e) {
      endLogout()
      setLoggingOut(false)
      void router?.invalidate()
      throw e
    }
    leaveForMarketing('/')
  }, [loggingOut, session, router])

  return { loggingOut, logout }
}
