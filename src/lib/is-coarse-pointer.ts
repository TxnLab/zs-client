// Single source of truth for "does this device's primary input imply a soft
// keyboard?" — used to gate Enter-to-send in the chat composers (main
// composer, inline message edit, lightbox image-edit prompt).
//
// Why this exists: on a phone the send button is a trivial thumb-tap away, so
// Enter-to-send is pure downside — it steals the newline key from users who
// have no Shift+Enter. On coarse-pointer devices the composers let Enter fall
// through to the browser default (insert a newline) and submission is
// button-only; keyboard devices keep Enter-to-send with Shift+Enter for
// newlines.
//
// Detection notes:
//   - `(pointer: coarse)` reports the PRIMARY pointer, so phones/tablets match
//     while touch-screen laptops (primary pointer = trackpad/mouse) stay fine
//     and keep Enter-to-send.
//   - An iPad with a hardware keyboard still reports coarse and loses
//     Enter-to-send — accepted edge case; those users tap Send.
//   - Not reusing the viewport-width hooks (src/hooks/use-mobile.ts): a
//     narrow desktop window has a hardware keyboard and a wide tablet has a
//     soft one, so width is the wrong proxy for this gate.
//
// Deliberately NOT a hook: the Enter-gating call sites consult it inside
// keydown handlers, so per-event evaluation needs no MQL change listener,
// keeps their useCallback dependency arrays unchanged, and tracks convertible
// dock/undock for free. Those call sites keep the check behind the
// `key === 'Enter'` test so it doesn't run per keystroke; browsers dedupe
// MediaQueryList objects, so the call is cheap anyway.
//
// Some consumers DO read it during render, because they have to decide what to
// render rather than what a keypress means: the arrival-source hook behind
// /login's notice (src/auth/use-arrival-source.ts), the badge-detail popup
// (src/components/ui/detail-popup.tsx) and the model picker's dialog body. The
// last two ask a related but distinct question — "is there a hover to hang an
// affordance off" — and settle for the primary pointer as the answer, which
// leaves a touchscreen laptop on its hover affordances; detail-popup.tsx's
// header says why that is the trade worth making.
//
// Without a listener a render-time read re-evaluates only when that component
// re-renders, so an iPad docked mid-render keeps the notice until something else
// re-renders the card. Accepted: the notice is a hint, not a gate, and adding an
// MQL subscription for it would put a listener on every Enter keystroke's code
// path too.
export function isCoarsePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(pointer: coarse)').matches
}
