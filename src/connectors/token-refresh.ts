// Serialized, re-sealed token refresh.
//
// Linear and Notion both ROTATE refresh tokens: a refresh spends the old one.
// Two tabs refreshing the same connection at once would each spend it, and
// whichever loses holds a dead token and forces a reconnect. So every refresh
// takes a per-profile, per-vendor Web Lock, and inside it re-reads the sealed
// record first: if another tab already refreshed, its token is adopted and no
// request is made. The new token set is sealed before the lock is released.
//
// Pure apart from the Web Locks API: storage and the network refresh are
// injected, so the SDK stays out of anything that imports this.

import type { StoredOAuthTokens } from '@modelcontextprotocol/client'

import type { ConnectorConnection } from './connection-store.ts'

/** A token this close to expiry is refreshed before use rather than after a 401. */
export const REFRESH_SKEW_MS = 60_000
/** The token request holds every tab's refresh lock, so it can't wait forever. */
export const REFRESH_TIMEOUT_MS = 20_000

export function refreshLockName(credentialId: string, vendorId: string): string {
  return `zs-connectors-refresh:${credentialId}:${vendorId}`
}

export function isExpiring(connection: ConnectorConnection, now: number): boolean {
  return connection.expiresAt !== null && connection.expiresAt - REFRESH_SKEW_MS <= now
}

type LockRequest = <T>(name: string, fn: () => Promise<T>) => Promise<T>

// Same-tab fallback for a browser without Web Locks: serializes this tab only,
// which is still the common case of one chat turn and one warm-up racing.
const localQueues = new Map<string, Promise<unknown>>()
const localLock: LockRequest = (name, fn) => {
  const prev = localQueues.get(name) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  localQueues.set(
    name,
    run.catch(() => {}),
  )
  return run
}

export function webLock(locks: LockManager | null | undefined): LockRequest {
  if (!locks?.request) return localLock
  return (name, fn) => locks.request(name, { mode: 'exclusive' }, fn) as Promise<never>
}

export function defaultLocks(): LockManager | null {
  return typeof navigator !== 'undefined'
    ? ((navigator as Navigator & { locks?: LockManager }).locks ?? null)
    : null
}

/** Run `fn` holding the vendor's refresh lock (the dev page's Refresh uses this too). */
export function withRefreshLock<T>(
  credentialId: string,
  vendorId: string,
  fn: () => Promise<T>,
  locks: LockManager | null = defaultLocks(),
): Promise<T> {
  return webLock(locks)(refreshLockName(credentialId, vendorId), fn)
}

/**
 * RFC 6749 §6: a refresh response may omit `refresh_token`, meaning "keep the
 * one you have" (the SDK would save it as absent; see probe.ts saveTokens).
 */
export function applyRefreshedTokens(
  connection: ConnectorConnection,
  tokens: StoredOAuthTokens,
  now: number,
): ConnectorConnection {
  const refresh_token = tokens.refresh_token ?? connection.tokens.refresh_token
  return {
    ...connection,
    tokens: {
      ...tokens,
      ...(refresh_token ? { refresh_token } : {}),
      ...(connection.tokens.issuer ? { issuer: connection.tokens.issuer } : {}),
    },
    expiresAt: typeof tokens.expires_in === 'number' ? now + tokens.expires_in * 1000 : null,
    savedAt: now,
  }
}

export type RefreshOutcome =
  | { ok: true; connection: ConnectorConnection; refreshed: boolean }
  | { ok: false; reason: 'disconnected' | 'reauthorize' | 'network' }

export interface RefreshDeps {
  credentialId: string
  vendorId: string
  /** The sealed record as it is now (another tab may have replaced it). */
  load: () => Promise<ConnectorConnection | null>
  save: (connection: ConnectorConnection) => Promise<void>
  /** The refresh_token grant. A rejection that is a TypeError is a network failure. */
  refresh: (connection: ConnectorConnection) => Promise<StoredOAuthTokens>
  onRefreshed?: () => void
  locks?: LockManager | null
  now?: () => number
  timeoutMs?: number
}

// A timeout reads as a network failure: nothing says the grant was refused.
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TypeError('token refresh timed out')), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Get a usable token after `staleAccessToken` failed or is about to expire.
 * Never throws. `reauthorize` means the grant was refused (the refresh token
 * was spent or revoked): only a new Connect fixes that.
 */
export function refreshUnderLock(
  staleAccessToken: string,
  deps: RefreshDeps,
): Promise<RefreshOutcome> {
  const now = deps.now ?? Date.now
  return withRefreshLock(
    deps.credentialId,
    deps.vendorId,
    async (): Promise<RefreshOutcome> => {
      let current: ConnectorConnection | null
      try {
        current = await deps.load()
      } catch {
        return { ok: false, reason: 'network' }
      }
      if (!current) return { ok: false, reason: 'disconnected' }
      if (current.tokens.access_token !== staleAccessToken && !isExpiring(current, now())) {
        return { ok: true, connection: current, refreshed: false }
      }
      if (!current.tokens.refresh_token) return { ok: false, reason: 'reauthorize' }
      let tokens: StoredOAuthTokens
      try {
        tokens = await withTimeout(deps.refresh(current), deps.timeoutMs ?? REFRESH_TIMEOUT_MS)
      } catch (err) {
        return { ok: false, reason: err instanceof TypeError ? 'network' : 'reauthorize' }
      }
      const next = applyRefreshedTokens(current, tokens, now())
      // Sealed inside the lock: once released, another tab must find the new
      // token, because the one it would otherwise spend is already dead.
      try {
        await deps.save(next)
      } catch {
        // The rotated token is live but unsaved; this tab can still use it.
      }
      deps.onRefreshed?.()
      return { ok: true, connection: next, refreshed: true }
    },
    deps.locks === undefined ? defaultLocks() : deps.locks,
  )
}
