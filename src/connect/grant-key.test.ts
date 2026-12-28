import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { bech32 } from '@scure/base'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { deriveGrantKeySeed, deriveGrantLease, type GrantKeyScope } from './grant-key'
import { ConnectDerivationError, deriveConnectSeed } from './seed'

const ROOT = new Uint8Array(96).map((_, i) => i)
const ORIGIN = 'https://app.example.com'
const SCOPE: GrantKeyScope = { network: 'mainnet', escrowAppId: 3628061142n, origin: ORIGIN }

describe('deriveGrantKeySeed', () => {
  // The app holds this key, and Settings knows a grant for a site's by it: a
  // change to the salt, the info layout or the hash orphans every connected
  // app, whose next connect would make a second grant. Computed independently
  // with Python's hmac/hashlib (RFC 5869).
  it('matches the pinned vectors', () => {
    expect(bytesToHex(deriveGrantKeySeed(ROOT, SCOPE, '7'))).toBe(
      '48354e52db4242daf6cb85ad34462c8210c431ca545b4ba4844181ffcb17eee5',
    )
    const testnet = { ...SCOPE, network: 'testnet', escrowAppId: 765860477n } as const
    expect(bytesToHex(deriveGrantKeySeed(ROOT, testnet, '18446744073709551615'))).toBe(
      '3261c754cf2e147c751e2eb795be739904475a0c802aa4053a5e181d02f51e91',
    )
  })

  it('gives one origin one key however it is cased', () => {
    const shouted = { ...SCOPE, origin: 'HTTPS://APP.example.com' }
    expect(deriveGrantKeySeed(ROOT, shouted, '7')).toEqual(deriveGrantKeySeed(ROOT, SCOPE, '7'))
  })

  it('gives each grant, site, network, escrow and rootKey its own key', () => {
    const seeds = [
      deriveGrantKeySeed(ROOT, SCOPE, '7'),
      deriveGrantKeySeed(ROOT, SCOPE, '8'),
      deriveGrantKeySeed(ROOT, { ...SCOPE, origin: `${ORIGIN}:8443` }, '7'),
      deriveGrantKeySeed(ROOT, { ...SCOPE, network: 'testnet' }, '7'),
      deriveGrantKeySeed(ROOT, { ...SCOPE, escrowAppId: 3628061143n }, '7'),
      deriveGrantKeySeed(
        ROOT.map((b) => b ^ 1),
        SCOPE,
        '7',
      ),
    ].map(bytesToHex)
    expect(new Set(seeds).size).toBe(seeds.length)
  })

  // The digits of the app id and the grant id sit side by side in the info.
  it('does not let an app id and a grant id run together', () => {
    const a = deriveGrantKeySeed(ROOT, { ...SCOPE, escrowAppId: 11n }, '1')
    const b = deriveGrantKeySeed(ROOT, { ...SCOPE, escrowAppId: 1n }, '11')
    expect(a).not.toEqual(b)
  })

  it('is not the key an earlier version gave the same site', () => {
    expect(deriveGrantKeySeed(ROOT, SCOPE, '1')).not.toEqual(deriveConnectSeed(ROOT, ORIGIN, 1))
  })

  // The worker's `derive(info)` takes any info and returns a scalar an
  // Ed25519 key could sign with. The salt, not the info, keeps it from a
  // site's key.
  it('is out of reach of derive(info), for the info it uses', () => {
    const info = ['mainnet', '3628061142', '7', ORIGIN].join('\0')
    const scalar = bytesToHex(
      ed25519.utils.toMontgomerySecret(deriveGrantKeySeed(ROOT, SCOPE, '7')),
    )
    for (const asked of [info, `zerosignal/connect-grant/v1${info}`]) {
      const identity = deriveAgeIdentityFromRootKey(ROOT, asked)
      expect(bytesToHex(bech32.decodeToBytes(identity.toLowerCase()).bytes)).not.toBe(scalar)
    }
  })

  it.each(['0', '07', '-1', '1.5', '', ' 7', '7n', '18446744073709551616'])(
    'refuses the grant id %j',
    (id) => {
      expect(() => deriveGrantKeySeed(ROOT, SCOPE, id)).toThrow(ConnectDerivationError)
    },
  )

  it.each([
    ['an origin that is not connectable', { origin: 'http://app.example.com' }],
    ['an origin with a path', { origin: `${ORIGIN}/` }],
    ['no escrow app', { escrowAppId: 0n }],
    ['an escrow app past uint64', { escrowAppId: 1n << 64n }],
  ])('refuses %s', (_name, over) => {
    expect(() => deriveGrantKeySeed(ROOT, { ...SCOPE, ...over }, '7')).toThrow(
      ConnectDerivationError,
    )
    expect(() => deriveGrantLease(ROOT, { ...SCOPE, ...over })).toThrow(ConnectDerivationError)
  })
})

describe('deriveGrantLease', () => {
  it('matches the pinned vector', () => {
    expect(bytesToHex(deriveGrantLease(ROOT, SCOPE))).toBe(
      '3e585c90661a232969a54be4d4f4f1e3b6e80fa59c162aa3bb7461d8bda30975',
    )
  })

  // It is what stops two popups making a grant each for one site, so it must
  // be one per site, and never the same for two.
  it('is one per site', () => {
    const other = { ...SCOPE, origin: 'https://other.example.com' }
    expect(deriveGrantLease(ROOT, other)).not.toEqual(deriveGrantLease(ROOT, SCOPE))
    expect(deriveGrantLease(ROOT, SCOPE)).toHaveLength(32)
  })
})
