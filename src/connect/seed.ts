/**
 * The per-app key ZeroSignal Connect hands an app: a plain Ed25519 seed,
 * derived from the rootKey for one app origin and one generation.
 *
 * A plain seed rather than an XHD child: it is a valid key on every rail the
 * SDK pays on (an Algorand address and a Solana address are both a raw Ed25519
 * public key), so the handoff never needs a second scheme, and no BIP32
 * soft-derivation path links it back to the rootKey.
 *
 * The salt is the domain separation from `derive` (age-identity.ts), and it has
 * to be the salt, not a prefix on `info`. `derive` runs HKDF with no salt and a
 * caller-chosen `info`, then hands back the X25519 form of the seed, which is
 * the same clamped scalar the Ed25519 key signs with. Separated by `info`
 * alone, `derive('<connect info>')` would return a working signing key for any
 * app's grant. A different salt gives a different PRK, so no `info` reaches
 * these bytes through `derive`.
 *
 * `generation` exists for revoke: a key derived from the origin alone is the
 * same key forever, so anyone who ever held it could drain every later top-up.
 * Revoking moves the app to the next generation.
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'

import { canonicalConnectOrigin } from './origin'

// A function, not a module constant: an encode call at module scope is a side
// effect the bundler keeps, and the salt would then ship in the worker of a
// build without the flag.
const connectSalt = () => new TextEncoder().encode('zerosignal/connect/v1')

export const MAX_CONNECT_GENERATION = 0xffff_ffff

export class ConnectDerivationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConnectDerivationError'
  }
}

/** The HKDF info for one (origin, generation); NUL-separated, as no origin holds a NUL. */
export function connectInfo(origin: string, generation: number): Uint8Array {
  const canonical = canonicalConnectOrigin(origin)
  if (canonical === null) throw new ConnectDerivationError(`not a connectable origin: ${origin}`)
  if (!Number.isInteger(generation) || generation < 0 || generation > MAX_CONNECT_GENERATION) {
    throw new ConnectDerivationError(`generation out of range: ${generation}`)
  }
  return new TextEncoder().encode(`${canonical}\0${generation}`)
}

export function deriveConnectSeed(
  rootKey: Uint8Array,
  origin: string,
  generation: number,
): Uint8Array {
  return hkdf(sha256, rootKey, connectSalt(), connectInfo(origin, generation), 32)
}
