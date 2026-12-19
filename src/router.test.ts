/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getRouter } from './router.tsx'

// The one line that wires arrival capture into the app. Without this test,
// deleting it leaves every arrival-source unit test green while the feature is
// entirely dead — no stash, and no STRIP, so the tag rides through Copy link
// and every share forever.
describe('getRouter — arrival capture wiring', () => {
  beforeEach(() => {
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
  })

  it('captures before the router snapshots the location', () => {
    // The ordering IS the design: createBrowserHistory reads window.location
    // once at construction and patches replaceState thereafter. Run capture
    // after it and the router's own location keeps the tag while the address
    // bar loses it.
    window.history.replaceState(null, '', '/login#src=x')
    const router = getRouter()
    expect(router.latestLocation.hash).toBe('')
    expect(router.latestLocation.pathname).toBe('/login')
  })

  it('captures and strips the arrival tag while building the router', () => {
    window.history.replaceState(null, '', '/login#src=x')
    getRouter()
    expect(sessionStorage.getItem('hayai:arrival-src')).toBe('x')
    expect(window.location.hash).toBe('')
  })
})
