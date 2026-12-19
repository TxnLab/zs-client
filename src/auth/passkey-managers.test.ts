/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isApplePlatform, isWindowsPlatform, suggestedPrfManagers } from './passkey-managers'

// Drive detection by stubbing navigator. We only set the fields the helper
// reads (userAgentData.platform, platform, userAgent); jsdom's real navigator
// is restored by unstubAllGlobals after each case.
function stubNavigator(nav: {
  userAgentData?: { platform?: string }
  platform?: string
  userAgent?: string
}) {
  vi.stubGlobal('navigator', nav)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('isApplePlatform / suggestedPrfManagers', () => {
  it('detects macOS via userAgentData.platform (Chromium signal)', () => {
    stubNavigator({ userAgentData: { platform: 'macOS' }, userAgent: '' })
    expect(isApplePlatform()).toBe(true)
    expect(suggestedPrfManagers()).toBe('iCloud Keychain or 1Password')
  })

  it('detects iOS Safari via the UA string (no userAgentData)', () => {
    stubNavigator({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    })
    expect(isApplePlatform()).toBe(true)
    expect(suggestedPrfManagers()).toBe('iCloud Keychain or 1Password')
  })

  it('treats Android as non-Apple → Google Password Manager', () => {
    stubNavigator({
      userAgentData: { platform: 'Android' },
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 6) AppleWebKit/537.36',
    })
    expect(isApplePlatform()).toBe(false)
    expect(suggestedPrfManagers()).toBe('Google Password Manager or 1Password')
  })

  it('detects Windows via userAgentData.platform → Windows Hello', () => {
    stubNavigator({
      userAgentData: { platform: 'Windows' },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    })
    expect(isApplePlatform()).toBe(false)
    expect(isWindowsPlatform()).toBe(true)
    expect(suggestedPrfManagers()).toBe('Windows Hello, Google Password Manager, or 1Password')
  })

  it('detects Windows via the UA string (no userAgentData) → Windows Hello', () => {
    stubNavigator({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    })
    expect(isWindowsPlatform()).toBe(true)
    expect(suggestedPrfManagers()).toBe('Windows Hello, Google Password Manager, or 1Password')
  })

  it('defaults to the non-Apple, non-Windows suggestion when navigator is absent (SSR)', () => {
    vi.stubGlobal('navigator', undefined)
    expect(isApplePlatform()).toBe(false)
    expect(isWindowsPlatform()).toBe(false)
    expect(suggestedPrfManagers()).toBe('Google Password Manager or 1Password')
  })
})
