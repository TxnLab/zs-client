// Shared helper for per-credentialId localStorage settings.
//
// Storage layout: `<baseKey>:<credentialId>` for the per-profile value.
// `<baseKey>` (unkeyed) is the legacy key — kept for back-compat:
// on first read for a credential, if no keyed value exists, the unkeyed
// value is used as the fallback and immediately migrated keyed. The
// unkeyed key is never deleted (other profiles' first reads may still
// rely on it as their fallback).
//
// When no credentialId is active (pre-unlock, or in tests that don't
// install one) reads and writes both fall through to the unkeyed key.
// That preserves existing behaviour for tests and for any code that
// would run on the lock-panel path.
//
// `null` from `read()` means "no stored value" — the caller decides what
// the default is.

import { getActiveCredentialId } from './active-credential'

export function keyedStorageKey(baseKey: string, credentialId: string): string {
  return `${baseKey}:${credentialId}`
}

export function readKeyedSetting(baseKey: string, credentialId?: string): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const cid = credentialId ?? getActiveCredentialId()
    if (!cid) return localStorage.getItem(baseKey)
    const keyed = localStorage.getItem(keyedStorageKey(baseKey, cid))
    if (keyed !== null) return keyed
    // First read for this credential: migrate the legacy unkeyed value
    // (existing testers' setting) keyed, then return it. The unkeyed key
    // is preserved so other credentials can still pick it up as their
    // own first-read fallback.
    const legacy = localStorage.getItem(baseKey)
    if (legacy !== null) {
      try {
        localStorage.setItem(keyedStorageKey(baseKey, cid), legacy)
      } catch {
        // ignore quota/private-mode failure — return the value anyway.
      }
      return legacy
    }
    return null
  } catch {
    return null
  }
}

export function writeKeyedSetting(baseKey: string, value: string, credentialId?: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    const cid = credentialId ?? getActiveCredentialId()
    if (!cid) {
      localStorage.setItem(baseKey, value)
      return
    }
    localStorage.setItem(keyedStorageKey(baseKey, cid), value)
  } catch {
    // Private-mode browsers throw on writes; callers still dispatch the
    // in-memory change event so the active tab applies the value.
  }
}

// Returns true if the StorageEvent applies to the given baseKey under the
// currently-active credentialId (or the legacy unkeyed key when no
// credential is active). Used by subscription patterns that need to
// re-read on cross-tab changes.
export function storageEventMatches(
  e: StorageEvent,
  baseKey: string,
  credentialId?: string,
): boolean {
  if (!e.key) return false
  const cid = credentialId ?? getActiveCredentialId()
  if (!cid) return e.key === baseKey
  return e.key === keyedStorageKey(baseKey, cid) || e.key === baseKey
}
