import { useEffect, useState } from 'react'

const DARK_QUERY = '(prefers-color-scheme: dark)'

// User-selectable theme preference (Appearance section of the settings
// modal). 'system' follows the OS via the `prefers-color-scheme` media
// query; 'light' / 'dark' bypass the media query and pin the class
// explicitly. The default (nothing persisted) is 'dark': dark is the app's
// stronger presentation and the dark-only marketing page hands off to it —
// supersedes the v0.5 'system' default.
// Note the preference is only written when a user touches a control, so
// existing users who never did are indistinguishable from new users and
// pick up the dark default too, which is accepted.
// Persisted in localStorage; non-sensitive (leaks only the user's
// preference). String union (not boolean) so the third state can land
// without a migration.

export type ThemePreference = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'hayai:theme'
const DEFAULT_PREF: ThemePreference = 'dark'
// In-process custom event the modal dispatches on setThemePreference so
// the active-tab hook re-evaluates without waiting on the cross-tab
// `storage` event (which only fires in *other* tabs).
const CHANGE_EVENT = 'zs:theme-changed'

function applyDark(isDark: boolean) {
  document.documentElement.classList.toggle('dark', isDark)
}

export function getThemePreference(): ThemePreference {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PREF
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
    return DEFAULT_PREF
  } catch {
    return DEFAULT_PREF
  }
}

export function setThemePreference(pref: ThemePreference): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, pref)
    }
  } catch {
    // Private-mode browsers throw on writes; quota errors also surface
    // here. The hook still re-evaluates from the in-memory event below
    // so the active tab applies the change even when persistence fails.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

export type ResolvedTheme = 'light' | 'dark'

// The theme actually showing right now: 'light' / 'dark' pass through;
// 'system' (and unset/invalid) resolve via the media query. Mirrors the
// resolution in useThemePreference and the head bootstrap.
export function getResolvedTheme(): ResolvedTheme {
  const pref = getThemePreference()
  if (pref === 'light' || pref === 'dark') return pref
  if (typeof window === 'undefined') return 'dark'
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
}

// Reactive read of the resolved theme for UI that needs to render against
// it. Currently unconsumed (the marketing nav's two-state toggle — its
// original consumer — was removed when that page went dark-only), but kept
// as the sanctioned reactive read for future theme-aware UI. Tracks the
// same three triggers as useThemePreference so it stays in sync with the
// in-app Appearance control and other tabs.
export function useResolvedTheme(): ResolvedTheme {
  const [resolved, setResolved] = useState<ResolvedTheme>(getResolvedTheme)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const media = window.matchMedia(DARK_QUERY)
    const update = () => setResolved(getResolvedTheme())
    update()
    media.addEventListener('change', update)
    const storageListener = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) update()
    }
    window.addEventListener('storage', storageListener)
    window.addEventListener(CHANGE_EVENT, update)
    return () => {
      media.removeEventListener('change', update)
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(CHANGE_EVENT, update)
    }
  }, [])
  return resolved
}

// Resolves the active theme preference + system media query into a
// `.dark` class on <html>. Re-runs on three triggers: a media-query
// change (System branch only), a cross-tab `storage` event (another tab
// flipped the preference), and the in-process `zs:theme-changed`
// event setThemePreference dispatches.
export function useThemePreference(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return
    const media = window.matchMedia(DARK_QUERY)
    const apply = () => {
      const pref = getThemePreference()
      const isDark = pref === 'dark' ? true : pref === 'light' ? false : media.matches
      applyDark(isDark)
    }
    apply()
    const mediaListener = () => apply()
    media.addEventListener('change', mediaListener)
    const storageListener = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) apply()
    }
    window.addEventListener('storage', storageListener)
    const localListener = () => apply()
    window.addEventListener(CHANGE_EVENT, localListener)
    return () => {
      media.removeEventListener('change', mediaListener)
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(CHANGE_EVENT, localListener)
    }
  }, [])
}
