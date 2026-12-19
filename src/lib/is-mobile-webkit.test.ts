import { afterEach, describe, expect, it, vi } from 'vitest'

import { isMobileWebKit } from './is-mobile-webkit.ts'

// Representative user-agent strings.
const IPADOS_26_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const MAC_DESKTOP_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Safari/605.1.15'
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36'

function stubNavigator(userAgent: string, maxTouchPoints: number): void {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints })
}

describe('isMobileWebKit', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('classifies iPadOS 13+ masquerading as Macintosh as mobile', () => {
    // iPad reports a desktop "Macintosh" UA since iPadOS 13; maxTouchPoints is
    // the only reliable tell. This is the primary device the gate must cover.
    stubNavigator(IPADOS_26_UA, 5)
    expect(isMobileWebKit()).toBe(true)
  })

  it('classifies iPhone Safari as mobile', () => {
    stubNavigator(IPHONE_UA, 5)
    expect(isMobileWebKit()).toBe(true)
  })

  it('classifies desktop Safari on a Mac as not mobile', () => {
    // Real desktop Mac reports maxTouchPoints 0 — must keep fp32.
    stubNavigator(MAC_DESKTOP_SAFARI_UA, 0)
    expect(isMobileWebKit()).toBe(false)
  })

  it('classifies desktop Chrome as not mobile', () => {
    stubNavigator(DESKTOP_CHROME_UA, 0)
    expect(isMobileWebKit()).toBe(false)
  })

  it('returns false when navigator is undefined (SSR)', () => {
    vi.stubGlobal('navigator', undefined)
    expect(isMobileWebKit()).toBe(false)
  })
})
