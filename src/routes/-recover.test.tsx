import { afterEach, describe, expect, it } from 'vitest'
import { isRedirect } from '@tanstack/react-router'

import { Route as RecoverRoute } from './recover'
import { setSessionRouteGate } from '../auth/route-gate'

// `/recover` must redirect only an actively-authenticated visitor
// (`hasPublicKey`) to `/chat`, before the recovery flow can run coldStart's
// deleteSession against their LIVE session. A warm-but-locked visitor is the
// lost-passkey case the home page's "Lost your passkey?" link targets, so the
// gate must admit them. Exercises the route's `beforeLoad` directly,
// mirroring the `/login` test.
describe('/recover guard', () => {
  const beforeLoad = (RecoverRoute.options as { beforeLoad?: () => void }).beforeLoad

  afterEach(() => {
    setSessionRouteGate({ ready: false, hasPublicKey: false, hasWarmRecord: false })
  })

  it('redirects to /chat when a session is loaded', () => {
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

  it('allows render for a warm-but-locked visitor (lost-passkey path)', () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: true })
    expect(() => beforeLoad!()).not.toThrow()
  })

  it('allows render for a genuinely logged-out visitor', () => {
    setSessionRouteGate({ ready: true, hasPublicKey: false, hasWarmRecord: false })
    expect(() => beforeLoad!()).not.toThrow()
  })

  it('does not bounce before the session gate has resolved', () => {
    setSessionRouteGate({ ready: false, hasPublicKey: false, hasWarmRecord: true })
    expect(() => beforeLoad!()).not.toThrow()
  })
})
