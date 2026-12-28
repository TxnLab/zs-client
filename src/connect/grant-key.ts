/**
 * The key ZeroSignal Connect puts on a site's spending grant, and hands the
 * site inside its grant token: a plain Ed25519 seed derived from the rootKey
 * for one network, escrow app, grant and site.
 *
 * Derived rather than random, so connecting again hands over the same token,
 * and any device of the user's can tell which of their grants is a site's
 * without a record of it.
 *
 * The grant's id is what lets a switched-off site have a new key without a
 * record of the old one: the contract numbers grants from a counter that only
 * goes up, so a closed grant's id, and with it its key, never comes back. The
 * app id is in there because another escrow app counts from 1 again, and the
 * network because an app id is only unique on one.
 *
 * Separated from the worker's `derive(info)` by the salt, for the reason
 * ./seed gives.
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import type { Network } from '../algorand/network'
import { canonicalConnectOrigin } from './origin'
import { ConnectDerivationError } from './seed'

// Functions, not constants, for the reason ./seed gives for its salt.
const keySalt = () => new TextEncoder().encode('zerosignal/connect-grant/v1')
const leaseSalt = () => new TextEncoder().encode('zerosignal/connect-grant-lease/v1')

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn

/** Where a grant's number means that grant. */
export interface GrantScope {
  network: Network
  escrowAppId: bigint
}

/** What a site's keys are derived for, besides the grant. */
export interface GrantKeyScope extends GrantScope {
  origin: string
}

// NUL-separated, as no network name, decimal or origin holds a NUL.
function info(scope: GrantScope, ...rest: string[]): Uint8Array {
  if (scope.escrowAppId <= 0n || scope.escrowAppId > MAX_UINT64) {
    throw new ConnectDerivationError(`escrow app id out of range: ${scope.escrowAppId}`)
  }
  return new TextEncoder().encode([scope.network, scope.escrowAppId.toString(), ...rest].join('\0'))
}

function canonical(origin: string): string {
  const found = canonicalConnectOrigin(origin)
  if (found === null) throw new ConnectDerivationError(`not a connectable origin: ${origin}`)
  return found
}

/** The HKDF info of a key on grant `grantId`, a decimal id from 1: `whose` says which key. */
export function grantScopeInfo(scope: GrantScope, grantId: string, whose: string): Uint8Array {
  if (!/^[1-9][0-9]{0,19}$/.test(grantId) || BigInt(grantId) > MAX_UINT64) {
    throw new ConnectDerivationError(`not a grant id: ${grantId}`)
  }
  return info(scope, grantId, whose)
}

/** The seed of the site's key on grant `grantId`, a decimal id from 1. */
export function deriveGrantKeySeed(
  rootKey: Uint8Array,
  scope: GrantKeyScope,
  grantId: string,
): Uint8Array {
  const whose = canonical(scope.origin)
  return hkdf(sha256, rootKey, keySalt(), grantScopeInfo(scope, grantId, whose), 32)
}

/**
 * The lease every group that pays into the site's grants carries. The network
 * admits one transaction per (sender, lease) at a time, so two of them for one
 * site can't both land while the first is still valid. It names no grant, since
 * the two may be about to make one each. Derived, so that a chain reader can't
 * test a site's address against it, as a plain hash would allow.
 */
export function deriveGrantLease(rootKey: Uint8Array, scope: GrantKeyScope): Uint8Array {
  return hkdf(sha256, rootKey, leaseSalt(), info(scope, canonical(scope.origin)), 32)
}
