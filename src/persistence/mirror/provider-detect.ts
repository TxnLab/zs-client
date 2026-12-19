// Recognise which sync service (if any) the user pointed us at.
//
// The framing matters, because the obvious feature is impossible. A page
// cannot enumerate the filesystem and cannot read an absolute path:
// `showDirectoryPicker()` hands back a handle whose only readable identity is
// its leaf `name`, with no parent and no path. So "detect that you have
// Dropbox at ~/Dropbox and offer it" cannot be built — the only way to reach
// it would be to ask for the whole home directory, which is a bad trade in
// any app and a worse one in this app.
//
// What is possible is recognition AFTER the user picks: look for the marker
// files these clients leave behind, and fall back to matching the folder's
// own name. Hence `confidence`.
//
// The honesty constraint, which the UI must respect: markers live at the
// provider's ROOT, and users very often pick a subfolder (`Dropbox/Notes`).
// A `none` result therefore means "not recognised" and never "this is not a
// sync folder". It must never block, and the copy must not imply the folder
// won't work — plenty of correctly-syncing folders land here.

import { listEntryNames, type MirrorDirectoryHandle } from './backends/fs-access.ts'

export type SyncProvider =
  | 'dropbox'
  | 'google-drive'
  | 'onedrive'
  | 'icloud'
  | 'syncthing'
  | 'nextcloud'
  | 'unknown'

export interface ProviderDetection {
  provider: SyncProvider
  /**
   * - `marker` — found a file only that client creates. Reliable.
   * - `name`   — matched the folder's name. Suggestive; the user could have
   *              named any folder "Dropbox".
   * - `none`   — not recognised. NOT evidence that syncing won't happen.
   */
  confidence: 'marker' | 'name' | 'none'
}

// Entries these clients create in the root of a synced tree.
const MARKERS: { provider: SyncProvider; entries: string[] }[] = [
  { provider: 'dropbox', entries: ['.dropbox', '.dropbox.cache', '.dropbox.attr'] },
  { provider: 'syncthing', entries: ['.stfolder', '.stignore', '.stversions'] },
  { provider: 'google-drive', entries: ['.tmp.drivedownload', '.shortcut-targets-by-id'] },
  {
    provider: 'nextcloud',
    entries: ['.sync_journal.db', '.owncloudsync.log', '.nextcloudsync.log'],
  },
  { provider: 'icloud', entries: ['.ubiquitous_metadata'] },
]

// Matched against the picked folder's own name, and against ancestor-ish
// names when the user picked the root itself. Ordered longest-first so
// "OneDrive - Contoso" is not shadowed by a shorter match.
const NAME_PATTERNS: { provider: SyncProvider; pattern: RegExp }[] = [
  { provider: 'onedrive', pattern: /^onedrive(\s*-\s*.+)?$/i },
  { provider: 'google-drive', pattern: /^(google drive|my drive|googledrive)$/i },
  { provider: 'icloud', pattern: /^(icloud drive|icloud|mobile documents|com~apple~clouddocs)$/i },
  { provider: 'dropbox', pattern: /^dropbox(\s*\(.+\))?$/i },
  { provider: 'nextcloud', pattern: /^(nextcloud|owncloud)$/i },
  { provider: 'syncthing', pattern: /^(sync|syncthing)$/i },
]

export function providerFromName(name: string): SyncProvider | null {
  const trimmed = name.trim()
  for (const { provider, pattern } of NAME_PATTERNS) {
    if (pattern.test(trimmed)) return provider
  }
  return null
}

export function providerFromEntries(entries: readonly string[]): SyncProvider | null {
  const set = new Set(entries)
  for (const { provider, entries: markers } of MARKERS) {
    if (markers.some((m) => set.has(m))) return provider
  }
  // Windows writes desktop.ini into folders OneDrive and Drive manage, but
  // also into plenty of ordinary ones, so it is only ever a weak hint and
  // never resolves to a specific provider on its own.
  return null
}

/**
 * Probe a picked directory. Never throws: a folder we cannot enumerate is
 * simply unrecognised, and that must not stand between the user and
 * connecting — the mirror works the same either way.
 */
export async function detectProvider(root: MirrorDirectoryHandle): Promise<ProviderDetection> {
  try {
    const entries = await listEntryNames(root)
    const byMarker = providerFromEntries(entries)
    if (byMarker) return { provider: byMarker, confidence: 'marker' }
  } catch {
    // Fall through to the name check — an enumeration failure here is not
    // worth surfacing, since detection is a convenience either way.
  }
  const byName = providerFromName(root.name)
  if (byName) return { provider: byName, confidence: 'name' }
  return { provider: 'unknown', confidence: 'none' }
}

export function providerLabel(provider: SyncProvider): string {
  switch (provider) {
    case 'dropbox':
      return 'Dropbox'
    case 'google-drive':
      return 'Google Drive'
    case 'onedrive':
      return 'OneDrive'
    case 'icloud':
      return 'iCloud Drive'
    case 'syncthing':
      return 'Syncthing'
    case 'nextcloud':
      return 'Nextcloud'
    case 'unknown':
      return 'this folder'
  }
}
