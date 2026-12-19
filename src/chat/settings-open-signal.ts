// Fires when a surface outside <ChatViewLayout>'s prop reach wants Settings
// opened on a given category — the composer's + menu "Manage connectors", the
// in-thread refusal card's "Connector settings", the reconnect toast. Settings'
// open state lives in ChatViewLayout, which subscribes. Same module-event
// pattern as ./funding-open-signal.ts.
import type { SettingsCategoryId } from './settings/categories'

export const OPEN_SETTINGS_EVENT = 'zs:open-settings'

export function requestSettingsOpen(category: SettingsCategoryId): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<SettingsCategoryId>(OPEN_SETTINGS_EVENT, { detail: category }),
  )
}

// A surface that can't sit inside the Settings dialog asks it to step aside,
// then to come back. A Radix modal dialog makes <body> inert (pointer events
// off, focus trapped), so anything a third-party script appends to <body> —
// Google's Drive Picker — is dead over it, and clicks fall through it to the
// Settings controls underneath. Same hand-off as the sync wizard's, and the
// same rule: Settings comes back only if it was open when it stepped aside.
export const SETTINGS_ASIDE_EVENT = 'zs:settings-aside'
export const SETTINGS_RETURN_EVENT = 'zs:settings-return'

export function requestSettingsAside(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(SETTINGS_ASIDE_EVENT))
}

export function requestSettingsReturn(category: SettingsCategoryId): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<SettingsCategoryId>(SETTINGS_RETURN_EVENT, { detail: category }),
  )
}
