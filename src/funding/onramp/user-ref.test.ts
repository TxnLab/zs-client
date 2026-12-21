import { describe, expect, it } from 'vitest'
import algosdk from 'algosdk'

import { addressToOnrampUserRef } from './user-ref'
import { base64Decode } from '../../lib/encoding'

// A real 58-char Algorand address (algosdk zero-address).
const ADDRESS = algosdk.encodeAddress(new Uint8Array(32))

function base64urlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  return base64Decode(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
}

describe('addressToOnrampUserRef', () => {
  it('is a 43-char ref, shorter than the address', () => {
    expect(ADDRESS.length).toBe(58)
    const ref = addressToOnrampUserRef(ADDRESS)
    expect(ref.length).toBe(43)
  })

  it('is URL-safe (base64url, no padding)', () => {
    expect(addressToOnrampUserRef(ADDRESS)).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('is deterministic', () => {
    expect(addressToOnrampUserRef(ADDRESS)).toBe(addressToOnrampUserRef(ADDRESS))
  })

  it('round-trips back to the original address', () => {
    const publicKey = base64urlToBytes(addressToOnrampUserRef(ADDRESS))
    expect(algosdk.encodeAddress(publicKey)).toBe(ADDRESS)
  })

  it('distinguishes different addresses', () => {
    const other = algosdk.encodeAddress(Uint8Array.from({ length: 32 }, (_, i) => i))
    expect(addressToOnrampUserRef(other)).not.toBe(addressToOnrampUserRef(ADDRESS))
  })
})
