// Is the user-facing diagnostics surface in this build: the local capture
// buffer, the "Help us debug" report a user may choose to send, and its
// route, sidebar entry, settings toggle and shortcut? The app keeps no logs
// anywhere else, so a report the user opts into is the only way an issue
// reaches us with context.
//
// Separate from the developer controls in the devtools panel
// (`src/chat/dev/dev-panel.tsx`), which no production bundle carries. This one
// is a production feature.
//
//   1. `VITE_ZS_DIAGNOSTICS=1` at build time, which production sets. It is
//      read live rather than as a literal, so the code ships in every build
//      and the variable is the gate. It also turns on sourcemaps
//      (`vite.config.ts`), so a reported stack trace symbolicates.
//   2. `pnpm dev` with `?diagnostics=1`, to work on the surface locally.
export function diagnosticsEnabled(): boolean {
  if (import.meta.env.VITE_ZS_DIAGNOSTICS === '1') return true
  // Dev build with the URL opt-in.
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    return new URLSearchParams(window.location.search).get('diagnostics') === '1'
  }
  return false
}
