/**
 * User-chosen algod endpoint + API token — the "bring your own node" knobs
 * exposed in Settings → IP Privacy.
 *
 * Every algod request (balance reads, suggested params, txn submission, box
 * reads, block fetches) is a direct browser→node HTTP call, so whoever runs
 * that node can tie the user's IP to their on-chain queries. These overrides
 * let a user point the client at their own algod endpoint (or a localhost node
 * they run themselves) — with the API token that node requires — to avoid that.
 * The token is scoped to the endpoint the user chose: `resolveAlgodConfig()`
 * will not send the deployment's own `VITE_ALGOD_TOKEN` to it.
 *
 * Device-wide (plain localStorage, like `lib/theme.ts` and `privacy-config.ts`)
 * rather than per-account: the endpoint is a property of the browser/network,
 * not the signed-in identity, so it is not partitioned per credential and is
 * not carried by `auth/settings-rekey.ts`.
 *
 * Composition lives in `resolveAlgodConfig()` (`./algod.ts`): the override wins
 * over the env default (`VITE_ZS_ALGOD_ENDPOINT` / `VITE_ALGOD_ENDPOINT` /
 * network preset).
 *
 * This module only persists and announces. Dropping the cached
 * `AlgorandClient` is `./algod.ts`'s job — it owns the cache, so it owns the
 * invalidation, listening for both the in-tab {@link ALGOD_CONFIG_CHANGE_EVENT}
 * and the cross-tab `storage` event. Keeping it there (rather than in a React
 * effect) means the change lands no matter which components are mounted, and
 * leaves the import edge one-way: `algod.ts` → this file, never back.
 */

import { useEffect, useState } from 'react'

const STORAGE_KEY = 'hayai:algodEndpoint'
export const ALGOD_ENDPOINT_STORAGE_KEY = STORAGE_KEY
const TOKEN_STORAGE_KEY = 'hayai:algodToken'
export const ALGOD_TOKEN_STORAGE_KEY = TOKEN_STORAGE_KEY
// Dispatched on any change to the endpoint OR token override: both change the
// effective algod config, so both need the same fan-out (the cache drop in
// `algod.ts`, plus the settings hooks below re-reading).
const CHANGE_EVENT = 'zs:algod-config-changed'
export const ALGOD_CONFIG_CHANGE_EVENT = CHANGE_EVENT

/** Whether a storage event came from `localStorage` (vs. sessionStorage) —
 *  only meaningful when the browser identifies the storage area. */
function isLocalStorageEvent(event: StorageEvent): boolean {
  return !(
    event.storageArea &&
    typeof localStorage !== 'undefined' &&
    event.storageArea !== localStorage
  )
}

/** Whether a cross-document storage event changes the effective algod config.
 *  A `null` key represents `localStorage.clear()`, which also removes either
 *  override. */
export function isAlgodOverrideStorageEvent(event: StorageEvent): boolean {
  if (!isLocalStorageEvent(event)) return false
  return event.key === null || event.key === STORAGE_KEY || event.key === TOKEN_STORAGE_KEY
}

/**
 * Trim, strip trailing slashes, and require a real `http(s)://` origin. Returns
 * `null` for blank or malformed input so callers fall back to the default
 * endpoint. Parsed with `URL` (not a prefix regex) so host-less junk like
 * `https://` or `https://foo bar` is rejected rather than stored as a broken
 * endpoint. Localhost is intentionally accepted — running your own node
 * (`http://localhost:4001`) is the whole point — so this is deliberately NOT
 * routed through `operators/host-guard.ts`'s SSRF filter, which is for
 * untrusted operator hosts.
 *
 * The result is rebuilt from the PARSED url (scheme + host + path), never the
 * raw string: algosdk keeps the endpoint as a `baseURL` and joins request paths
 * onto it, so a query or fragment that survived here would swallow every path
 * it joins — `https://node.example#x` becomes baseURL `https://node.example/#x/`
 * and every `/v2/...` call silently lands on the origin root. Those two, plus
 * `user:pass@` credentials (which have no business in localStorage and would be
 * sent on every request), are rejected outright rather than quietly stripped:
 * the user pasted them, so the field should say so.
 */
export function normalizeAlgodEndpoint(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
    return null
  }
  if (url.username || url.password || url.search || url.hash) return null
  // `url.host` keeps a non-default port and lowercases the hostname; `pathname`
  // preserves a base path (`https://node.example/algod`) that algosdk needs.
  return `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '')
}

/**
 * Normalize an algod API token: trim and treat blank as unset (`null`). Tokens
 * are opaque strings (the `X-Algo-API-Token` header value), so unlike the
 * endpoint there's no format to validate.
 */
export function normalizeAlgodToken(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

/** The normalized override URL, or `null` when the user has not set one. Read
 *  by `resolveAlgodConfig()`. */
export function getAlgodEndpointOverride(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return normalizeAlgodEndpoint(localStorage.getItem(STORAGE_KEY))
  } catch {
    return null
  }
}

/** The normalized token override, or `null` when the user has not set one. Read
 *  by `resolveAlgodConfig()`. */
export function getAlgodTokenOverride(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return normalizeAlgodToken(localStorage.getItem(TOKEN_STORAGE_KEY))
  } catch {
    return null
  }
}

/** The raw stored string (un-normalized), for seeding a settings input.
 *  Empty string = unset. */
function readRaw(key: string): string {
  try {
    if (typeof localStorage === 'undefined') return ''
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

/** Persist `value` under `key` (or remove it when `null`) and announce the
 *  change. The announcement is what drops the cached algod client — `algod.ts`
 *  listens for it — and what re-seeds the settings hooks below. */
function writeOverride(key: string, value: string | null): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (value) localStorage.setItem(key, value)
      else localStorage.removeItem(key)
    }
  } catch {
    // Private-mode browsers throw on writes; quota errors also surface here.
    // The event below still refreshes the active tab (the override just won't
    // survive a reload).
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT))
}

/**
 * Persist the endpoint override (or clear it on `null` / blank / malformed
 * input) and rebuild the algod client against the new endpoint — no reload
 * needed.
 */
export function setAlgodEndpointOverride(url: string | null): void {
  writeOverride(STORAGE_KEY, normalizeAlgodEndpoint(url))
}

/** Persist the API-token override (or clear it on blank input) and rebuild the
 *  algod client so it authenticates against the new token. */
export function setAlgodTokenOverride(token: string | null): void {
  writeOverride(TOKEN_STORAGE_KEY, normalizeAlgodToken(token))
}

/** Reactive read of a raw stored override string for a settings input.
 *  Re-evaluates on the in-process change event and the cross-tab `storage`
 *  event for `key`. Device-wide, so no credential event. */
function useRawOverride(key: string): string {
  const [value, setValue] = useState<string>(() => readRaw(key))
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setValue(readRaw(key))
    const onStorage = (e: StorageEvent) => {
      if (!isLocalStorageEvent(e)) return
      if (e.key === null || e.key === key) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(CHANGE_EVENT, apply)
    }
  }, [key])
  return value
}

/** Reactive raw endpoint override for the settings input. */
export function useAlgodEndpointOverride(): string {
  return useRawOverride(STORAGE_KEY)
}

/** Reactive raw token override for the settings input. */
export function useAlgodTokenOverride(): string {
  return useRawOverride(TOKEN_STORAGE_KEY)
}
