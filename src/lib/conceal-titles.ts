// Privacy toggle for concealing conversation titles in the sidebar. When on,
// every inactive conversation title is visually blurred (the active one stays
// legible) to hide the breadth of chat history from shoulder-surfers and
// screenshots/screen-shares. Concealment is CSS-only — the real title text
// stays in the DOM for accessibility; it does not defend against devtools.
// Applies at every viewport. The per-row peek differs: `:hover` on a fine
// pointer, opening the row's kebab on touch.
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:conceal-titles:<credentialId>`. Concealment reflects how sensitive a
// given account's chat history is, so it belongs to the account (like the
// routing / favorites / inactivity prefs), not the device (unlike theme).
// Pre-unlock / tests fall through to the unkeyed legacy key, which also
// serves as the first-read fallback (the keyed-localstorage helper migrates
// it keyed on first read).
//
// Boolean preference, default `false`. Non-sensitive value (leaks only
// whether the feature is on). A same-tab custom event fires on `set` so the
// active tab re-reads without waiting on the cross-tab `storage` event,
// keeping the sidebar and the Settings switch in sync when both are live.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

export const CONCEAL_TITLES_STORAGE_KEY = 'hayai:conceal-titles'
const CHANGE_EVENT = 'zs:conceal-titles-changed'

export function getConcealTitles(credentialId?: string): boolean {
  return readKeyedSetting(CONCEAL_TITLES_STORAGE_KEY, credentialId) === '1'
}

export function setConcealTitles(on: boolean, credentialId?: string): void {
  writeKeyedSetting(CONCEAL_TITLES_STORAGE_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook: returns the live toggle value, re-rendering on cross-tab
// `storage` events, same-tab change-event dispatches, and active-credential
// changes (so a profile switch picks up the new credential's value). Lazy-
// initialised from localStorage so the first render already reflects the
// persisted value — no flash of un-concealed titles on first paint.
export function useConcealTitles(): boolean {
  const [on, setOn] = useState<boolean>(() => getConcealTitles())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getConcealTitles())
    const storageListener = (e: StorageEvent) => {
      if (storageEventMatches(e, CONCEAL_TITLES_STORAGE_KEY)) apply()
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
