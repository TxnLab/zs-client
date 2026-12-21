// @vitest-environment node
import { resolveNetwork as resolveSdkNetwork } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { genesisHashBase64Of, genesisHashOf, parseNetwork } from './network'

describe('parseNetwork', () => {
  it('reads unset as mainnet', () => {
    expect(parseNetwork(undefined)).toBe('mainnet')
  })

  // A GitHub Actions variable that isn't defined reaches the build as ''.
  it('reads blank as mainnet', () => {
    expect(parseNetwork('')).toBe('mainnet')
  })

  it.each([
    ['localnet', 'localnet'],
    ['TestNet', 'testnet'],
    ['MAINNET', 'mainnet'],
  ] as const)('reads %s as %s', (raw, network) => {
    expect(parseNetwork(raw)).toBe(network)
  })

  it.each(['betanet', ' mainnet', 'mainnet '])('refuses %j', (raw) => {
    expect(() => parseNetwork(raw)).toThrow(/VITE_ALGOD_NETWORK must be localnet\|testnet\|mainnet/)
  })
})

// vite.config.ts builds against these when no app id is set. Connect keeps its
// switch-off records in the escrow app the build names, so an SDK bump that
// moves mainnet's would make every revoked app key read as live again. Such a
// move has to be a deliberate edit here, not a side effect of the pin.
describe('the SDK’s preset escrow apps', () => {
  it.each([
    ['mainnet', 3628061142n],
    ['testnet', 765860477n],
  ] as const)('has %s at %s', (network, appId) => {
    expect(resolveSdkNetwork({ network }).escrowAppId).toBe(appId)
  })
})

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
