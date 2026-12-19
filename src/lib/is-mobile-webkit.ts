// Single source of truth for "is this a touch-capable WebKit (iOS/iPadOS)
// browser?" — used to gate the document-RAG embedder upgrade.
//
// Why this exists: rung-2 document RAG upgrades the shared embedder to
// WebGPU + fp32 before embedding attached-doc chunks (see
// `src/rag/apply-retrieval.ts`). On iOS/iPadOS WebKit that fp32 model load +
// embed blows the content-process memory ceiling and the tab (or the whole
// device) is killed — the in-memory vault dies with it and the user is bounced
// to the passkey unlock. Desktop Chromium never reproduces it (mature WebGPU +
// ample memory). The fix keeps semantic retrieval on mobile but stays on the
// existing q8 WASM embedder, so this predicate decides where the upgrade is
// suppressed.
//
// MAIN-THREAD ONLY. The iPad-as-Mac case reads `navigator.maxTouchPoints`,
// which is on the main-thread `Navigator` but NOT on a Web Worker's
// `WorkerNavigator`. That's the deciding reason this gate lives at the listener
// call site rather than inside the embedder worker's WebGPU-eligibility check.
//
// Detection notes:
//   - iPhone/iPod report their own UA tokens.
//   - iPadOS 13+ Safari reports a *desktop* "Macintosh" UA, so a naive
//     `/iPhone|iPad/` test misclassifies the iPad as desktop. We recover it via
//     `Macintosh` + `maxTouchPoints > 1` (a real desktop Mac reports 0), which
//     is also what keeps genuine desktop Safari on fp32.
//   - Every iOS/iPadOS browser is WebKit under the hood, so matching these UAs
//     inherently scopes the gate to touch-capable WebKit — no separate engine
//     sniff needed. Non-WebKit mobile (Android Chrome) is unaffected by the iOS
//     crash and intentionally keeps upgrading.
//
// Not reusing `isApplePlatform()` (src/auth/passkey-managers.ts): it returns
// true for desktop macOS, which would wrongly downgrade real desktop Safari.
// This predicate is deliberately touch-scoped.
export function isMobileWebKit(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/iPhone|iPod/.test(ua)) return true
  if (/iPad/.test(ua)) return true
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return true
  return false
}
