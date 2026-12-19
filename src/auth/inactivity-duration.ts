// User-selectable inactivity timeout duration for the watchdog revocation
// path. Sits alongside the posture flag (lock vs. logout) in the Settings
// modal's "Inactivity" section and controls *when* the watchdog fires; the
// posture controls *what happens* when it does.
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:inactivityDurationMs:<credentialId>`. Pre-unlock / tests fall
// through to the unkeyed legacy key, which also serves as the first-read
// fallback for an existing tester so their pre-deploy value migrates
// keyed on next read.
//
// Stored as a millisecond integer string. Unknown / non-preset values
// fall back to the default — same safe-default posture the theme and
// posture modules use. A custom event is dispatched on `set` so the
// active tab can re-read without waiting on the cross-tab `storage`
// event; subscribers also re-read on active-credential changes so a
// profile-switch within the same tab lifetime picks up the new
// credential's value.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from './active-credential'
import { readKeyedSetting, storageEventMatches, writeKeyedSetting } from './keyed-localstorage'

export const DEFAULT_INACTIVITY_DURATION_MS = 1_800_000 // 30 minutes

export const INACTIVITY_DURATION_PRESETS_MS = [
  60_000, //         1 minute
  300_000, //        5 minutes
  900_000, //       15 minutes
  1_800_000, //     30 minutes (default)
  3_600_000, //      1 hour
  7_200_000, //      2 hours
  14_400_000, //     4 hours
  43_200_000, //    12 hours
  86_400_000, //    24 hours
] as const

const PRESET_SET: ReadonlySet<number> = new Set(INACTIVITY_DURATION_PRESETS_MS)

const STORAGE_KEY = 'hayai:inactivityDurationMs'
// Re-exported so the Path 2 settings re-key can copy this per-profile value
// A→B without hardcoding the base key. See ./settings-rekey.ts.
export const INACTIVITY_DURATION_STORAGE_KEY = STORAGE_KEY
const CHANGE_EVENT = 'zs:inactivity-duration-changed'

export function getInactivityDurationMs(credentialId?: string): number {
  const raw = readKeyedSetting(STORAGE_KEY, credentialId)
  if (raw === null) return DEFAULT_INACTIVITY_DURATION_MS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || !PRESET_SET.has(parsed)) {
    return DEFAULT_INACTIVITY_DURATION_MS
  }
  return parsed
}

export function setInactivityDurationMs(ms: number, credentialId?: string): void {
  writeKeyedSetting(STORAGE_KEY, String(ms), credentialId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook returning the live duration value, re-rendering on cross-tab
// `storage` events, same-tab `CHANGE_EVENT` dispatches, and active-
// credential changes (so a profile switch picks up the new credential's
// value). Mirrors the shape of useDiagnosticsDiscoverable().
export function useInactivityDurationMs(): number {
  const [ms, setMs] = useState<number>(() => getInactivityDurationMs())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setMs(getInactivityDurationMs())
    const storageListener = (e: StorageEvent) => {
      if (storageEventMatches(e, STORAGE_KEY)) apply()
    }
    window.addEventListener('storage', storageListener)
    window.addEventListener(CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return ms
}

// Subscribe to live duration changes outside React (e.g. from the
// SessionProvider's effect, which needs to push the new value into the
// already-constructed ActivityTracker). Fires on cross-tab `storage`
// events, same-tab `CHANGE_EVENT` dispatches, and active-credential
// changes — the last so a profile switch within the same tab lifetime
// re-pushes the new credential's stored duration to the running tracker.
// Returns an unsubscribe.
export function subscribeToInactivityDurationChanges(listener: (ms: number) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const fire = () => listener(getInactivityDurationMs())
  const storageListener = (e: StorageEvent) => {
    if (storageEventMatches(e, STORAGE_KEY)) fire()
  }
  window.addEventListener('storage', storageListener)
  window.addEventListener(CHANGE_EVENT, fire)
  window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, fire)
  return () => {
    window.removeEventListener('storage', storageListener)
    window.removeEventListener(CHANGE_EVENT, fire)
    window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, fire)
  }
}

export function formatInactivityDurationLabel(ms: number): string {
  if (ms < 3_600_000) {
    const minutes = Math.round(ms / 60_000)
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  }
  const hours = ms / 3_600_000
  const rounded = Math.round(hours * 10) / 10
  return `${rounded} ${rounded === 1 ? 'hour' : 'hours'}`
}
