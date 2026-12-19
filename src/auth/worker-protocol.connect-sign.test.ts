// @vitest-environment node
/**
 * `connectSign` on the session-vault worker: a signature as one origin's
 * card, for transactions only, from the PRIMARY slot. The tombstone key's
 * rule is pinned in worker-protocol.connect-tombstone.test.ts.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
const TX = [0x54, 0x58]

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

function sign(message: number[], over: Partial<{ origin: string; generation: number }> = {}) {
  return send({
    type: 'connectSign',
    origin: over.origin ?? ORIGIN,
    generation: over.generation ?? 0,
    key: 'card',
    message,
  })
}

describe('worker-protocol connectSign', () => {
  it('signs a real transaction so it verifies under the card’s address', async () => {
    const rootKey = await loadPrimary()
    const card = ed25519.getPublicKey(deriveConnectSeed(rootKey, ORIGIN, 3))
    const address = algosdk.encodeAddress(card)
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: address,
      receiver: address,
      amount: 0,
      suggestedParams: {
        fee: 0,
        flatFee: true,
        firstValid: 1,
        lastValid: 2,
        genesisID: 'testnet-v1.0',
        genesisHash: new Uint8Array(32),
        minFee: 1000,
      },
    })
    const bytes = txn.bytesToSign()

    const reply = await sign(Array.from(bytes), { generation: 3 })

    expect(reply).toMatchObject({ type: 'connectSign' })
    const { signature } = reply as unknown as { signature: number[] }
    expect(ed25519.verify(new Uint8Array(signature), bytes, card)).toBe(true)
  })

  it('signs with the key of the generation asked for, and no other', async () => {
    const rootKey = await loadPrimary()
    const message = new Uint8Array([...TX, 9, 9, 9])
    const reply = await sign(Array.from(message), { generation: 1 })
    const { signature } = reply as unknown as { signature: number[] }
    const sig = new Uint8Array(signature)
    const at = (g: number) => ed25519.getPublicKey(deriveConnectSeed(rootKey, ORIGIN, g))
    expect(ed25519.verify(sig, message, at(1))).toBe(true)
    expect(ed25519.verify(sig, message, at(0))).toBe(false)
  })

  // `Program` would delegate the card to a LogicSig; `MX` is arbitrary data.
  it.each([
    ['a LogicSig program', Array.from(new TextEncoder().encode('Program\x01\x20'))],
    ['arbitrary data', Array.from(new TextEncoder().encode('MXhello'))],
    ['a bare 32-byte digest', new Array<number>(32).fill(7)],
    ['the tag alone', TX],
    ['a lowercase tag', [0x74, 0x78, 1]],
    ['a tag right only in its first byte', [0x54, 0x59, 1]],
    ['a tag right only in its second byte', [0x55, 0x58, 1]],
    ['a tag after a leading byte', [0, ...TX, 1]],
    ['nothing', []],
  ])('refuses %s', async (_name, message) => {
    await loadPrimary()
    const reply = await sign(message)
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
    expect(derivedSeeds).toHaveLength(0)
  })

  it('refuses a key it has no rule for', async () => {
    await loadPrimary()
    const reply = await send({
      type: 'connectSign',
      origin: ORIGIN,
      generation: 0,
      key: 'other',
      message: [...TX, 1],
    } as unknown as VaultRequest)
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
    expect(derivedSeeds).toHaveLength(0)
  })

  it('errors with no-session-key when no primary session is loaded', async () => {
    expect(await sign([...TX, 1])).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('does not fall back to the auxiliary slot', async () => {
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    expect(await sign([...TX, 1])).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('wipes its copy of the seed, and replies with no key material', async () => {
    await loadPrimary()
    const reply = await sign([...TX, 1])
    expect(derivedSeeds).toHaveLength(1)
    expect(derivedSeeds[0].every((b) => b === 0)).toBe(true)
    expect(Object.keys(reply).sort()).toEqual(['id', 'signature', 'type'])
  })

  it.each([
    ['http://app.example.com', 0],
    [ORIGIN, -1],
  ])('refuses origin %j generation %j', async (origin, generation) => {
    await loadPrimary()
    const reply = await sign([...TX, 1], { origin, generation })
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
  })
})
