/**
 * Pre-warm the `./crypto` chunk so no network fetch sits between a user
 * gesture and a WebAuthn ceremony.
 *
 * Why this exists: `coldStart()`, `warmStart()`, and
 * `loadAuxiliaryFromCredential()` each `await import('./crypto')` immediately
 * before calling `authenticate()`. `crypto.ts` carries
 * @algorandfoundation/xhd-wallet-api + @scure/bip39, so Vite emits it as its
 * own chunk and on a cold visit that await is a real network round trip
 * sitting between the tap and `navigator.credentials.get()`. Two consequences,
 * both consistent with the observed `NotAllowedError` on Chrome for iOS while
 * Safari on the same device succeeds:
 *
 *   1. Sign-in / unlock: the assertion no longer runs in the gesture's task.
 *      Safari dropped the WebAuthn user-gesture requirement in iOS 17.4, but
 *      every third-party iOS browser is WKWebView-hosted — a stricter context
 *      that can still refuse an un-gestured ceremony.
 *   2. Account creation: the fetch lands *between* two ceremonies —
 *      `register()`'s create() and coldStart()'s scoped assert() — widening
 *      the gap the second one has to survive.
 *
 * Preloading does not make that second ceremony gestured (only a second tap
 * does, deliberately not attempted here); it removes the network from the
 * critical window so the gap is as narrow as it can be without a UX change.
 *
 * Unlike the auto-mode router pre-warm this is cheap — one JS chunk, no
 * worker, no ~25 MB model — so it does not repeat the rejected main-thread
 * router preload that saturated the unlock window (see
 * src/router/lifecycle.ts). Same fire-and-forget shape as `ensureRouterWarm`.
 *
 * Idempotent: the module registry caches the import, so repeat calls after
 * the first are free.
 */
export function preloadSessionCrypto(): void {
  void import('./crypto').catch(() => {
    // Swallow. This is a prefetch, not the load-bearing import — the real
    // `await import('./crypto')` at each ceremony call site re-imports and
    // will surface any genuine module-load failure there, attributed to the
    // operation the user actually started. A rejected prefetch must never
    // reach React state or become an unhandled rejection.
  })
}
