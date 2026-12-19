// Per-tab cache of source-site favicons, keyed by host.
//
// The bytes arrive inlined on a tool round's completed status frame
// (SPEC §5.3.1 `action.icons`) — the node fetched them so this app never
// contacts a search result's host itself, which would leak the user's IP and a
// render timestamp to an attacker-influenceable set of sites. See
// progressive-markdown.tsx's classifyImageSrc for the same posture applied to
// markdown images.
//
// Deliberately NOT on the ZsToolCallItem, and therefore never in IndexedDB.
// Message items are persisted verbatim (persistence/index.ts), so anything
// hung on the item would write every icon into storage once per message that
// cites the host — and the resulting at-rest artifact is a list of the sites a
// user researched. Same call slice.ts makes for imageStreamPreview. The cost
// is that reopening an older conversation shows the generic link glyph, which
// is exactly what a pre-9.4 node produces anyway.
//
// The node also omits a host it already sent on the same stream, so this cache
// is what fills the gap for a site cited by several rounds.
import { useCallback, useSyncExternalStore } from 'react'

import { boundedMapSet } from '../operators/bounded-map'

// A few hundred distinct sites is far more than one session browses, and each
// entry is a bounded data URL (the node caps an icon at 16 KiB decoded).
const MAX_CACHED_ICONS = 256

const icons = new Map<string, string>()
const listeners = new Set<() => void>()

/**
 * The lookup key for a source URL: its lowercased hostname, port dropped and
 * `www.` intact.
 *
 * Deliberately NOT `linkableSourceHost`, which strips `www.` for display. The
 * node keys the wire map by the untrimmed host precisely so both sides read
 * the key off the URL and cannot drift; trimming here would silently miss
 * every icon for a `www.` site. Returns null for anything that isn't an
 * http(s) URL with a host, matching what the renderer is willing to link.
 */
export function sourceIconKey(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (!u.hostname) return null
  return u.hostname.toLowerCase()
}

/** Seat a batch of host → data-URL icons and notify subscribers. */
export function putSourceIcons(next: Record<string, string>): void {
  let changed = false
  for (const [host, dataUrl] of Object.entries(next)) {
    if (icons.get(host) === dataUrl) continue
    boundedMapSet(icons, host, dataUrl, MAX_CACHED_ICONS)
    changed = true
  }
  if (!changed) return
  for (const notify of listeners) notify()
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

/**
 * The cached icon for a host, or undefined. Re-renders when the icon lands, so
 * a chip that rendered before its icon arrived upgrades in place.
 */
export function useSourceIcon(host: string | null): string | undefined {
  // A string|undefined snapshot is referentially stable, so useSyncExternalStore
  // needs no cached-snapshot dance.
  const getSnapshot = useCallback(() => (host ? icons.get(host) : undefined), [host])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function __resetSourceIconsForTests(): void {
  icons.clear()
  listeners.clear()
}
