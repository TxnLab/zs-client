// Toggle for the client-executed `zerosignal_docs` retrieval tool. When on (the
// default), a tool-capable model is offered the tool on the chat/stream path and
// the `<zerosignal_platform>` section gains its "docs are retrievable" pointer
// line. When off, neither is emitted — the model answers platform questions from
// the lean always-on section alone.
//
// Unlike the Web-search toggle this gates NO outbound traffic — retrieval is
// fully on-device over a bundled corpus. What it governs is whether the model
// may spend a second paid inference round on a docs lookup (the bounded
// single-round loop in the pipeline), so a token-conscious user can turn it off.
//
// Per-profile (credentialId-keyed) — `hayai:docsTool:<credentialId>` — like the
// Web-search / platform-layer toggles, since it's a per-account posture. Default
// ON, mirroring the Web-search opt-out precedent: absent reads as enabled, only
// an explicit '0' disables. A same-tab custom event keeps the composer and the
// Settings switch in sync.

import { useEffect, useState } from 'react'

import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

const STORAGE_KEY = 'hayai:docsTool'
// Re-exported so the Path 2 settings re-key can copy this per-profile value
// A→B without hardcoding the base key. See src/auth/settings-rekey.ts.
export const DOCS_TOOL_STORAGE_KEY = STORAGE_KEY
const CHANGE_EVENT = 'zs:docs-tool-changed'

// Default ON: absent/unset reads as enabled; only an explicit '0' disables.
export function getDocsToolEnabled(credentialId?: string): boolean {
  return readKeyedSetting(STORAGE_KEY, credentialId) !== '0'
}

export function setDocsToolEnabled(on: boolean, credentialId?: string): void {
  writeKeyedSetting(STORAGE_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook: live toggle value, re-rendering on cross-tab `storage`, same-tab
// change-event dispatches, and active-credential changes. Mirrors
// useWebSearchEnabled() / usePlatformLayerEnabled().
export function useDocsToolEnabled(): boolean {
  const [on, setOn] = useState<boolean>(() => getDocsToolEnabled())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getDocsToolEnabled())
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
