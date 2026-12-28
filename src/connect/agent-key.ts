/**
 * The keys on a spending grant the user made themselves, for a CI job, a
 * server or any other agent: plain Ed25519 seeds derived from the rootKey for
 * one network, escrow app, grant and key number.
 *
 * Derived rather than random, so the user can be shown a key's token again
 * without it being kept anywhere, and any device of theirs can tell which of
 * their grants they made and which key is which.
 *
 * **A number is never used twice on a grant.** The contract lets a deleted key
 * be added again, and its token may have been what leaked. Numbers only go up
 * (./agent-keys), and the highest one used stays on the grant to say so.
 *
 * Its own salt, for the reason ./seed gives: with the site keys' it would take
 * only an origin that looks like a number to reach one from the other.
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { type GrantScope, grantScopeInfo } from './grant-key'
import { ConnectDerivationError } from './seed'

// A function, not a constant, for the reason ./seed gives for its salt.
const agentSalt = () => new TextEncoder().encode('zerosignal/agent-grant/v1')

/** Keys a grant can have over its life. A device looks for each of them on a grant it doesn't know. */
export const MAX_AGENT_KEYS = 256

/** The seed of key `index` (from 0) on grant `grantId`, a decimal id from 1. */
export function deriveAgentKeySeed(
  rootKey: Uint8Array,
  scope: GrantScope,
  grantId: string,
  index: number,
): Uint8Array {
  if (!Number.isInteger(index) || index < 0 || index >= MAX_AGENT_KEYS) {
    throw new ConnectDerivationError(`agent key out of range: ${index}`)
  }
  return hkdf(sha256, rootKey, agentSalt(), grantScopeInfo(scope, grantId, index.toString()), 32)
}
