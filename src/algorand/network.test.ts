// @vitest-environment node
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { genesisHashBase64Of, genesisHashOf } from './network'

// The values algod reports in its suggested params. The Connect worker signs a
// tombstone call only on the network its build names, by this hash, so a typo
// here would refuse every revoke on that network.
describe('genesisHashOf', () => {
  it.each([
    ['mainnet', 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='],
    ['testnet', 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='],
  ] as const)('gives %s its 32-byte genesis hash', (network, base64) => {
    expect(genesisHashBase64Of(network)).toBe(base64)
    const bytes = genesisHashOf(network)
    expect(bytes).toHaveLength(32)
    expect(algosdk.bytesToBase64(bytes!)).toBe(base64)
  })

  it('hands out a fresh copy each call', () => {
    const first = genesisHashOf('mainnet')!
    first.fill(0)
    expect(algosdk.bytesToBase64(genesisHashOf('mainnet')!)).toBe(
      'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
    )
  })

  // A localnet reset makes a new genesis, so there is none to pin.
  it('has none for localnet', () => {
    expect(genesisHashBase64Of('localnet')).toBeNull()
    expect(genesisHashOf('localnet')).toBeNull()
  })
})
