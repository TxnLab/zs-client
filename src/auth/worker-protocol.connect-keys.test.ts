// @vitest-environment node
/**
 * `connectKeys` on the session-vault worker: the public keys for an origin's
 * card and its tombstone key. Plus the build flag in front of every
 * Connect request.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real derivation, with every seed it returns kept so a test can check
// what the worker did to its copy afterwards.
const derivedSeeds: Uint8Array[] = []
vi.mock('../connect/seed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connect/seed')>()
  return {
    ...actual,
    deriveConnectSeed: (...args: Parameters<typeof actual.deriveConnectSeed>) => {
      const seed = actual.deriveConnectSeed(...args)
      derivedSeeds.push(seed)
      return seed
    },
  }
})

import { deriveConnectSeed } from '../connect/seed'
import { deriveConnectTombstonePublicKey } from '../connect/tombstone'
import { deriveSessionMaterial } from './crypto'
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
  vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://app.example.com')
  derivedSeeds.length = 0
  port = new CapturePort()
  registerPort(port)
  await send({ type: 'clear' })
})

afterEach(() => vi.unstubAllEnvs())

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

describe('worker-protocol connectKeys', () => {
  it('returns the card and tombstone public keys for the origin and generation', async () => {
    const rootKey = await loadPrimary()
    const reply = await send({ type: 'connectKeys', origin: ORIGIN, generation: 2 })
    expect(reply).toMatchObject({ type: 'connectKeys' })
    const { card, tombstone } = reply as unknown as { card: number[]; tombstone: number[] }
    expect(new Uint8Array(card)).toEqual(
      ed25519.getPublicKey(deriveConnectSeed(rootKey, ORIGIN, 2)),
    )
    expect(new Uint8Array(tombstone)).toEqual(deriveConnectTombstonePublicKey(rootKey, ORIGIN, 2))
    expect(card).not.toEqual(tombstone)
  })

  it('wipes its copy of the seed', async () => {
    await loadPrimary()
    await send({ type: 'connectKeys', origin: ORIGIN, generation: 0 })
    expect(derivedSeeds).toHaveLength(1)
    expect(derivedSeeds[0].every((b) => b === 0)).toBe(true)
  })

  // Listing an app's old account and revoking it must outlive its listing.
  it('answers for an origin the build does not list, as connectSign does', async () => {
    await loadPrimary()
    const at = { origin: 'https://other.example.com', generation: 0 }
    expect(await send({ type: 'connectKeys', ...at })).toMatchObject({ type: 'connectKeys' })
    expect(
      await send({ type: 'connectSign', ...at, key: 'card', message: [0x54, 0x58, 1] }),
    ).toMatchObject({ type: 'connectSign' })
  })

  it('carries no seed', async () => {
    await loadPrimary()
    const reply = await send({ type: 'connectKeys', origin: ORIGIN, generation: 0 })
    expect(Object.keys(reply).sort()).toEqual(['card', 'id', 'tombstone', 'type'])
  })

  it('errors with no-session-key from the auxiliary slot alone', async () => {
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    const reply = await send({ type: 'connectKeys', origin: ORIGIN, generation: 0 })
    expect(reply).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it.each([
    ['http://app.example.com', 0],
    [ORIGIN, -1],
  ])('refuses origin %j generation %j', async (origin, generation) => {
    await loadPrimary()
    const reply = await send({ type: 'connectKeys', origin, generation })
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
  })
})

// A build without the flag must not derive a Connect key even for a page that
// asks: the route's notFound is not what protects the worker.
describe('worker-protocol Connect requests without VITE_ZS_CONNECT=1', () => {
  it.each([[''], ['true'], ['0']])('answers unknown-message when the flag is %j', async (flag) => {
    await loadPrimary()
    vi.stubEnv('VITE_ZS_CONNECT', flag)
    for (const req of [
      { type: 'connectGrantSeed', origin: ORIGIN, grantId: '7' },
      { type: 'connectGrantKeys', origin: ORIGIN, grantIds: ['7'] },
      { type: 'connectKeys', origin: ORIGIN, generation: 0 },
      { type: 'connectSign', origin: ORIGIN, generation: 0, key: 'card', message: [0x54, 0x58, 1] },
    ] satisfies VaultRequest[]) {
      const before = port.messages.length
      const reply = await send(req)
      expect(reply).toMatchObject({ type: 'error', kind: 'unknown-message' })
      // The refusal must be the worker's ONLY answer: a second message under
      // the same id would carry the key the first one refused.
      await new Promise((r) => setTimeout(r, 20))
      const answers = port.messages.slice(before)
      expect(answers).toEqual([reply])
      for (const key of ['seed', 'publicKey', 'keys', 'card', 'tombstone', 'signature']) {
        expect(answers.some((m) => key in m)).toBe(false)
      }
    }
    expect(derivedSeeds).toHaveLength(0)
  })
})
