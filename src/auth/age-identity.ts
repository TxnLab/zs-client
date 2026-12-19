/**
 * Worker-side derivation of purpose-bound AGE identities from a rootKey.
 *
 * The at-rest hierarchy is: rootKey → HKDF-SHA-256 sub-secret (per `info` string) →
 * ed25519 seed → X25519 scalar → Bech32 AGE identity ("AGE-SECRET-KEY-1...").
 * The construction was validated end-to-end by the age-key-hierarchy spike
 * (cross-purpose decrypt fails because each `info` yields a cryptographically
 * independent identity).
 *
 * Used by the vault worker's `derive` handler; the rootKey never crosses the
 * worker port — only the derived, purpose-bound identity string does.
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { bech32 } from '@scure/base'

const INFO_ENCODER = new TextEncoder()

/**
 * Derive a Bech32-encoded AGE identity (`AGE-SECRET-KEY-1...`) from a 32-byte
 * rootKey and a purpose `info` string. Distinct `info` strings produce
 * cryptographically independent identities — a content-codec identity cannot
 * decrypt material sealed under a different purpose.
 */
export function deriveAgeIdentityFromRootKey(rootKey: Uint8Array, info: string): string {
  const seed = hkdf(sha256, rootKey, undefined, INFO_ENCODER.encode(info), 32)
  // ed25519 seed → X25519 scalar (SHA-512 + RFC 7748 clamp; the same mapping
  // libsodium implements as crypto_sign_ed25519_sk_to_curve25519).
  const x25519Secret = ed25519.utils.toMontgomerySecret(seed)
  seed.fill(0)
  // age-encryption accepts AGE-SECRET-KEY identities only as uppercase Bech32.
  return bech32.encodeFromBytes('AGE-SECRET-KEY-', x25519Secret).toUpperCase()
}
