// @vitest-environment node
import { ed25519 } from '@noble/curves/ed25519.js'
import { entropyToMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { SignerAddressError } from '@txnlab/zerosignal'
import {
  solanaKeyFromEntropy,
  solanaKeyFromPhrase,
  solanaSigner,
} from '@txnlab/zerosignal/accounts/solana'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every key the SDK derives, the worker's included, so a test can see its seed
// after the worker is done with it.
const derived = vi.hoisted(() => [] as { seed: Uint8Array }[])
vi.mock('@txnlab/zerosignal/accounts/solana', async (importOriginal) => {
  const real = await importOriginal<typeof import('@txnlab/zerosignal/accounts/solana')>()
  return {
    ...real,
    solanaKeyFromEntropy: (entropy: Uint8Array) => {
      const k = real.solanaKeyFromEntropy(entropy)
      derived.push(k)
      return k
    },
  }
})

import { deriveSessionMaterial } from './crypto'
import { handleMessage, registerPort } from './worker-protocol'
import type {
  MessagePortLike,
  VaultPortMessage,
  VaultRequest,
  VaultRequestMessage,
} from './worker-protocol'
import { zsSolanaSigner } from './zs-solana-signer'

const PRF = new Uint8Array(32).fill(11)

class CapturePort implements MessagePortLike {
  messages: VaultPortMessage[] = []
  postMessage(msg: VaultPortMessage): void {
    this.messages.push(msg)
  }
}

let port: CapturePort
let nextId = 1

beforeEach(async () => {
  port = new CapturePort()
  registerPort(port)
  await send({ type: 'clear' })
})

async function send(req: VaultRequest): Promise<VaultPortMessage> {
  const id = nextId++
  handleMessage(port, { id, ...req } as VaultRequestMessage)
  for (let i = 0; i < 200; i++) {
    const reply = port.messages.find((m) => (m as { id?: unknown }).id === id)
    if (reply) return reply
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`no reply for id=${id}`)
}

async function load(prf: Uint8Array): Promise<void> {
  const { rootKey, publicKey } = await deriveSessionMaterial(prf)
  await send({
    type: 'load',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
    prfBytes: Array.from(prf),
    loadedAt: 0,
  })
}

async function workerKey(): Promise<{ address: string; publicKey: Uint8Array }> {
  const reply = await send({ type: 'solanaKey' })
  if (reply.type !== 'solanaKey') throw new Error(JSON.stringify(reply))
  return { address: reply.address, publicKey: new Uint8Array(reply.publicKey) }
}

async function workerSign(message: Uint8Array): Promise<Uint8Array> {
  const reply = await send({ type: 'solanaSign', message: Array.from(message) })
  if (reply.type !== 'solanaSign') throw new Error(JSON.stringify(reply))
  return new Uint8Array(reply.signature)
}

describe('the worker’s Solana account', () => {
  it('is the SDK’s account for the same PRF bytes, and the exported phrase’s', async () => {
    await load(PRF)
    const sdk = solanaKeyFromEntropy(PRF)
    const got = await workerKey()
    expect(got.address).toBe(sdk.address)
    expect(got.publicKey).toEqual(sdk.publicKey)

    // The phrase Settings exports recovers this account in a Solana wallet.
    const phrase = await send({ type: 'exportPhrase' })
    if (phrase.type !== 'exportPhrase') throw new Error(JSON.stringify(phrase))
    expect(phrase.phrase).toBe(entropyToMnemonic(PRF, wordlist))
    expect(solanaKeyFromPhrase(phrase.phrase).address).toBe(sdk.address)
  })

  it('signs exactly as the SDK’s solanaSigner does', async () => {
    await load(PRF)
    const sdk = solanaSigner(solanaKeyFromEntropy(PRF))
    const message = new Uint8Array(200).map((_, i) => i)
    const sig = await workerSign(message)
    expect(sig).toEqual(await sdk.signTransactionMessage(sdk.address, message))
    expect(ed25519.verify(sig, message, (await workerKey()).publicKey)).toBe(true)
  })

  it('follows a reload of the primary slot to the new account', async () => {
    await load(PRF)
    const first = await workerKey()
    const next = new Uint8Array(32).fill(12)
    await load(next)
    const second = await workerKey()
    expect(second.address).toBe(solanaKeyFromEntropy(next).address)
    expect(second.address).not.toBe(first.address)
  })

  it('is derived only when asked for, so an Algorand session never holds it', async () => {
    const before = derived.length
    await load(PRF)
    expect(derived.length).toBe(before)
    await workerKey()
    await workerKey()
    expect(derived.length).toBe(before + 1)
  })

  it('zeroes the seed on a clear and on a reload', async () => {
    await load(PRF)
    await workerKey()
    const first = derived.at(-1)!
    expect(first.seed.some((b) => b !== 0)).toBe(true)
    await load(new Uint8Array(32).fill(12))
    expect(first.seed.every((b) => b === 0)).toBe(true)

    await workerKey()
    const second = derived.at(-1)!
    expect(second.seed.some((b) => b !== 0)).toBe(true)
    await send({ type: 'clear' })
    expect(second.seed.every((b) => b === 0)).toBe(true)
  })

  it('refuses both calls with no session, and again after a clear', async () => {
    expect(await send({ type: 'solanaKey' })).toMatchObject({ kind: 'no-session-key' })
    await load(PRF)
    await workerSign(new Uint8Array(32))
    await send({ type: 'clear' })
    expect(await send({ type: 'solanaKey' })).toMatchObject({ kind: 'no-session-key' })
    expect(
      await send({ type: 'solanaSign', message: Array.from(new Uint8Array(32)) }),
    ).toMatchObject({ kind: 'no-session-key' })
  })
})

describe('zsSolanaSigner', () => {
  it('signs bytes and transaction messages through the worker', async () => {
    await load(PRF)
    const { address, publicKey } = await workerKey()
    const s = zsSolanaSigner(address, workerSign)
    expect(s.address).toBe(address)
    const digest = new Uint8Array(32).fill(3)
    expect(ed25519.verify(await s.signBytes(address, digest), digest, publicKey)).toBe(true)
    const message = new Uint8Array(120).fill(4)
    expect(
      ed25519.verify(await s.signTransactionMessage(address, message), message, publicKey),
    ).toBe(true)
  })

  it('refuses another account on both methods, without asking the worker', async () => {
    const { address } = solanaKeyFromEntropy(PRF)
    const other = solanaKeyFromEntropy(new Uint8Array(32).fill(13)).address
    let calls = 0
    const s = zsSolanaSigner(address, async () => {
      calls++
      return new Uint8Array(64)
    })
    await expect(s.signBytes(other, new Uint8Array(32))).rejects.toThrow(SignerAddressError)
    await expect(s.signTransactionMessage(other, new Uint8Array(32))).rejects.toMatchObject({
      want: address,
      got: other,
    })
    expect(calls).toBe(0)
  })
})
