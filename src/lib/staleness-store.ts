import { useSyncExternalStore } from 'react'

// App-level "dangerous staleness" signal. The version-check poll
// (src/lib/version-check.ts) raises this when the deploy target's
// protocol-compat fingerprint differs from the one baked into this bundle — a
// wire-breaking change, distinct from the cosmetic SHA-only re-notify toast.
//
// A tiny module-level external store (the same external-mirror idiom as
// operators/active-binding.ts) rather than a provider: the app-level banner
// (mounted in __root's ThemedShell) and the composer send-gate
// (src/chat/chat-view.tsx) live in sibling subtrees, and a module store lets
// both read the signal via a hook without threading a context through the tree.
//
// One-way latch: once dangerous, it STAYS dangerous until the page reloads
// (that is the whole point — the design blocks sending until reload). There is
// no setter to clear it.

let dangerous = false
const listeners = new Set<() => void>()

/** Raise the dangerous-staleness latch. Idempotent; never clears. */
export function markDangerousStaleness(): void {
  if (dangerous) return
  dangerous = true
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): boolean {
  return dangerous
}

/** Test-only: reset the latch so a fresh test starts un-tripped. */
export function __resetDangerousStalenessForTests(): void {
  dangerous = false
  for (const listener of listeners) listener()
}

/** Reactively read the dangerous-staleness latch. `false` on the server. */
export function useDangerousStaleness(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
