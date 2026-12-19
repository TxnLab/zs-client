import { getRevealActive } from '../chat/session-lock-reveal-latch'
import { getLogoutInFlight } from './logout-transition'

// Module-level signal that <SessionProvider> mirrors session readiness +
// publicKey state into. `beforeLoad` on guarded routes reads it
// synchronously to decide whether to redirect to /login. The provider
// pairs each update with a router.invalidate() so the gate re-evaluates
// once the async init effect resolves.

export interface SessionRouteGate {
  ready: boolean
  hasPublicKey: boolean
  hasWarmRecord: boolean
}

let current: SessionRouteGate = {
  ready: false,
  hasPublicKey: false,
  hasWarmRecord: false,
}

export function getSessionRouteGate(): SessionRouteGate {
  return current
}

export function setSessionRouteGate(next: SessionRouteGate): void {
  current = next
}

// Marks an in-progress account move on `/recover` OR `/migrate`. Once the user
// commits, coldStart() mints the new PRIMARY rootKey and flips `hasPublicKey` —
// which would (a) trip the route's authenticated-bounce in beforeLoad and (b)
// cause the provider's router.invalidate() to remount the route, orphaning the
// in-flight flow's UI (and the aux key under it). Both routes and the
// SessionProvider's HydrationGate consult this flag to stand down for the
// duration of the move. Lives here (not in a route module) because the
// SessionProvider also reads it, and a module-level flag in a route file is
// unreliable: TanStack Start code-splits routes, so beforeLoad and the
// component land in separate chunks. Set/cleared by the shared
// `useAccountMove` engine; see src/migration/use-account-move.ts.
let recoveryInFlight = false

export function isRecoveryInFlight(): boolean {
  return recoveryInFlight
}

export function setRecoveryInFlight(value: boolean): void {
  recoveryInFlight = value
}

/**
 * Shared `beforeLoad` guard for the logged-out account-move routes
 * (`/recover`, `/migrate`). The move is a logged-out operation: only an
 * actively-authenticated visitor (rootKey loaded) must be bounced, because
 * running the flow would have coldStart's deleteSession clobber their LIVE
 * session. A warm-but-locked visitor (`hasWarmRecord && !hasPublicKey`) is the
 * lost-passkey / signed-out case the entry points target, so it's admitted.
 *
 * `isRecoveryInFlight()` exempts the in-progress flow: after commit, coldStart
 * makes the user authenticated and the provider's invalidate() re-runs this
 * guard; without the exemption the redirect would fire mid-move (and the
 * unmount would wipe the aux key). The marker is cleared here on any
 * logged-out evaluation (a genuine fresh entry always sees `hasPublicKey`
 * false), so a later already-authenticated visitor is still bounced. Returns a
 * redirect target string when the visitor should be bounced, else null — the
 * route throws `redirect({ to })`.
 */
export function accountMoveRedirectTarget(): '/chat' | null {
  const gate = getSessionRouteGate()
  if (!gate.hasPublicKey) {
    setRecoveryInFlight(false)
  }
  if (gate.ready && gate.hasPublicKey && !isRecoveryInFlight()) {
    return '/chat'
  }
  return null
}

/**
 * Whether the SessionProvider may re-run the route gate (`router.invalidate()`)
 * after a session transition. Three in-flight operations flip `publicKey` but
 * must not be re-routed mid-flight — see the provider's call site for each
 * one's failure mode. Lives here, not inline in the provider, because the
 * provider cannot be mounted under jsdom with a live session, so this is the
 * only form in which the exemptions can be tested.
 */
export function routeGateMayRevalidate(): boolean {
  return !isRecoveryInFlight() && !getRevealActive() && !getLogoutInFlight()
}
