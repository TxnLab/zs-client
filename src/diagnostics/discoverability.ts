// Whether the "Help us debug" discovery surfaces (sidebar entry, keyboard
// shortcut) render: a per-user toggle in localStorage, under the build gate
// `diagnosticsEnabled()`.
//
// The route at `/debug` stays reachable whatever this says, so a
// user pointed there by support can open it without finding the toggle
// first.

import { useEffect, useState } from 'react'

const STORAGE_KEY = 'hayai:diagnostics-discoverability'
const CHANGE_EVENT = 'zs:diagnostics-discoverability-changed'

export function getDiagnosticsDiscoverable(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function setDiagnosticsDiscoverable(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, on ? '1' : '0')
    }
  } catch {
    // Private-mode browsers throw on writes; in-memory event still
    // fires so the active tab updates regardless.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook: returns the live toggle value, re-rendering on
// cross-tab `storage` events and on same-tab dispatches.
export function useDiagnosticsDiscoverable(): boolean {
  const [on, setOn] = useState<boolean>(() => getDiagnosticsDiscoverable())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getDiagnosticsDiscoverable())
    const storageListener = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) apply()
    }
    const localListener = () => apply()
    window.addEventListener('storage', storageListener)
    window.addEventListener(CHANGE_EVENT, localListener)
    return () => {
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(CHANGE_EVENT, localListener)
    }
  }, [])
  return on
}
