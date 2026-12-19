import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { describe, expect, it, vi } from 'vitest'

// The real HKDF, with every output kept so a test can check what the caller
// did to it afterwards.
const hkdfOutputs: Uint8Array[] = []
vi.mock('@noble/hashes/hkdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/hashes/hkdf.js')>()
  return {
    ...actual,
    hkdf: (...args: Parameters<typeof actual.hkdf>) => {
      const out = actual.hkdf(...args)
      hkdfOutputs.push(out)
      return out
    },
  }
})

import { deriveConnectTombstonePublicKey, deriveConnectTombstoneSeed } from './tombstone'
import { ConnectDerivationError, deriveConnectSeed } from './seed'

const ROOT = new Uint8Array(96).map((_, i) => i)
const ORIGIN = 'https://app.example.com'

describe('deriveConnectTombstonePublicKey', () => {
  // A revoked generation is known only by its tombstone key's box, so a change
  // to the salt, the info layout or the hash makes every revoked key read as
  // live again. HKDF computed with Python's hmac/hashlib (RFC 5869), the public
  // key with openssl.
  it('matches the pinned vector', () => {
    expect(bytesToHex(deriveConnectTombstonePublicKey(ROOT, ORIGIN, 0))).toBe(
      '082e49b7a0548b23e2c40bbc955ba759bbf92b119eac8e96edcca1eed9aad751',
    )
    expect(bytesToHex(deriveConnectTombstonePublicKey(ROOT, ORIGIN, 1))).toBe(
      'f6d9e5fa40c8444abaae847c429118b04d17a40ba59c81e83b5e371ebf23cbc4',
    )
  })

  // The tombstone's seed is a signing key for the revocation record; only its
  // public half is meant to exist once the box name is known.
  it('wipes the tombstone seed once it has the public key', () => {
    hkdfOutputs.length = 0
    deriveConnectTombstonePublicKey(ROOT, ORIGIN, 0)
    expect(hkdfOutputs).toHaveLength(1)
    expect(hkdfOutputs[0].every((b) => b === 0)).toBe(true)
  })

  // The app holds the card key; were it also a tombstone key, the record would
  // no longer be one only the rootKey's holder can write.
  it('is not the card key of any nearby generation', () => {
    const tombstone = deriveConnectTombstonePublicKey(ROOT, ORIGIN, 0)
    for (const generation of [0, 1, 2]) {
      const card = ed25519.getPublicKey(deriveConnectSeed(ROOT, ORIGIN, generation))
      expect(tombstone).not.toEqual(card)
    }
  })

  it('differs per origin, generation and rootKey', () => {
    const base = bytesToHex(deriveConnectTombstonePublicKey(ROOT, ORIGIN, 0))
    const others = [
      deriveConnectTombstonePublicKey(ROOT, 'https://other.example.com', 0),
      deriveConnectTombstonePublicKey(ROOT, `${ORIGIN}:8443`, 0),
      deriveConnectTombstonePublicKey(ROOT, ORIGIN, 1),
      deriveConnectTombstonePublicKey(
        ROOT.map((b) => b ^ 1),
        ORIGIN,
        0,
      ),
    ].map(bytesToHex)
    expect(new Set([base, ...others]).size).toBe(5)
  })

  it('gives one origin one tombstone key however it is cased', () => {
    expect(deriveConnectTombstonePublicKey(ROOT, 'HTTPS://APP.example.com', 0)).toEqual(
      deriveConnectTombstonePublicKey(ROOT, ORIGIN, 0),
    )
  })

  it.each([
    ['http://app.example.com', 0],
    [`${ORIGIN}/`, 0],
    [ORIGIN, -1],
    [ORIGIN, 0.5],
  ])('refuses origin %j generation %j', (origin, generation) => {
    expect(() => deriveConnectTombstonePublicKey(ROOT, origin, generation)).toThrow(
      ConnectDerivationError,
    )
  })
})

describe('deriveConnectTombstoneSeed', () => {
  // The worker signs the revoke with this seed; the generation walk reads the
  // box by the public key. If they parted, a revoke would write a box the walk
  // never reads.
  it('is the seed of the pinned tombstone key', () => {
    const seed = deriveConnectTombstoneSeed(ROOT, ORIGIN, 0)
    expect(bytesToHex(ed25519.getPublicKey(seed))).toBe(
      '082e49b7a0548b23e2c40bbc955ba759bbf92b119eac8e96edcca1eed9aad751',
    )
    expect(ed25519.getPublicKey(deriveConnectTombstoneSeed(ROOT, ORIGIN, 1))).toEqual(
      deriveConnectTombstonePublicKey(ROOT, ORIGIN, 1),
    )
  })

  it('is not the card seed of the same origin and generation', () => {
    expect(deriveConnectTombstoneSeed(ROOT, ORIGIN, 0)).not.toEqual(
      deriveConnectSeed(ROOT, ORIGIN, 0),
    )
  })

  it.each([
    ['http://app.example.com', 0],
    [ORIGIN, -1],
  ])('refuses origin %j generation %j', (origin, generation) => {
    expect(() => deriveConnectTombstoneSeed(ROOT, origin, generation)).toThrow(
      ConnectDerivationError,
    )
  })
})
