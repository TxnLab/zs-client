import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { bech32 } from '@scure/base'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { deriveAgentKeySeed, MAX_AGENT_KEYS } from './agent-key'
import { deriveGrantKeySeed, type GrantScope } from './grant-key'
import { ConnectDerivationError } from './seed'

const ROOT = new Uint8Array(96).map((_, i) => i)
const SCOPE: GrantScope = { network: 'mainnet', escrowAppId: 3628061142n }

describe('deriveAgentKeySeed', () => {
  // The secret a CI job holds, and what a device knows the user's own grants
  // by: a change to the salt, the info layout or the hash leaves every one of
  // them unnamed, with a secret that can't be shown again. Computed
  // independently with Python's hmac/hashlib (RFC 5869).
  it('matches the pinned vectors', () => {
    expect(bytesToHex(deriveAgentKeySeed(ROOT, SCOPE, '7', 0))).toBe(
      '02cf73200e46ff35466944d5e5163b998d721a422497f8524a25f068c0592082',
    )
    const testnet = { network: 'testnet', escrowAppId: 765860477n } as const
    expect(bytesToHex(deriveAgentKeySeed(ROOT, testnet, '18446744073709551615', 255))).toBe(
      '0e6d31a20d8f76408a2d5182d854859b3509531bc791fc55475c9451effda12a',
    )
  })

  it('gives each key number, grant, network, escrow and rootKey its own key', () => {
    const seeds = [
      deriveAgentKeySeed(ROOT, SCOPE, '7', 0),
      deriveAgentKeySeed(ROOT, SCOPE, '7', 1),
      deriveAgentKeySeed(ROOT, SCOPE, '8', 0),
      // The digits of the grant and the key number sit side by side.
      deriveAgentKeySeed(ROOT, SCOPE, '71', 1),
      deriveAgentKeySeed(ROOT, SCOPE, '7', 11),
      deriveAgentKeySeed(ROOT, { ...SCOPE, network: 'testnet' }, '7', 0),
      deriveAgentKeySeed(ROOT, { ...SCOPE, escrowAppId: 3628061143n }, '7', 0),
      deriveAgentKeySeed(
        ROOT.map((b) => b ^ 1),
        SCOPE,
        '7',
        0,
      ),
    ].map(bytesToHex)
    expect(new Set(seeds).size).toBe(seeds.length)
  })

  it('is no site’s key on the same grant', () => {
    const site = { ...SCOPE, origin: 'https://app.example.com' }
    expect(deriveAgentKeySeed(ROOT, SCOPE, '7', 0)).not.toEqual(deriveGrantKeySeed(ROOT, site, '7'))
  })

  // The worker's `derive(info)` takes any info and returns a scalar an
  // Ed25519 key could sign with. The salt, not the info, keeps it from these.
  it('is out of reach of derive(info), for the info it uses', () => {
    const info = ['mainnet', '3628061142', '7', '0'].join('\0')
    const scalar = bytesToHex(
      ed25519.utils.toMontgomerySecret(deriveAgentKeySeed(ROOT, SCOPE, '7', 0)),
    )
    for (const asked of [info, `zerosignal/agent-grant/v1${info}`]) {
      const identity = deriveAgeIdentityFromRootKey(ROOT, asked)
      const { words } = bech32.decode(identity.toLowerCase() as `${string}1${string}`, false)
      expect(bytesToHex(bech32.fromWords(words))).not.toBe(scalar)
    }
  })

  it.each([-1, 0.5, Number.NaN, MAX_AGENT_KEYS])('refuses key number %d', (index) => {
    expect(() => deriveAgentKeySeed(ROOT, SCOPE, '7', index)).toThrow(ConnectDerivationError)
  })

  it.each(['0', '07', '-1', '7.5', '', '18446744073709551616'])('refuses grant %j', (grantId) => {
    expect(() => deriveAgentKeySeed(ROOT, SCOPE, grantId, 0)).toThrow(ConnectDerivationError)
  })

  it.each([0n, -1n, 1n << 64n])('refuses escrow app %d', (escrowAppId) => {
    expect(() => deriveAgentKeySeed(ROOT, { ...SCOPE, escrowAppId }, '7', 0)).toThrow(
      ConnectDerivationError,
    )
  })
})
