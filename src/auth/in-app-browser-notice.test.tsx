/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

import { InAppBrowserNotice } from './in-app-browser-notice.tsx'
import { useArrivalSource } from './use-arrival-source.ts'
import { setMatchMediaCoarsePointer } from '../test/use-mobile.ts'

// The hook suppresses the band in a real browser, so jsdom's own agent — which
// is neither iOS nor Android and therefore reads as standalone — would resolve
// every case to null. The default here is the captured iOS WebView, the context
// the band exists for; cases that want a real browser stub over it.
const IOS_WEBVIEW_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6_2 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/23G90 Twitter for iPhone/12.25'
const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const ANDROID_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 6 Build/CP1A.260405.005; wv) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/151.0.7922.199 Mobile Safari/537.36 ' +
  'TwitterAndroid/12.25.0-prod.01 (3122500001-r-01) Pixel+6/16 ' +
  '(Google;Pixel+6;google;oriole;0;;1;2015)'
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 16; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/151.0.7922.199 Mobile Safari/537.36'

// Note for whoever adds the first test that CLICKS Copy link here: these stubs
// replace navigator wholesale, so navigator.clipboard is gone and the click will
// throw rather than fail an assertion. Spread what you need back in.
function stubUserAgent(userAgent: string): void {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5 })
}

beforeEach(() => {
  sessionStorage.clear()
  setMatchMediaCoarsePointer(true)
  stubUserAgent(IOS_WEBVIEW_UA)
})

afterEach(() => {
  vi.unstubAllGlobals()
  setMatchMediaCoarsePointer(false)
  sessionStorage.clear()
})

// Renders what the hook resolved on its very first pass, with no effects run.
function Probe() {
  const { source } = useArrivalSource()
  return <>{source ?? 'none'}</>
}

describe('useArrivalSource first render', () => {
  // The stash is written before the router is built, so the value must be in
  // the FIRST commit. Read it in an effect instead and /login paints the card
  // without the band, then shoves the buttons down a frame later — which act()
  // in the route test would flush away before any assertion could see it.
  it('resolves the stash in the first render, not after mount', () => {
    sessionStorage.setItem('hayai:arrival-src', 'x')
    expect(renderToStaticMarkup(<Probe />)).toBe('x')
  })

  it('resolves to nothing when there is no stash', () => {
    expect(renderToStaticMarkup(<Probe />)).toBe('none')
  })

  it('resolves to nothing on a fine pointer even with a stash', () => {
    // Desktop arrivals from the same link see nothing: their browser is fine.
    sessionStorage.setItem('hayai:arrival-src', 'x')
    setMatchMediaCoarsePointer(false)
    expect(renderToStaticMarkup(<Probe />)).toBe('none')
  })

  it('resolves to nothing for an unrecognised stashed value', () => {
    sessionStorage.setItem('hayai:arrival-src', 'bogus')
    expect(renderToStaticMarkup(<Probe />)).toBe('none')
  })

  // The tag proves a link we posted was opened in THIS tab, not that the tab is
  // a WebView. Paste one into Safari and the band would tell a user whose
  // passkeys work to go find a ⋮ menu that does not exist there.
  it('resolves to nothing in real iOS Safari, stash and coarse pointer notwithstanding', () => {
    sessionStorage.setItem('hayai:arrival-src', 'x')
    stubUserAgent(IOS_SAFARI_UA)
    expect(renderToStaticMarkup(<Probe />)).toBe('none')
  })

  it('resolves to nothing in Android Chrome', () => {
    sessionStorage.setItem('hayai:arrival-src', 'x')
    stubUserAgent(ANDROID_CHROME_UA)
    expect(renderToStaticMarkup(<Probe />)).toBe('none')
  })

  it('still resolves in an Android WebView, where Safari/ is no help', () => {
    // Android's Chromium WebView carries `Mobile Safari/537.36` exactly as
    // Chrome does; `; wv)` is what separates them. Pinned here and not only in
    // the predicate's own file because this hook is where getting it wrong
    // silently costs the band on the platform it works best on.
    sessionStorage.setItem('hayai:arrival-src', 'x')
    stubUserAgent(ANDROID_WEBVIEW_UA)
    expect(renderToStaticMarkup(<Probe />)).toBe('x')
  })
})

describe('<InAppBrowserNotice>', () => {
  it('names the source and its Open in browser action', () => {
    const html = renderToStaticMarkup(<InAppBrowserNotice source="x" onDismiss={() => {}} />)
    expect(html).toContain('built-in browser')
    expect(html).toContain('Open in browser')
    expect(html).toContain('Copy link')
  })

  it('compacts to the remedy alone, giving up its Copy link', () => {
    // The stacked rule: the tile below carries the one Copy link, next to the
    // failure the user just hit, and the band keeps the ⋮ instruction. Each
    // appears exactly once on screen.
    const html = renderToStaticMarkup(
      <InAppBrowserNotice source="x" compact onDismiss={() => {}} />,
    )
    expect(html).toContain('Open in browser')
    expect(html).not.toContain('Copy link')
  })

  it('carries no destructive ink in either density', () => {
    // It must never be mistakable for a failure — it is advisory, and it fires
    // before anything has gone wrong.
    for (const compact of [false, true]) {
      const html = renderToStaticMarkup(
        <InAppBrowserNotice source="x" compact={compact} onDismiss={() => {}} />,
      )
      // text-destructive, not just "destructive": the Button base carries
      // aria-invalid:*-destructive classes that never paint here.
      expect(html).not.toContain('text-destructive')
      expect(html).not.toContain('role="alert"')
    }
  })
})
