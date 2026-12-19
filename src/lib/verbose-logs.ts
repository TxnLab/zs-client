// Single source of truth for "should the chatty, per-event zs console
// traces print?" — the per-pick relay routing line (`[zs/relay]`) and the
// per-node catalog breakdown (`[zs/catalog]   op …`).
//
// These debug-tier traces are diagnostic gold when you're chasing a relay or
// catalog problem, but at cold start under privacy mode they dwarf the real
// signal: discovering a 9-node fleet through relays emits ~200 lines (every
// `/details` probe picks a relay, then ROTATES through more on each
// `relay_upstream_unreachable`), while the actual transaction it precedes —
// reserve → open → settle — is ~15. Off by default so the default console is
// the deduped `[zs/catalog]` info header plus every `console.warn` (real
// probe/relay failures), which stay unconditional.
//
// Gating shape mirrors `diagnosticsEnabled()` (`src/diagnostics/enabled.ts`):
// the env var lights it up in ANY build, production included, so it can be flipped on to diagnose a live fleet, plus a
// dev-only URL opt-in for a local `pnpm dev` session. Deliberately NOT
// `import.meta.env.DEV`-gated at the env-var tier: the whole point is to read the detail on a deployed
// build when something looks wrong.
export function verboseLogsEnabled(): boolean {
  // Build-time / persistent opt-in — works in any bundle.
  if (import.meta.env.VITE_ZS_VERBOSE_LOGS === '1') return true
  // Per-load dev opt-in: `?verboseLogs=1`. The `import.meta.env.DEV` literal
  // preserves the production-build dead-code-elimination path.
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    return new URLSearchParams(window.location.search).get('verboseLogs') === '1'
  }
  return false
}
