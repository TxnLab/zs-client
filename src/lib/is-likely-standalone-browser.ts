import { isMobileWebKit } from './is-mobile-webkit.ts'

// Single source of truth for "is this a real browser rather than an app's
// embedded WebView?" — used ONLY to suppress advice that names an in-app
// browser's "Open in browser" control.
//
// The name encodes the direction, and the direction is the whole design. We
// identify real browsers in order to WITHHOLD a sentence; we never identify
// WebViews in order to produce one. The error and the arrival tag stay the only
// triggers, so a wrong answer here costs a locked-out user one sentence and can
// never invent a steer, never gate a ceremony, and never stand between anyone
// and the passkey buttons. That is what lets a UA read live in front of the only
// entrance to the product at all. UA detection is rejected as a trigger;
// the ban was narrowed to allow it here.
//
// Why this exists: the iOS hint and the /login arrival notice both name the host
// app's ⋮ → Open in browser action, which does not exist in Safari or Chrome. A
// genuine canceller in real Safari was being told to do something impossible,
// and no wording fixes unfollowable advice.
//
// Detection notes. The two WebView agents are captures from device 2026-09-15
// (X's WebView on both platforms, via /debug opened from a timeline
// post):
//   - iOS: a bare WKWebView omits `Safari/`; Safari, CriOS, FxiOS and EdgiOS all
//     carry it. Structural, not a vendor list — the app-name tokens the captures
//     also carry (`Twitter for iPhone/`) are exactly the enumeration that rots as
//     new apps appear, and are deliberately unused.
//   - iOS, third case: a Home-Screen web app is ALSO chrome-less WebKit and its
//     agent is shaped exactly like a WKWebView's — no `Version/`, no `Safari/`.
//     We ship that launch mode on purpose (`apple-mobile-web-app-capable` in
//     __root.tsx, `"display": "standalone"` in site.webmanifest), passkeys work
//     there, and it has no browser chrome at all, so the ⋮ the sentence names is
//     the one thing it certainly does not have. The agent cannot separate the two
//     — only `navigator.standalone` can, and it is checked first for that reason.
//     Not `display-mode: standalone`: a chrome-less in-app browser can report
//     that, which would lose the steer exactly where it is true.
//   - Android: `Safari/` is useless — the Chromium WebView carries
//     `Mobile Safari/537.36` just as Chrome does. `; wv)` is the tell there, and
//     real Chrome never carries it. An installed Android web app (WebAPK / TWA)
//     runs on Chrome's own agent with no `wv`, so it needs no third case.
//   - Bad direction, bounded: a WebView whose host injects `Safari/` loses the
//     hint and falls back to the plain label plus the raw error line. Google's
//     iOS app is the known counterexample — GSA's agent ends `Safari/604.1` — so
//     this is a real cost, not a hypothetical one; X and the well-known
//     Facebook/Instagram shapes omit the token.
//
// Reuses isMobileWebKit() rather than re-sniffing iOS: it already recovers
// iPadOS 13+'s desktop "Macintosh" UA via maxTouchPoints, and an iPad WKWebView
// omits `Safari/` exactly as an iPhone one does. That inherits its MAIN-THREAD
// ONLY constraint, which costs nothing — both callers render on the main thread.
//
// Anything that is neither reaches the final `true`: desktop is never an in-app
// case, and both callers already gate on mobile WebKit / a coarse pointer before
// consulting this.
//
// SSR returns false — "do not suppress". Absent evidence must never withhold
// advice, and the direction is inert in practice: shouldSuggestBrowserHandoff
// sits behind isMobileWebKit() and useArrivalSource behind isCoarsePointer(),
// both false without a navigator or a window.
export function isLikelyStandaloneBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (isMobileWebKit()) {
    // Non-standard and iOS-only, which is why it is read through a cast: true
    // only for a Home-Screen launch, undefined inside a WKWebView.
    if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true
    return /\bSafari\//.test(ua)
  }
  if (/Android/.test(ua)) return !/;\s*wv\)/.test(ua)
  return true
}
