// User-selected reasoning effort for text turns. Surfaces in the composer's
// generation-settings popover ONLY for a model whose operator advertises a
// reasoning capability with an effort taxonomy (`/v1/zs/details` →
// `reasoning.allowed_efforts`). Unlike Temperature/Top P it is model-specific,
// so it lives on the composer popover (model-aware) and not the model-agnostic
// Settings modal.
//
// Omit-unless-set on the wire: `null` (the default) means "unset" — no
// `reasoning.effort` is sent, so the model reasons at its backend default
// depth. A stored string is sent as `reasoning.effort` on the primary chat
// turn — but ONLY when it is still one of the bound model's advertised
// `allowedEfforts` (the pipeline re-checks against `modelInfo.reasoning` at
// request-build time, so a value left over from a different model is silently
// treated as unset rather than sent and rejected). The summariser path
// (runCompaction → suppressReasoning) omits the whole `reasoning` block, effort
// included.
//
// The stored value is a free string, not an enum: `allowed_efforts` is an open
// list (models advertise anything from `["low","medium","high"]` to
// `["off","on"]`), so validity is defined per-model by the advertised set, not
// by a fixed union here.
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:reasoningEffort:<credentialId>`. Pre-unlock / tests fall through to
// the unkeyed legacy key. A custom event fires on `set` so an open composer
// popover re-reads without waiting on the cross-tab `storage` event. Mirrors
// stream/text-generation-params.ts.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT, getActiveCredentialId } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

// Exported so ../auth/settings-rekey can carry / clear it per profile alongside
// the other account-scoped settings.
export const REASONING_EFFORT_STORAGE_KEY = 'hayai:reasoningEffort'
const REASONING_EFFORT_CHANGE_EVENT = 'zs:reasoning-effort-changed'

// null = unset (no reasoning.effort sent). A stored string = the user's chosen
// effort, sent only when the bound model still advertises it.
export function getReasoningEffort(credentialId?: string): string | null {
  const raw = readKeyedSetting(REASONING_EFFORT_STORAGE_KEY, credentialId)
  if (raw === null || raw.length === 0) return null
  return raw
}

export function setReasoningEffort(value: string | null, credentialId?: string): void {
  if (value === null || value.length === 0) {
    clearKeyedSetting(REASONING_EFFORT_STORAGE_KEY, credentialId)
  } else {
    writeKeyedSetting(REASONING_EFFORT_STORAGE_KEY, value, credentialId)
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(REASONING_EFFORT_CHANGE_EVENT))
  }
}

// React hook returning the live value — re-renders on cross-tab `storage`
// events, same-tab `set` dispatches, and active-credential changes (a profile
// switch picks up the new credential's value). Mirrors useTemperature().
export function useReasoningEffort(): string | null {
  const [value, setValue] = useState<string | null>(() => getReasoningEffort())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setValue(getReasoningEffort())
    const storageListener = (e: StorageEvent) => {
      if (storageEventMatches(e, REASONING_EFFORT_STORAGE_KEY)) apply()
    }
    window.addEventListener('storage', storageListener)
    window.addEventListener(REASONING_EFFORT_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(REASONING_EFFORT_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return value
}

// Removes the per-credential keyed value (or the unkeyed legacy key when no
// profile is active). Mirrors text-generation-params.ts's clear path.
function clearKeyedSetting(storageKey: string, credentialId?: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    const cid = credentialId ?? getActiveCredentialId()
    if (!cid) {
      localStorage.removeItem(storageKey)
      return
    }
    localStorage.removeItem(`${storageKey}:${cid}`)
  } catch {
    // Private-mode browsers can throw; the change event still fires so the
    // active tab re-reads.
  }
}
