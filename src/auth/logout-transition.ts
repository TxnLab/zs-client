// A module-level latch for "an explicit logout is in flight," shared between
// the logout flow and the chat layout via useSyncExternalStore.
//
// Why a module singleton rather than component state: the explicit-logout flash
// window spans `session.clear()` AND the full-page load to '/' that follows
// (useLogout runs them in sequence). During that window clear()'s
// trailing refreshAnyWarm() can reconcile `hasAnyWarmRecord` back true from
// OTHER profiles' on-disk records while `publicKey` is already null — so
// chat-view's `lockNeeded` (ready && hasWarmRecord && !publicKey) trips and
// flashes <SessionLockPanel> on /chat before the next document lands. The setter
// (useLogout, in auth/) and the reader (chat-view, in chat/) live in different
// components, so a shared module latch — not local state — is the only way to
// suppress the panel across the whole teardown. Mirrors the shape of
// chat/session-lock-reveal-latch.ts.
//
// Scope: explicit logout only. The inactivity-watchdog 'lock' posture's panel
// is a legitimate resting state and must NOT be suppressed, so the watchdog
// path deliberately never arms this latch. Module scope (not sessionStorage)
// is intentional: the latch must not survive a full reload.

let loggingOut = false
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

// Arm at the start of useLogout, before session.clear() runs, so the panel
// stays suppressed across clear() + the unload that follows.
export function beginLogout(): void {
  if (loggingOut) return
  loggingOut = true
  emit()
}

// Disarm when the logout flow fails. MUST run on every failure path — a stuck
// latch would freeze the chat surface in its blank teardown state. The success
// path never calls it: it ends in a document unload, which takes the latch
// with it, and disarming before the unload would reopen the flash window.
export function endLogout(): void {
  if (!loggingOut) return
  loggingOut = false
  emit()
}

export function getLogoutInFlight(): boolean {
  return loggingOut
}

export function subscribeLogout(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
