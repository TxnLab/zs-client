// @vitest-environment node
/**
 * `connectGrantKeys` and `connectGrantSeed` on the session-vault worker: a
 * site's keys on the user's spending grants, always from the PRIMARY slot (the
 * payer's own account), with the HKDF input built worker-side from a canonical
 * origin and the build's own network and escrow app.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real derivation, with every seed it returns kept so a test can check
// what the worker did to its copy afterwards.
const derivedSeeds: Uint8Array[] = []
vi.mock('../connect/grant-key', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connect/grant-key')>()
  return {
    ...actual,
    deriveGrantKeySeed: (...args: Parameters<typeof actual.deriveGrantKeySeed>) => {
      const seed = actual.deriveGrantKeySeed(...args)
      derivedSeeds.push(seed)
      return seed
    },
  }
})

import { __resetEscrowAppIdCacheForTests } from '../algorand/escrow-app-id'
import { deriveGrantKeySeed, deriveGrantLease, type GrantKeyScope } from '../connect/grant-key'
import { deriveSessionMaterial } from './crypto'
import { SessionClient } from './session-client'
import { handleMessage, registerPort } from './worker-protocol'
import type {
  MessagePortLike,
  VaultPortMessage,
  VaultRequest,
  VaultRequestMessage,
} from './worker-protocol'

const PRF_VECTOR = new Uint8Array(32).map((_, i) => (i * 37 + 11) & 0xff)
const AUX_PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art'
const ORIGIN = 'https://app.example.com'
const OTHER = 'https://other.example.com'
const SCOPE: GrantKeyScope = { network: 'testnet', escrowAppId: 1001n, origin: ORIGIN }

class CapturePort implements MessagePortLike {
  messages: VaultPortMessage[] = []
  postMessage(msg: VaultPortMessage): void {
    this.messages.push(msg)
  }
}

let port: CapturePort
let nextId = 1

beforeEach(async () => {
  vi.stubEnv('VITE_ZS_CONNECT', '1')
  vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', ORIGIN)
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', '1001')
  __resetEscrowAppIdCacheForTests()
  port = new CapturePort()
  registerPort(port)
  await send({ type: 'clear' })
  derivedSeeds.length = 0
})

afterEach(() => {
  vi.unstubAllEnvs()
  __resetEscrowAppIdCacheForTests()
})

async function send(req: VaultRequest): Promise<VaultPortMessage> {
  const id = nextId++
  const before = port.messages.length
  handleMessage(port, { id, ...req } as VaultRequestMessage)
  for (let i = 0; i < 200; i++) {
    const reply = port.messages.slice(before).find((m) => 'id' in m && m.id === id)
    if (reply) return reply
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`no reply for id=${id}`)
}

async function loadPrimary(): Promise<Uint8Array> {
  const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
  await send({
    type: 'load',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
    prfBytes: Array.from(PRF_VECTOR),
    loadedAt: Date.now(),
  })
  return rootKey
}

const seedFor = (origin: string, grantId = '7') =>
  ({ type: 'connectGrantSeed', origin, grantId }) as const
const keysFor = (origin: string, grantIds = ['7']) =>
  ({ type: 'connectGrantKeys', origin, grantIds }) as const

describe('worker-protocol connectGrantSeed', () => {
  // A recovery or migration flow holds a second account in the aux slot; a
  // site's key must never come from it.
  it('answers from the primary slot only', async () => {
    expect(await send(seedFor(ORIGIN))).toMatchObject({ type: 'error', kind: 'no-session-key' })
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    expect(await send(seedFor(ORIGIN))).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('returns the seed for this build’s network and escrow, and its public key', async () => {
    const rootKey = await loadPrimary()
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    const reply = await send(seedFor(ORIGIN))
    expect(reply).toMatchObject({ type: 'connectGrantSeed' })
    const { seed, publicKey } = reply as unknown as { seed: number[]; publicKey: number[] }
    expect(new Uint8Array(seed)).toEqual(deriveGrantKeySeed(rootKey, SCOPE, '7'))
    expect(new Uint8Array(publicKey)).toEqual(ed25519.getPublicKey(new Uint8Array(seed)))
  })

  // The reply is posted before the worker zeroes its copy; a zeroed seed on
  // the wire would hand the app an all-zero key.
  it('wipes its copy of the seed, and not the one it replied with', async () => {
    await loadPrimary()
    const reply = await send(seedFor(ORIGIN))
    expect((reply as unknown as { seed: number[] }).seed.some((b) => b !== 0)).toBe(true)
    expect(derivedSeeds).toHaveLength(1)
    expect(derivedSeeds[0].every((b) => b === 0)).toBe(true)
  })

  it.each([
    ['http://app.example.com', '7'],
    [`${ORIGIN}/path`, '7'],
    [ORIGIN, '0'],
    [ORIGIN, '7.5'],
  ])('refuses origin %j grant %j as invalid-connect-request', async (origin, grantId) => {
    await loadPrimary()
    expect(await send(seedFor(origin, grantId))).toMatchObject({
      type: 'error',
      kind: 'invalid-connect-request',
    })
  })

  // The page checks the origin policy before it asks; this is the check a
  // page path that forgot to cannot skip.
  describe('origin policy', () => {
    it('hands out no seed for an origin the build does not list', async () => {
      await loadPrimary()
      const reply = await send(seedFor(OTHER))
      expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
      expect('seed' in reply).toBe(false)
      expect(derivedSeeds).toHaveLength(0)
    })

    it('hands out no seed when the build lists nothing', async () => {
      await loadPrimary()
      vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '')
      expect(await send(seedFor(ORIGIN))).toMatchObject({ kind: 'invalid-connect-request' })
    })

    it('refuses a local origin on mainnet under *, and allows it on testnet', async () => {
      await loadPrimary()
      vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      const local = seedFor('http://localhost:5174')
      expect(await send(local)).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
      vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
      expect(await send(local)).toMatchObject({ type: 'connectGrantSeed' })
    })

    it('judges the canonical origin, as the derivation does', async () => {
      await loadPrimary()
      expect(await send(seedFor('HTTPS://APP.EXAMPLE.COM'))).toMatchObject({
        type: 'connectGrantSeed',
      })
    })
  })
})

describe('worker-protocol connectGrantKeys', () => {
  it('returns the site’s public key on each grant asked about, in order, and its lease', async () => {
    const rootKey = await loadPrimary()
    const reply = await send(keysFor(ORIGIN, ['9', '7']))
    expect(reply).toMatchObject({ type: 'connectGrantKeys' })
    const { keys, lease } = reply as unknown as { keys: number[][]; lease: number[] }
    const expected = ['9', '7'].map((id) =>
      Array.from(ed25519.getPublicKey(deriveGrantKeySeed(rootKey, SCOPE, id))),
    )
    expect(keys).toEqual(expected)
    expect(lease).toEqual(Array.from(deriveGrantLease(rootKey, SCOPE)))
  })

  it('returns the lease with no grant to ask about', async () => {
    await loadPrimary()
    expect(await send(keysFor(ORIGIN, []))).toMatchObject({ type: 'connectGrantKeys', keys: [] })
  })

  it('carries no seed, and wipes every one it derived', async () => {
    await loadPrimary()
    const reply = await send(keysFor(ORIGIN, ['7', '8', '9']))
    expect(Object.keys(reply).sort()).toEqual(['id', 'keys', 'lease', 'type'])
    expect(derivedSeeds).toHaveLength(3)
    expect(derivedSeeds.every((seed) => seed.every((b) => b === 0))).toBe(true)
  })

  // Settings names the grant of an app that has been taken off the list.
  it('answers for an origin the build does not list', async () => {
    await loadPrimary()
    expect(await send(keysFor(OTHER))).toMatchObject({ type: 'connectGrantKeys' })
  })

  it('refuses the whole request for one id that is no grant’s', async () => {
    await loadPrimary()
    const reply = await send(keysFor(ORIGIN, ['7', '0']))
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
    expect(derivedSeeds.every((seed) => seed.every((b) => b === 0))).toBe(true)
  })

  it('answers from the primary slot only', async () => {
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    expect(await send(keysFor(ORIGIN))).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })
})

// The client wired to the real worker handler, as the SharedWorker connects
// them.
describe('SessionClient, a site’s grant keys', () => {
  function connected(): SessionClient {
    const client = new SessionClient()
    const internals = client as unknown as {
      port: unknown
      wireMessages(port: EventTarget): void
    }
    const tab = new EventTarget()
    const worker: MessagePortLike = {
      postMessage: (msg) => tab.dispatchEvent(new MessageEvent('message', { data: msg })),
    }
    registerPort(worker)
    internals.port = { postMessage: (msg: VaultRequestMessage) => handleMessage(worker, msg) }
    internals.wireMessages(tab)
    return client
  }

  it('hands back bytes: the keys and lease, and the one seed asked for', async () => {
    const rootKey = await loadPrimary()
    const client = connected()
    const { keys, lease } = await client.connectGrantKeys(ORIGIN, ['7'])
    const { seed, publicKey } = await client.connectGrantSeed(ORIGIN, '7')
    expect(seed).toEqual(deriveGrantKeySeed(rootKey, SCOPE, '7'))
    expect(publicKey).toEqual(ed25519.getPublicKey(seed))
    expect(keys).toEqual([publicKey])
    expect(lease).toEqual(deriveGrantLease(rootKey, SCOPE))
  })
})
