import algosdk from 'algosdk'
import { base64Encode } from '../../lib/encoding'

/**
 * Derive a stable, URL-safe, opaque reference from an Algorand address.
 *
 * Both on-ramps want a per-user id that is *not* the raw 58-char address:
 * Coinbase caps `partnerUserId` at 50 chars, and Unifold's `externalUserId`
 * is an arbitrary correlation key. Take the address's 32-byte public key and
 * base64url it (no padding → 43 chars). Reversible via `algosdk.encodeAddress`.
 *
 * This is *not* a privacy measure. The raw address still travels to the
 * provider as `recipientAddress` / the on-ramp destination — it has to, that's
 * where the funds go. The ref only avoids duplicating it as an identifier.
 */
export function addressToOnrampUserRef(address: string): string {
  const { publicKey } = algosdk.decodeAddress(address)
  return base64Encode(publicKey).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
