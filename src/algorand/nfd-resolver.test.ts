import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NfdResolver } from '@txnlab/nfd-sdk/lookup'

import { __resetNfdResolverForTests, getNfdProfileUrl, getNfdResolver } from './nfd-resolver'

beforeEach(() => {
  __resetNfdResolverForTests()
})

describe('getNfdResolver', () => {
  it('returns null on localnet (no NFD registry)', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    expect(getNfdResolver()).toBeNull()
  })

  it('returns an NfdResolver on testnet', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    expect(getNfdResolver()).toBeInstanceOf(NfdResolver)
  })

  it('returns an NfdResolver on mainnet', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    expect(getNfdResolver()).toBeInstanceOf(NfdResolver)
  })

  it('caches the resolver across calls', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    expect(getNfdResolver()).toBe(getNfdResolver())
  })

  it('caches the null result on localnet', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    expect(getNfdResolver()).toBeNull()
    // A second call must not re-resolve config; still null, same path.
    expect(getNfdResolver()).toBeNull()
  })

  it('rebuilds after __resetNfdResolverForTests', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    const before = getNfdResolver()
    __resetNfdResolverForTests()
    const after = getNfdResolver()
    expect(after).not.toBe(before)
  })
})

describe('getNfdProfileUrl', () => {
  it('builds a mainnet profile URL', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    expect(getNfdProfileUrl('belt.algo')).toBe('https://app.nf.domains/name/belt.algo')
  })

  it('builds a testnet profile URL', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    expect(getNfdProfileUrl('belt.algo')).toBe('https://app.testnet.nf.domains/name/belt.algo')
  })

  it('returns null on localnet', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    expect(getNfdProfileUrl('belt.algo')).toBeNull()
  })

  it('encodes the name', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    expect(getNfdProfileUrl('a b.algo')).toBe('https://app.nf.domains/name/a%20b.algo')
  })
})
