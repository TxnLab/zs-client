// @vitest-environment node
/**
 * `connectSeed` on the session-vault worker: the per-app Ed25519 seed for
 * ZeroSignal Connect, always from the PRIMARY slot (the payer's own account),
 * with the HKDF input built worker-side from a canonical origin.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest'

import { deriveConnectSeed } from '../connect/seed'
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

describe('worker-protocol connectSeed', () => {
  it('errors with no-session-key when no primary session is loaded', async () => {
    const reply = await send({ type: 'connectSeed', origin: ORIGIN, generation: 0 })
    expect(reply).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  // A recovery or migration flow holds a second account in the aux slot; a
  // connect key must never come from it.
  it('does not fall back to the auxiliary slot', async () => {
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    const reply = await send({ type: 'connectSeed', origin: ORIGIN, generation: 0 })
    expect(reply).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('returns the primary rootKey’s seed for the origin, and its public key', async () => {
    const rootKey = await loadPrimary()
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    const reply = await send({ type: 'connectSeed', origin: ORIGIN, generation: 0 })
    expect(reply).toMatchObject({ type: 'connectSeed' })
    const { seed, publicKey } = reply as unknown as { seed: number[]; publicKey: number[] }
    expect(new Uint8Array(seed)).toEqual(deriveConnectSeed(rootKey, ORIGIN, 0))
    expect(new Uint8Array(publicKey)).toEqual(ed25519.getPublicKey(new Uint8Array(seed)))
  })

  // The reply is posted before the worker zeroes its copy; a zeroed seed on
  // the wire would hand the app an all-zero key.
  it('does not zero the seed it replied with', async () => {
    await loadPrimary()
    const reply = await send({ type: 'connectSeed', origin: ORIGIN, generation: 0 })
    const { seed } = reply as unknown as { seed: number[] }
    expect(seed.some((b) => b !== 0)).toBe(true)
  })

  it.each([
    ['http://app.example.com', 0],
    [`${ORIGIN}/path`, 0],
    [ORIGIN, -1],
    [ORIGIN, 1.5],
  ])('refuses origin %j generation %j as invalid-connect-request', async (origin, generation) => {
    await loadPrimary()
    const reply = await send({ type: 'connectSeed', origin, generation })
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
  })

  // The page checks the origin policy before it asks; this is the check a
  // page path that forgot to cannot skip.
  describe('origin policy', () => {
    const OTHER = 'https://other.example.com'

    it('hands out no seed for an origin the build does not list', async () => {
      await loadPrimary()
      const reply = await send({ type: 'connectSeed', origin: OTHER, generation: 0 })
      expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
      expect('seed' in reply).toBe(false)
    })

    it('hands out no seed when the build lists nothing', async () => {
      await loadPrimary()
      vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '')
      const reply = await send({ type: 'connectSeed', origin: ORIGIN, generation: 0 })
      expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
    })

    it('refuses a local origin on mainnet under *, and allows it on testnet', async () => {
      await loadPrimary()
      vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
      vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
      const local = { type: 'connectSeed', origin: 'http://localhost:5174', generation: 0 } as const
      expect(await send(local)).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
      vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
      expect(await send(local)).toMatchObject({ type: 'connectSeed' })
    })

    it('judges the canonical origin, as the derivation does', async () => {
      await loadPrimary()
      const reply = await send({
        type: 'connectSeed',
        origin: 'HTTPS://APP.EXAMPLE.COM',
        generation: 0,
      })
      expect(reply).toMatchObject({ type: 'connectSeed' })
    })

    // Listing an app's card and revoking it must outlive its listing.
    it('still answers connectKeys and connectSign for an unlisted origin', async () => {
      await loadPrimary()
      expect(await send({ type: 'connectKeys', origin: OTHER, generation: 0 })).toMatchObject({
        type: 'connectKeys',
      })
      expect(
        await send({
          type: 'connectSign',
          origin: OTHER,
          generation: 0,
          key: 'card',
          message: [0x54, 0x58, 1],
        }),
      ).toMatchObject({ type: 'connectSign' })
    })
  })
})
