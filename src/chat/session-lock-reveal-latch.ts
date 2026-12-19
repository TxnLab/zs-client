// A module-level latch for "an unlock reveal is in flight," shared between the
// lock panel and the chat layout via useSyncExternalStore.
//
// Why a module singleton rather than component state: unlocking flips
// `session.publicKey` non-null, which makes the SessionProvider re-run the
// route gate and call `router.invalidate()`. In practice that REMOUNTS
// <ChatViewLayout>, so any useState there is reset to its initializer mid-
// ceremony — tearing the overlay down before its blur-dissolve can play. A
// latch outside React's tree survives that remount; the remounted layout reads
// it and keeps the overlay mounted, and the freshly-mounted panel resumes in
// the exit phase (it sees publicKey already set). Module scope (not
// sessionStorage) is deliberate: the latch must NOT survive a full reload.

let revealActive = false
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

// Arm at unlock-click time — before warmStart resolves — so the overlay
// persists across the publicKey flip / layout remount that follows.
export function armReveal(): void {
  if (revealActive) return
  revealActive = true
  emit()
}

// Disarm when the exit completes (or on error / reduced-motion hard-swap),
// letting the overlay unmount once the session is no longer locked.
export function disarmReveal(): void {
  if (!revealActive) return
  revealActive = false
  emit()
}

export function getRevealActive(): boolean {
  return revealActive
}

export function subscribeReveal(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
