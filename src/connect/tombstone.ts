/**
 * The tombstone key for one (origin, generation): the key whose escrow box
 * (`r` and that key, the protocol's `tombstoneBoxKey`) records that
 * generation as revoked. The contract writes that box only for a
 * `setTombstone` call this key signed, and nothing deletes one, so the box
 * exists exactly when the rootKey's holder revoked.
 *
 * The card account cannot carry this record itself. The app holds the card's
 * key, so anything written on the card (a rekey above all) can be undone by
 * whoever held the key: rekey away before the user revokes, rekey back after,
 * and the card reads as never revoked. The tombstone key is derived under its
 * own salt and is never handed out, so only the rootKey's holder can write
 * its record.
 *
 * Its account need never exist on chain: it sends the app call with a fee of
 * 0, so it has nothing to hold. Only its public key is read, as the box's
 * name, and ALGO anyone sends that address changes nothing.
 *
 * In the app the call is signed in the session worker under the tombstone's
 * own rule (./tombstone-rule), so the seed never crosses the worker's port,
 * and the worker wipes it after each signature.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { connectInfo } from './seed'

// A function for the reason ./seed gives for its salt. Not the earlier
// marker's salt: a marker revoked in testing was rekeyed away, so its own key
// can no longer sign for it, and a tombstone under that key could never be
// written.
const tombstoneSalt = () => new TextEncoder().encode('zerosignal/connect-tombstone/v1')

/** The tombstone's Ed25519 seed. The caller wipes it once it has signed. */
export function deriveConnectTombstoneSeed(
  rootKey: Uint8Array,
  origin: string,
  generation: number,
): Uint8Array {
  return hkdf(sha256, rootKey, tombstoneSalt(), connectInfo(origin, generation), 32)
}

export function deriveConnectTombstonePublicKey(
  rootKey: Uint8Array,
  origin: string,
  generation: number,
): Uint8Array {
  const seed = deriveConnectTombstoneSeed(rootKey, origin, generation)
  try {
    return ed25519.getPublicKey(seed)
  } finally {
    seed.fill(0)
  }
}
