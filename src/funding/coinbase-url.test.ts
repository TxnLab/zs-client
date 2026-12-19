import { describe, expect, it } from 'vitest'
import algosdk from 'algosdk'

import { buildOnrampUrl, partnerUserRefFromAddress } from './coinbase-url'
import { addressToOnrampUserRef } from './onramp/user-ref'
import { base64Decode } from '../lib/encoding'

// A real 58-char Algorand address (algosdk zero-address).
const ADDRESS = algosdk.encodeAddress(new Uint8Array(32))

function base64urlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4))
  return base64Decode(s.replace(/-/g, '+').replace(/_/g, '/') + pad)
}

describe('partnerUserRefFromAddress', () => {
  // The helper now lives in onramp/user-ref.ts (Unifold's `externalUserId`
  // wants the same ref); this name stays as a re-export for the Coinbase
  // call sites. Guard the alias so a refactor can't silently drop it.
  it('re-exports addressToOnrampUserRef', () => {
    expect(partnerUserRefFromAddress).toBe(addressToOnrampUserRef)
  })

  it('stays within Coinbase 50-char partnerUserId limit', () => {
    expect(ADDRESS.length).toBe(58)
    const ref = partnerUserRefFromAddress(ADDRESS)
    expect(ref.length).toBeLessThanOrEqual(50)
    expect(ref.length).toBe(43)
  })

  it('is URL-safe (base64url, no padding)', () => {
    const ref = partnerUserRefFromAddress(ADDRESS)
    expect(ref).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('is deterministic', () => {
    expect(partnerUserRefFromAddress(ADDRESS)).toBe(partnerUserRefFromAddress(ADDRESS))
  })

  it('round-trips back to the original address', () => {
    const ref = partnerUserRefFromAddress(ADDRESS)
    const publicKey = base64urlToBytes(ref)
    expect(algosdk.encodeAddress(publicKey)).toBe(ADDRESS)
  })
})

describe('buildOnrampUrl', () => {
  it('uses the shortened ref as partnerUserId', () => {
    const url = buildOnrampUrl({
      sessionToken: 'tok',
      presetFiatAmount: 25,
      partnerUserId: partnerUserRefFromAddress(ADDRESS),
    })
    const partnerUserId = new URL(url).searchParams.get('partnerUserId')
    expect(partnerUserId).toBe(partnerUserRefFromAddress(ADDRESS))
    expect(partnerUserId!.length).toBeLessThanOrEqual(50)
  })
})
