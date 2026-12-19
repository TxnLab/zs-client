/**
 * Privacy-mode knob — the client analog of the proxy's `zs.privacy` config
 * (`proxy/internal/config/config.go`, default-on as of the 3.0 cutover).
 *
 * When enabled, operator-bound requests (reserve, sealed inference, discovery
 * probes) route through a relay operator ≠ target (Option A single-hop),
 * hiding the client's IP from the target node.
 *
 * Two layers compose into `isPrivacyEnabled()` — a **runtime device-wide
 * override wins, the env flag is the default**:
 *
 *   1. Runtime override — a device-wide localStorage toggle exposed in
 *      Settings → IP Privacy (`setPrivacyEnabled` / `usePrivacyEnabled`).
 *      Stored as `'1'`/`'0'`; absent means "no override, use the env default".
 *   2. Env default — `VITE_ZS_PRIVACY`. Default **ON** (3.0 transport-privacy
 *      cutover): the bump filtered the fleet down to relay-capable 3.0 nodes,
 *      the precondition privacy mode presupposed, so it is the default rather
 *      than an opt-in. Set `VITE_ZS_PRIVACY=false` (or `0`) to disable: the
 *      relay router's `applyRelay(null, …)` then becomes a no-op and every
 *      request goes direct. Any other value (including unset, `'true'`, `'1'`)
 *      leaves privacy on. This mirrors the proxy, where `privacy: false` /
 *      `PROXY_ZS_PRIVACY=false` is the only off switch.
 *
 * Device-wide (plain localStorage, like `lib/theme.ts`) rather than per-account:
 * IP exposure is a property of the browser/network, and the relay operator pool
 * (`operators/active-binding.ts`) is global module state, so the toggle is not
 * partitioned per credential and is not carried by `auth/settings-rekey.ts`.
 *
 * Consumers call `isPrivacyEnabled()` fresh at request-compose time, so a
 * runtime flip takes effect on the next request everywhere. The one exception
 * is the relay-pool population in `operators/sync-active-binding.tsx`, which
 * subscribes to `usePrivacyEnabled()` so an off→on flip re-fills the pool
 * (and on→off clears it) without waiting on the next catalog tick.
 */

import { useEffect, useState } from 'react'

/** Device-wide runtime override key. Absent ⇒ fall back to the env default. */
const STORAGE_KEY = 'hayai:ipPrivacy'
/** In-process event the toggle dispatches so the active tab re-reads without
 *  waiting on the cross-tab `storage` event (which only fires in *other* tabs). */
const CHANGE_EVENT = 'zs:ip-privacy-changed'

/** For a non-React reader that must follow the toggle (the tab's discovery). */
export const PRIVACY_STORAGE_KEY = STORAGE_KEY
export const PRIVACY_CHANGE_EVENT = CHANGE_EVENT

/** The env-provided default: on unless the explicit opt-out `'false'`/`'0'`. */
function privacyEnvDefault(): boolean {
  const v = import.meta.env.VITE_ZS_PRIVACY
  return !(v === 'false' || v === '0')
}

/** The device-wide override, or `null` when the user has not set the toggle. */
function readPrivacyOverride(): boolean | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === '1') return true
    if (raw === '0') return false
    return null
  } catch {
    return null
  }
}

export function isPrivacyEnabled(): boolean {
  const override = readPrivacyOverride()
  return override ?? privacyEnvDefault()
}

/** Whether the user has pinned an explicit device-wide choice (vs. inheriting
 *  the env default). Drives the Reset affordance in Settings → IP Privacy. */
export function hasPrivacyOverride(): boolean {
  return readPrivacyOverride() !== null
}

export function setPrivacyEnabled(on: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, on ? '1' : '0')
    }
  } catch {
    // Private-mode browsers throw on writes; quota errors also surface here.
    // The hook still re-evaluates from the in-memory event below so the active
    // tab applies the change even when persistence fails.
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT))
}

/** Clear the device-wide override so privacy falls back to the env default. */
export function clearPrivacyOverride(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore — see setPrivacyEnabled
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT))
}

/** Reactive read of a derived value, re-evaluated on the in-process toggle
 *  event and the cross-tab `storage` event. A `null` storage key is
 *  `localStorage.clear()`, which drops the override too. No credential event:
 *  the toggle is device-wide, not per-account. `read` must be a module-level
 *  function so its identity is stable across renders. */
function useLiveValue<T>(read: () => T): T {
  const [value, setValue] = useState<T>(read)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setValue(read())
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === STORAGE_KEY) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(CHANGE_EVENT, apply)
    }
  }, [read])
  return value
}

/** Reactive read of the resolved privacy state (override, else env default). */
export function usePrivacyEnabled(): boolean {
  return useLiveValue(isPrivacyEnabled)
}

/** Reactive {@link hasPrivacyOverride} — true once the user has pinned an
 *  explicit choice, so the UI can offer a reset back to the env default. */
export function usePrivacyOverridden(): boolean {
  return useLiveValue(hasPrivacyOverride)
}
