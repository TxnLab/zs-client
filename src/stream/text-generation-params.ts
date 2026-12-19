// User-set sampling params for text turns — Temperature and Top P. These
// surface in the Settings modal's "Text" category and in the composer's
// generation-settings popover (for text models), sharing one
// TextSettingsControls component bound to the getters/setters/hooks below.
//
// Omit-unless-changed on the wire: `null` (the default) means "unset" — the
// param is omitted from the /v1/responses request entirely, so the
// operator/provider default applies. A stored numeric value is treated as
// explicitly set and is sent on the wire even when it equals the display
// default. The stream pipeline reads these on the primary chat turn only
// (not the summariser path).
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:temperature:<credentialId>` / `hayai:topP:<credentialId>`. Pre-unlock
// / tests fall through to the unkeyed legacy key, which also serves as the
// first-read fallback (the keyed-localstorage helper migrates it keyed on
// first read).
//
// Stored as a numeric string; out-of-range / garbage falls back to `null`
// (treated as unset) — a safe-default posture that never sends a bogus value
// upstream. A custom event fires on `set` so the active tab re-reads without
// waiting on the cross-tab `storage` event; this keeps the settings pane and
// the composer popover live if both are open. Mirrors
// stream/image-tool-budget.ts.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT, getActiveCredentialId } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

// Slider bounds + display default for each control. `default` is what the UI
// shows when the value is unset (`null`); it is NOT a value that gets sent —
// unset always means "omit from the request".
export const TEMPERATURE_RANGE = { min: 0, max: 2, step: 0.1, default: 1 } as const
export const TOP_P_RANGE = { min: 0, max: 1, step: 0.05, default: 1 } as const

// Exported so ../auth/settings-rekey can carry / clear them per profile
// alongside the other account-scoped settings.
export const TEMPERATURE_STORAGE_KEY = 'hayai:temperature'
export const TOP_P_STORAGE_KEY = 'hayai:topP'

const TEMPERATURE_CHANGE_EVENT = 'zs:temperature-changed'
const TOP_P_CHANGE_EVENT = 'zs:top-p-changed'

// null = unset (omit from request). A stored numeric value = explicitly set
// (sent on the wire even if equal to the default).
export function getTemperature(credentialId?: string): number | null {
  return readParam(TEMPERATURE_STORAGE_KEY, TEMPERATURE_RANGE, credentialId)
}

export function setTemperature(value: number | null, credentialId?: string): void {
  writeParam(
    TEMPERATURE_STORAGE_KEY,
    TEMPERATURE_CHANGE_EVENT,
    TEMPERATURE_RANGE,
    value,
    credentialId,
  )
}

export function useTemperature(): number | null {
  return useParam(getTemperature, TEMPERATURE_STORAGE_KEY, TEMPERATURE_CHANGE_EVENT)
}

export function getTopP(credentialId?: string): number | null {
  return readParam(TOP_P_STORAGE_KEY, TOP_P_RANGE, credentialId)
}

export function setTopP(value: number | null, credentialId?: string): void {
  writeParam(TOP_P_STORAGE_KEY, TOP_P_CHANGE_EVENT, TOP_P_RANGE, value, credentialId)
}

export function useTopP(): number | null {
  return useParam(getTopP, TOP_P_STORAGE_KEY, TOP_P_CHANGE_EVENT)
}

interface Range {
  min: number
  max: number
}

// Reads a stored numeric string and clamps into range. Anything that doesn't
// parse to a finite number, or falls outside [min, max], collapses to `null`
// (unset) — we never want to send a garbage sampling value upstream.
function readParam(storageKey: string, range: Range, credentialId?: string): number | null {
  const raw = readKeyedSetting(storageKey, credentialId)
  if (raw === null) return null
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed)) return null
  if (parsed < range.min || parsed > range.max) return null
  return parsed
}

// `null` clears the stored value (back to unset); a numeric value is clamped
// into range before storage. Fires the same-tab change event either way so an
// open settings pane / composer popover re-reads immediately.
function writeParam(
  storageKey: string,
  changeEvent: string,
  range: Range,
  value: number | null,
  credentialId?: string,
): void {
  if (value === null) {
    clearKeyedSetting(storageKey, credentialId)
  } else {
    const clamped = Math.min(range.max, Math.max(range.min, value))
    writeKeyedSetting(storageKey, String(clamped), credentialId)
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(changeEvent))
  }
}

// React hook returning the live value, re-rendering on cross-tab `storage`
// events, same-tab change-event dispatches, and active-credential changes
// (so a profile switch picks up the new credential's value). Mirrors
// useMaxImagesPerRequest().
function useParam(
  read: () => number | null,
  storageKey: string,
  changeEvent: string,
): number | null {
  const [value, setValue] = useState<number | null>(() => read())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setValue(read())
    const storageListener = (e: StorageEvent) => {
      if (storageEventMatches(e, storageKey)) apply()
    }
    window.addEventListener('storage', storageListener)
    window.addEventListener(changeEvent, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(changeEvent, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
    // `read`, `storageKey`, and `changeEvent` are stable module-level
    // references; the subscription is installed once per mount.
  }, [read, storageKey, changeEvent])
  return value
}

// Removes the per-credential keyed value (or the unkeyed legacy key when no
// profile is active). The keyed-localstorage helper only offers read/write,
// so the clear path lives here — mirroring its credential resolution so a
// `set(null)` truly returns the control to unset.
function clearKeyedSetting(storageKey: string, credentialId?: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    // keyed-localstorage offers only read/write, so the clear path lives
    // here; getActiveCredentialId mirrors its credential resolution.
    const cid = credentialId ?? getActiveCredentialId()
    if (!cid) {
      localStorage.removeItem(storageKey)
      return
    }
    localStorage.removeItem(`${storageKey}:${cid}`)
  } catch {
    // Private-mode browsers can throw; the change event still fires so the
    // active tab re-reads (and finds the value gone, or unchanged).
  }
}
