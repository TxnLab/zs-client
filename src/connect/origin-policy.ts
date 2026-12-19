/**
 * Which app origins may connect in this build: `VITE_ZS_CONNECT_ORIGINS`, a
 * comma-separated list of origins, or `*` for any. A card's key lets the app
 * move the card's whole balance anywhere, so the pilot decides who gets one;
 * unset refuses every origin, so a build that forgets the variable hands out
 * nothing.
 */
import type { Network } from '../algorand/algod'
import { canonicalConnectOrigin, isLocalConnectOrigin } from './origin'

export type ConnectOriginPolicy =
  | { kind: 'none' }
  | { kind: 'any' }
  | { kind: 'list'; origins: ReadonlySet<string> }

/**
 * An entry that is not a canonical origin is dropped, never fixed up: the
 * origin it was meant to name is then refused, which is the safe way for a
 * typo to fail.
 */
export function parseConnectOriginPolicy(raw: string | undefined): ConnectOriginPolicy {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  if (entries.length === 0) return { kind: 'none' }
  if (entries.includes('*')) return { kind: 'any' }
  const origins = new Set<string>()
  for (const entry of entries) {
    const origin = canonicalConnectOrigin(entry)
    if (origin !== null) origins.add(origin)
  }
  return origins.size === 0 ? { kind: 'none' } : { kind: 'list', origins }
}

export function connectOriginPolicy(): ConnectOriginPolicy {
  return parseConnectOriginPolicy(import.meta.env.VITE_ZS_CONNECT_ORIGINS as string | undefined)
}

/**
 * `origin` must already be canonical (`canonicalConnectOrigin`), as a parsed
 * request's is.
 *
 * A local origin (`isLocalConnectOrigin`) is refused on mainnet whatever the
 * policy says: one such origin is every app run on that port, and they would
 * share one funded key.
 */
export function connectOriginAllowed(
  origin: string,
  policy: ConnectOriginPolicy,
  network: Network,
): boolean {
  if (network === 'mainnet' && isLocalConnectOrigin(origin)) return false
  switch (policy.kind) {
    case 'none':
      return false
    case 'any':
      return true
    case 'list':
      return policy.origins.has(origin)
  }
}
