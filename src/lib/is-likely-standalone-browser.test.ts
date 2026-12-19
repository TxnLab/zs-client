import { afterEach, describe, expect, it, vi } from 'vitest'

import { isLikelyStandaloneBrowser } from './is-likely-standalone-browser.ts'

// The two WebView strings are verbatim device captures
// (/debug opened from an X timeline post on each platform). They are
// the evidence the suppressor was adopted on, so they are pinned as-is rather
// than trimmed to the tokens under test — a future capture that disagrees should
// fail here first.
const IOS_X_WEBVIEW_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/23G90 Twitter for iPhone/12.25'
const ANDROID_X_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 6 Build/CP1A.260405.005; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/151.0.7922.199 Mobile Safari/537.36 ' +
  'TwitterAndroid/12.25.0-prod.01 (3122500001-r-01) Pixel+6/16 ' +
  '(Google;Pixel+6;google;oriole;0;;1;2015)'

// A Home-Screen web app: chrome-less WebKit whose agent is shaped exactly like a
// WKWebView's. The agent alone cannot tell it from the capture above.
const IOS_HOME_SCREEN_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148'

// Real browsers, in the shapes each vendor publishes. Not captures.
const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const IOS_CHROME_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'
const IOS_FIREFOX_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15'
const IOS_EDGE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) EdgiOS/131.0.2903.87 Version/18.0 Mobile/15E148 Safari/604.1'
const IPADOS_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/26.0 Safari/605.1.15'
// iPadOS 13+ reports the desktop "Macintosh" UA in a WKWebView too, so the
// Safari-token rule has to carry the iPad case that maxTouchPoints recovers.
const IPADOS_WEBVIEW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148'
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/151.0.7922.199 Mobile Safari/537.36'
const ANDROID_FIREFOX_UA = 'Mozilla/5.0 (Android 16; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0'
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36'

function stubNavigator(userAgent: string, maxTouchPoints: number, standalone?: boolean): void {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints, standalone })
}

describe('isLikelyStandaloneBrowser', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('iOS / iPadOS — the missing Safari token', () => {
    it('classifies the captured X WebView as not standalone', () => {
      stubNavigator(IOS_X_WEBVIEW_UA, 5)
      expect(isLikelyStandaloneBrowser()).toBe(false)
    })

    it('classifies an iPad WebView on the Macintosh UA as not standalone', () => {
      // maxTouchPoints is what makes this mobile WebKit at all; without it the
      // desktop branch would wrongly call an iPad WebView a real browser.
      stubNavigator(IPADOS_WEBVIEW_UA, 5)
      expect(isLikelyStandaloneBrowser()).toBe(false)
    })

    it('classifies a Home-Screen web app as standalone on navigator.standalone', () => {
      // We ship this launch mode (apple-mobile-web-app-capable, and the
      // manifest's "display": "standalone"), passkeys work in it, and it has no
      // browser chrome at all — so the ⋮ the sentence names is the one control
      // it certainly does not have. Nothing in the agent separates it from a
      // WKWebView, which is why the flag is checked before the token.
      stubNavigator(IOS_HOME_SCREEN_UA, 5, true)
      expect(isLikelyStandaloneBrowser()).toBe(true)
    })

    it('classifies the same agent without the flag as not standalone', () => {
      // The discriminator is the flag and only the flag: byte-identical agent,
      // opposite verdict. A WKWebView leaves navigator.standalone undefined.
      stubNavigator(IOS_HOME_SCREEN_UA, 5, undefined)
      expect(isLikelyStandaloneBrowser()).toBe(false)
      stubNavigator(IOS_HOME_SCREEN_UA, 5, false)
      expect(isLikelyStandaloneBrowser()).toBe(false)
    })

    it.each([
      ['Safari', IOS_SAFARI_UA],
      ['Chrome (CriOS)', IOS_CHROME_UA],
      ['Firefox (FxiOS)', IOS_FIREFOX_UA],
      ['Edge (EdgiOS)', IOS_EDGE_UA],
      ['iPadOS Safari', IPADOS_SAFARI_UA],
    ])('classifies iOS %s as standalone', (_name, ua) => {
      stubNavigator(ua, 5)
      expect(isLikelyStandaloneBrowser()).toBe(true)
    })
  })

  describe('Android — the wv token', () => {
    it('classifies the captured X WebView as not standalone', () => {
      stubNavigator(ANDROID_X_WEBVIEW_UA, 5)
      expect(isLikelyStandaloneBrowser()).toBe(false)
    })

    it('does not key on Safari/ there, which the WebView also carries', () => {
      // The reason the two platforms need different tokens rather than one: the
      // Chromium WebView's UA ends "Mobile Safari/537.36" exactly as Chrome's
      // does, so the iOS rule applied to Android would suppress everywhere.
      expect(ANDROID_X_WEBVIEW_UA).toContain('Safari/')
      stubNavigator(ANDROID_X_WEBVIEW_UA, 5)
      expect(isLikelyStandaloneBrowser()).toBe(false)
    })

    it('keys on the structural ; wv) marker, not a bare wv substring', () => {
      // Chromium closes the platform block with "; wv)" and nothing else does.
      // A loose /wv/ would take any UA whose build id or model happens to carry
      // those two letters and suppress the notice on a real Chrome — a silent
      // loss on the platform whose reactive steer is the definitive one.
      const buildIdWithWv = ANDROID_CHROME_UA.replace('Pixel 6)', 'Pixel 6 Build/BPwv.250101.001)')
      expect(buildIdWithWv).toContain('wv')
      stubNavigator(buildIdWithWv, 5)
      expect(isLikelyStandaloneBrowser()).toBe(true)
    })

    it.each([
      ['Chrome', ANDROID_CHROME_UA],
      ['Firefox', ANDROID_FIREFOX_UA],
    ])('classifies Android %s as standalone', (_name, ua) => {
      stubNavigator(ua, 5)
      expect(isLikelyStandaloneBrowser()).toBe(true)
    })
  })

  it('classifies desktop as standalone', () => {
    // Desktop is never an in-app case, and neither caller reaches this on a
    // desktop anyway — the default has to be "do not suppress" regardless.
    stubNavigator(DESKTOP_CHROME_UA, 0)
    expect(isLikelyStandaloneBrowser()).toBe(true)
  })

  it('returns false when navigator is undefined (SSR)', () => {
    // False means "do not suppress": absent evidence must never withhold advice.
    vi.stubGlobal('navigator', undefined)
    expect(isLikelyStandaloneBrowser()).toBe(false)
  })

  it('never keys on the host app token', () => {
    // The vendor list we rejected. Both
    // captures carry an explicit app name; strip it and the structural verdict
    // must not move, or the enumeration has crept back in.
    stubNavigator(IOS_X_WEBVIEW_UA.replace(' Twitter for iPhone/12.25', ''), 5)
    expect(isLikelyStandaloneBrowser()).toBe(false)
    stubNavigator(ANDROID_X_WEBVIEW_UA.replace(/ TwitterAndroid\/.*$/, ''), 5)
    expect(isLikelyStandaloneBrowser()).toBe(false)
  })
})
