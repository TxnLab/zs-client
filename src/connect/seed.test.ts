import { ed25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { bech32 } from '@scure/base'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { ConnectDerivationError, MAX_CONNECT_GENERATION, deriveConnectSeed } from './seed'

const ROOT = new Uint8Array(96).map((_, i) => i)
const ORIGIN = 'https://app.example.com'

describe('deriveConnectSeed', () => {
  // A funded app account is reachable only by re-deriving this exact key, so
  // any change to the salt, the info layout or the hash strands every app's
  // funds. Computed independently with Python's hmac/hashlib (RFC 5869).
  it('matches the pinned vector', () => {
    expect(bytesToHex(deriveConnectSeed(ROOT, ORIGIN, 0))).toBe(
      '5778befaa508415a7fecf06f5e852613220491215d5f0375070d40641e056c72',
    )
    expect(bytesToHex(deriveConnectSeed(ROOT, ORIGIN, 1))).toBe(
      '95d1b888d349516c4ff12f1c416f8b74d1aff07a9fe77a5fecd4504eb210a7d4',
    )
  })

  it('gives one origin one key however it is cased', () => {
    expect(deriveConnectSeed(ROOT, 'HTTPS://APP.example.com', 0)).toEqual(
      deriveConnectSeed(ROOT, ORIGIN, 0),
    )
  })

  it('gives each origin, generation and rootKey its own key', () => {
    const base = bytesToHex(deriveConnectSeed(ROOT, ORIGIN, 0))
    const others = [
      deriveConnectSeed(ROOT, 'https://other.example.com', 0),
      deriveConnectSeed(ROOT, 'https://app.example.com:8443', 0),
      deriveConnectSeed(ROOT, ORIGIN, 1),
      deriveConnectSeed(
        ROOT.map((b) => b ^ 1),
        ORIGIN,
        0,
      ),
    ].map(bytesToHex)
    expect(new Set([base, ...others]).size).toBe(5)
  })

  // The worker's `derive(info)` takes any info and returns the X25519 form of
  // HKDF(rootKey, no salt, info), which is the clamped scalar an Ed25519 key
  // signs with. Were the connect key separated by info alone, `derive` with
  // the connect info would hand out a working signing key for the app.
  it('is out of reach of derive(info), for the info it uses', () => {
    const connectScalar = ed25519.utils.toMontgomerySecret(deriveConnectSeed(ROOT, ORIGIN, 0))
    for (const info of [`${ORIGIN}\0${0}`, `zerosignal/connect/v1${ORIGIN}\0${0}`]) {
      const identity = deriveAgeIdentityFromRootKey(ROOT, info)
      const scalar = bech32.decodeToBytes(identity.toLowerCase()).bytes
      expect(bytesToHex(scalar)).not.toBe(bytesToHex(connectScalar))
    }
    // And the guard is the salt, not luck: the same HKDF without it is what
    // derive would compute.
    const unsalted = hkdf(sha256, ROOT, undefined, new TextEncoder().encode(`${ORIGIN}\0${0}`), 32)
    expect(bytesToHex(unsalted)).not.toBe(bytesToHex(deriveConnectSeed(ROOT, ORIGIN, 0)))
  })

  it('refuses an origin that is not connectable', () => {
    expect(() => deriveConnectSeed(ROOT, 'http://app.example.com', 0)).toThrow(
      ConnectDerivationError,
    )
    expect(() => deriveConnectSeed(ROOT, `${ORIGIN}/`, 0)).toThrow(ConnectDerivationError)
  })

  it.each([-1, 0.5, Number.NaN, MAX_CONNECT_GENERATION + 1])(
    'refuses generation %s',
    (generation) => {
      expect(() => deriveConnectSeed(ROOT, ORIGIN, generation)).toThrow(ConnectDerivationError)
    },
  )

  it('accepts the generation bounds', () => {
    expect(() => deriveConnectSeed(ROOT, ORIGIN, 0)).not.toThrow()
    expect(() => deriveConnectSeed(ROOT, ORIGIN, MAX_CONNECT_GENERATION)).not.toThrow()
  })
})
