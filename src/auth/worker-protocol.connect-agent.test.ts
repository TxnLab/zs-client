// @vitest-environment node
/**
 * `connectAgentKeys` and `connectAgentSeed` on the session-vault worker: the
 * keys of a spending grant the user made themselves, always from the PRIMARY
 * slot (the payer's own account), for the build's own network and escrow app.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real derivation, with every seed it returns kept so a test can check
// what the worker did to its copy afterwards.
const derivedSeeds: Uint8Array[] = []
vi.mock('../connect/agent-key', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connect/agent-key')>()
  return {
    ...actual,
    deriveAgentKeySeed: (...args: Parameters<typeof actual.deriveAgentKeySeed>) => {
      const seed = actual.deriveAgentKeySeed(...args)
      derivedSeeds.push(seed)
      return seed
    },
  }
})

import { __resetEscrowAppIdCacheForTests } from '../algorand/escrow-app-id'
import { deriveAgentKeySeed, MAX_AGENT_KEYS } from '../connect/agent-key'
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
const SCOPE = { network: 'testnet', escrowAppId: 1001n } as const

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

const seedOf = (index = 0, grantId = '7') => ({ type: 'connectAgentSeed', grantId, index }) as const
const keysOf = (from = 0, count = 1, grantId = '7') =>
  ({ type: 'connectAgentKeys', grantId, from, count }) as const

describe('worker-protocol connectAgentSeed', () => {
  // A recovery or an account move holds a second account in the aux slot.
  it('answers from the primary slot only', async () => {
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    expect(await send(seedOf())).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('returns the seed for this build’s network and escrow, and its public key', async () => {
    const rootKey = await loadPrimary()
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    const { seed, publicKey } = (await send(seedOf(2))) as unknown as {
      seed: number[]
      publicKey: number[]
    }
    expect(new Uint8Array(seed)).toEqual(deriveAgentKeySeed(rootKey, SCOPE, '7', 2))
    expect(new Uint8Array(publicKey)).toEqual(ed25519.getPublicKey(new Uint8Array(seed)))
  })

  it('wipes its copy of the seed, and not the one it replied with', async () => {
    await loadPrimary()
    const reply = await send(seedOf())
    expect((reply as unknown as { seed: number[] }).seed.some((b) => b !== 0)).toBe(true)
    expect(derivedSeeds).toHaveLength(1)
    expect(derivedSeeds[0].every((b) => b === 0)).toBe(true)
  })

  it.each([
    [0, '0'],
    [0, '7.5'],
    [-1, '7'],
    [MAX_AGENT_KEYS, '7'],
  ])('refuses key %d of grant %j', async (index, grantId) => {
    await loadPrimary()
    expect(await send(seedOf(index, grantId))).toMatchObject({
      type: 'error',
      kind: 'invalid-connect-request',
    })
  })
})

describe('worker-protocol connectAgentKeys', () => {
  it('returns the public keys asked for, in order', async () => {
    const rootKey = await loadPrimary()
    const reply = (await send(keysOf(1, 3))) as unknown as { keys: number[][] }
    expect(reply.keys).toEqual(
      [1, 2, 3].map((i) =>
        Array.from(ed25519.getPublicKey(deriveAgentKeySeed(rootKey, SCOPE, '7', i))),
      ),
    )
  })

  it('carries no seed, and wipes every one it derived', async () => {
    await loadPrimary()
    const reply = await send(keysOf(0, 3))
    expect(Object.keys(reply).sort()).toEqual(['id', 'keys', 'type'])
    expect(derivedSeeds).toHaveLength(3)
    expect(derivedSeeds.every((seed) => seed.every((b) => b === 0))).toBe(true)
  })

  it('answers from the primary slot only', async () => {
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    expect(await send(keysOf())).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it.each([0, -1, 1.5, MAX_AGENT_KEYS + 1, Number.POSITIVE_INFINITY])(
    'derives nothing for a count of %d',
    async (count) => {
      await loadPrimary()
      expect(await send(keysOf(0, count))).toMatchObject({ kind: 'invalid-connect-request' })
      expect(derivedSeeds).toHaveLength(0)
    },
  )

  it('refuses the whole request when it runs past the last key', async () => {
    await loadPrimary()
    expect(await send(keysOf(MAX_AGENT_KEYS - 1, 2))).toMatchObject({
      type: 'error',
      kind: 'invalid-connect-request',
    })
    expect(await send(keysOf(MAX_AGENT_KEYS - 1, 1))).toMatchObject({ type: 'connectAgentKeys' })
  })
})

describe('a build without ZeroSignal Connect', () => {
  it.each([seedOf(), keysOf()])('answers $type as a message it doesn’t know', async (req) => {
    vi.stubEnv('VITE_ZS_CONNECT', '')
    await loadPrimary()
    expect(await send(req)).toMatchObject({ type: 'error', kind: 'unknown-message' })
    expect(derivedSeeds).toHaveLength(0)
  })
})

describe('SessionClient, a grant’s agent keys', () => {
  it('hands back bytes: the keys, and the one seed asked for', async () => {
    const rootKey = await loadPrimary()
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
    const { seed, publicKey } = await client.connectAgentSeed('7', 1)
    expect(seed).toEqual(deriveAgentKeySeed(rootKey, SCOPE, '7', 1))
    expect(publicKey).toEqual(ed25519.getPublicKey(seed))
    expect(await client.connectAgentKeys('7', 1, 3)).toEqual([
      publicKey,
      ...[2, 3].map((i) => ed25519.getPublicKey(deriveAgentKeySeed(rootKey, SCOPE, '7', i))),
    ])
  })
})
