// Privacy/token toggle for the `<zerosignal_platform>` system-prompt section.
// When off, the composed system message omits `<zerosignal_platform>` only —
// `<active_model>` ALWAYS rides (it powers capability-mismatch redirects, so it
// is never gated). Aimed at token purists who don't want to carry the platform
// product-copy on every turn; the tradeoff is the model loses grounded platform
// knowledge (e.g. "what is ZeroSignal") while capability data still renders.
//
// This is preference METADATA (a per-profile on/off), not content, so — unlike
// the global user prompt — it lives in the plaintext keyed-localStorage settings
// partition (`hayai:platformLayer:<credentialId>`), the same home as the
// web-search / conceal-titles toggles. Per-profile because the disclosure
// posture belongs to the account.
//
// Boolean preference, **default ON** — the platform section shipped unconditional,
// so an unset value must read as enabled to preserve that behavior;
// only an explicit '0' turns it off. A same-tab custom event fires on `set` so
// the Settings switch and any live consumer stay in sync without waiting on the
// cross-tab `storage` event.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

const STORAGE_KEY = 'hayai:platformLayer'
// Re-exported so the Path 2 settings re-key can copy this per-profile value
// A→B without hardcoding the base key. See src/auth/settings-rekey.ts.
export const PLATFORM_LAYER_STORAGE_KEY = STORAGE_KEY
const CHANGE_EVENT = 'zs:platform-layer-changed'

// Default ON: absent/unset reads as enabled; only an explicit '0' disables.
export function getPlatformLayerEnabled(credentialId?: string): boolean {
  return readKeyedSetting(STORAGE_KEY, credentialId) !== '0'
}

export function setPlatformLayerEnabled(on: boolean, credentialId?: string): void {
  writeKeyedSetting(STORAGE_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook: returns the live toggle value, re-rendering on cross-tab
// `storage` events, same-tab change-event dispatches, and active-credential
// changes (so a profile switch picks up the new credential's value). Mirrors
// useWebSearchEnabled().
export function usePlatformLayerEnabled(): boolean {
  const [on, setOn] = useState<boolean>(() => getPlatformLayerEnabled())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getPlatformLayerEnabled())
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
  return on
}
