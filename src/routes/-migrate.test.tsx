import { afterEach, describe, expect, it } from 'vitest'
import { isRedirect } from '@tanstack/react-router'

import { Route as MigrateRoute } from './migrate'
import { setSessionRouteGate, setRecoveryInFlight } from '../auth/route-gate'

// `/migrate` shares the logged-out account-move guard with `/recover`: an
// actively-authenticated visitor (`hasPublicKey`) is bounced to `/chat` before
// the flow's coldStart can clobber their live session, UNLESS a move is already
// in flight (the in-flight exemption keeps the mid-move coldStart from
// redirecting the user off their own journey).
describe('/migrate guard', () => {
  const beforeLoad = (MigrateRoute.options as { beforeLoad?: () => void }).beforeLoad

  afterEach(() => {
    setSessionRouteGate({ ready: false, hasPublicKey: false, hasWarmRecord: false })
    setRecoveryInFlight(false)
  })

  it('redirects to /chat when an authenticated session is loaded', () => {
    setSessionRouteGate({ ready: true, hasPublicKey: true, hasWarmRecord: true })
    let thrown: unknown
    try {
      beforeLoad!()
    } catch (e) {
      thrown = e
    }
    expect(isRedirect(thrown)).toBe(true)
    expect((thrown as { options: { to?: string } }).options.to).toBe('/chat')
  })

  it('admits an authenticated visitor while a move is in flight (mid-flow coldStart)', () => {
    setRecoveryInFlight(true)
    setSessionRouteGate({ ready: true, hasPublicKey: true, hasWarmRecord: true })
    expect(() => beforeLoad!()).not.toThrow()
  })

  it('admits a logged-out visitor (the post-signout /migrate entry)', () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: false })
    expect(() => beforeLoad!()).not.toThrow()
  })

  it('does not bounce before the session gate has resolved', () => {
    setSessionRouteGate({ ready: false, hasPublicKey: true, hasWarmRecord: true })
    expect(() => beforeLoad!()).not.toThrow()
  })
})
