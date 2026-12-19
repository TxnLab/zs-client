import { describe, expect, it } from 'vitest'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import { getNfdAvatarUrl, getNfdBannerUrl, getNfdBio, ipfsToHttps } from './nfd-media'

function nfd(properties: Nfd['properties']): Nfd {
  return { name: 'belt.algo', properties }
}

describe('ipfsToHttps', () => {
  it('rewrites ipfs:// to the images.nf.domains gateway', () => {
    expect(ipfsToHttps('ipfs://QmCID')).toBe('https://images.nf.domains/ipfs/QmCID')
  })

  it('passes https:// URLs through unchanged', () => {
    expect(ipfsToHttps('https://example.com/a.png')).toBe('https://example.com/a.png')
  })

  it('returns null for nullish input', () => {
    expect(ipfsToHttps(null)).toBeNull()
    expect(ipfsToHttps(undefined)).toBeNull()
  })
})

describe('getNfdAvatarUrl', () => {
  it('prefers userDefined over verified', () => {
    const rec = nfd({
      userDefined: { avatar: 'ipfs://USER' },
      verified: { avatar: 'ipfs://VERIFIED' },
    })
    expect(getNfdAvatarUrl(rec)).toBe('https://images.nf.domains/ipfs/USER')
  })

  it('falls back to verified when userDefined is absent', () => {
    expect(getNfdAvatarUrl(nfd({ verified: { avatar: 'ipfs://V' } }))).toBe(
      'https://images.nf.domains/ipfs/V',
    )
  })

  it('returns null when neither is present', () => {
    expect(getNfdAvatarUrl(nfd({}))).toBeNull()
    expect(getNfdAvatarUrl(null)).toBeNull()
  })
})

describe('getNfdBannerUrl', () => {
  it('rewrites the banner property', () => {
    expect(getNfdBannerUrl(nfd({ userDefined: { banner: 'ipfs://B' } }))).toBe(
      'https://images.nf.domains/ipfs/B',
    )
  })

  it('returns null when absent', () => {
    expect(getNfdBannerUrl(nfd({}))).toBeNull()
  })
})

describe('getNfdBio', () => {
  it('returns the trimmed bio', () => {
    expect(getNfdBio(nfd({ userDefined: { bio: '  hello  ' } }))).toBe('hello')
  })

  it('returns null for empty / whitespace-only bio', () => {
    expect(getNfdBio(nfd({ userDefined: { bio: '   ' } }))).toBeNull()
    expect(getNfdBio(nfd({}))).toBeNull()
  })
})
