import { afterEach, describe, expect, it } from 'vitest'

import { routeGateMayRevalidate, setRecoveryInFlight } from './route-gate'
import { beginLogout, endLogout } from './logout-transition'
import { armReveal, disarmReveal } from '../chat/session-lock-reveal-latch'

// The SessionProvider calls router.invalidate() only when this says so. Each
// latch marks an operation that flips `publicKey` mid-flight and must not be
// re-routed: re-running /chat's guard during logout paints the /login card
// until the document unloads; during recovery it remounts /recover and orphans
// the move; during the unlock reveal it tears the overlay down.
describe('routeGateMayRevalidate', () => {
  afterEach(() => {
    setRecoveryInFlight(false)
    disarmReveal()
    endLogout()
  })

  it('allows the re-run when nothing is in flight', () => {
    expect(routeGateMayRevalidate()).toBe(true)
  })

  it.each([
    ['an explicit logout', () => beginLogout()],
    ['an account move', () => setRecoveryInFlight(true)],
    ['an unlock reveal', () => armReveal()],
  ])('holds it during %s', (_label, arm) => {
    arm()
    expect(routeGateMayRevalidate()).toBe(false)
  })

  it('allows it again once a failed logout disarms the latch', () => {
    beginLogout()
    endLogout()
    expect(routeGateMayRevalidate()).toBe(true)
  })
})
