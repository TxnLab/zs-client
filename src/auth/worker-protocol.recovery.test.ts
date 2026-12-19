// @vitest-environment node
/**
 * Coverage for the BIP-39 24-word recovery phrase handlers on the
 * session-vault worker. The worker holds the 32 PRF bytes alongside the XHD
 * rootKey so that the canonical 24-word phrase can be emitted on demand
 * (`exportPhrase`); the same phrase can later be re-ingested into the
 * auxiliary slot for the recovery sweep (`loadAuxiliaryFromPhrase`).
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { handleMessage, registerPort } from './worker-protocol'
import type {
  MessagePortLike,
  VaultPortMessage,
  VaultRequest,
  VaultRequestMessage,
} from './worker-protocol'
import { deriveSessionMaterial } from './crypto'

const PRF_VECTOR = new Uint8Array([
  0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe,
  0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe, 0xfe, 0xed, 0xfa, 0xce, 0x00, 0x11, 0x22, 0x33,
])

class CapturePort implements MessagePortLike {
  messages: VaultPortMessage[] = []
  postMessage(msg: VaultPortMessage): void {
    this.messages.push(msg)
  }
  reset() {
    this.messages = []
  }
}

let port: CapturePort
let nextId: number

beforeEach(async () => {
  port = new CapturePort()
  registerPort(port)
  nextId = 1
  // Start every test from a known-empty vault.
  await send({ type: 'clear' })
  port.reset()
})

async function send(req: VaultRequest): Promise<VaultPortMessage> {
  const id = nextId++
  const before = port.messages.length
  const msg: VaultRequestMessage = { id, ...req } as VaultRequestMessage
  handleMessage(port, msg)
  // Some handlers reply asynchronously (sign, loadAuxiliaryFromPhrase). Spin until
  // a correlated reply lands.
  for (let i = 0; i < 200; i++) {
    const reply = port.messages
      .slice(before)
      .find(
        (m) => typeof (m as { id?: unknown }).id === 'number' && (m as { id: number }).id === id,
      )
    if (reply) return reply
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`no reply for id=${id}`)
}

describe('worker-protocol exportPhrase', () => {
  it('exports a 24-word phrase from a loaded primary session', async () => {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)

    const loadReply = await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    expect((loadReply as { type: string }).type).toBe('load')

    const exportReply = await send({ type: 'exportPhrase' })
    expect((exportReply as { type: string }).type).toBe('exportPhrase')
    const phrase = (exportReply as { phrase: string }).phrase
    expect(phrase.split(/\s+/).length).toBe(24)
  })

  it('exportPhrase errors with no-session-key when nothing is loaded', async () => {
    const reply = await send({ type: 'exportPhrase' })
    expect((reply as { type: string }).type).toBe('error')
    expect((reply as { kind: string }).kind).toBe('no-session-key')
  })
})

// Recovery sweep flow: the lost account is loaded into the AUXILIARY slot
// from a pasted phrase, alongside a fresh passkey-derived account in the
// primary slot.
describe('worker-protocol loadAuxiliaryFromPhrase (recovery)', () => {
  it('rejects an invalid phrase with kind=invalid-phrase', async () => {
    const reply = await send({
      type: 'loadAuxiliaryFromPhrase',
      phrase: 'not a real bip39 phrase at all',
    })
    expect((reply as { type: string }).type).toBe('error')
    expect((reply as { kind: string }).kind).toBe('invalid-phrase')
  })

  // 24 known words with a bad checksum: refused by the SDK as a phrase, not
  // reported as an internal fault.
  it('rejects a bad checksum with kind=invalid-phrase', async () => {
    const reply = await send({
      type: 'loadAuxiliaryFromPhrase',
      phrase: `${'abandon '.repeat(23)}zoo`,
    })
    expect((reply as { kind: string }).kind).toBe('invalid-phrase')
  })

  // A phrase pasted across lines names the same account (Go's keystore reads
  // it the same way).
  it('loads a phrase whose words are separated by line breaks', async () => {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    const phrase = ((await send({ type: 'exportPhrase' })) as { phrase: string }).phrase
    await send({ type: 'clear' })
    const reply = await send({
      type: 'loadAuxiliaryFromPhrase',
      phrase: `\n${phrase.split(' ').join('\n')}\n`,
    })
    expect(new Uint8Array((reply as { publicKey: number[] }).publicKey)).toEqual(publicKey)
  })

  it('round-trips a phrase exported from a primary session back into the aux slot', async () => {
    // Load a primary session and export its phrase.
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    const exportReply = await send({ type: 'exportPhrase' })
    const phrase = (exportReply as { phrase: string }).phrase

    // Clear, then re-ingest into the aux slot. Aux load must NOT touch
    // anything else (no broadcast, no primary mutation) — verified via
    // status afterwards.
    await send({ type: 'clear' })

    const reply = await send({ type: 'loadAuxiliaryFromPhrase', phrase })
    expect((reply as { type: string }).type).toBe('loadAuxiliaryFromPhrase')
    const auxPk = new Uint8Array((reply as { publicKey: number[] }).publicKey)
    expect(auxPk).toEqual(publicKey)

    const status = (await send({ type: 'status' })) as unknown as {
      hasKey: boolean
      hasAuxiliaryKey: boolean
      auxiliaryPublicKey: number[] | null
    }
    expect(status.hasKey).toBe(false)
    expect(status.hasAuxiliaryKey).toBe(true)
    expect(status.auxiliaryPublicKey).toEqual(Array.from(publicKey))
  })

  it('loading aux from phrase does not disturb a loaded primary session', async () => {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    const phrase = (await send({ type: 'exportPhrase' })) as unknown as { phrase: string }

    // Same phrase into aux: both slots end up keyed to the same address —
    // that's irrelevant to the assertion; what matters is that primary
    // survives the aux load.
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: phrase.phrase })

    const status = (await send({ type: 'status' })) as unknown as {
      hasKey: boolean
      hasAuxiliaryKey: boolean
      publicKey: number[] | null
    }
    expect(status.hasKey).toBe(true)
    expect(status.hasAuxiliaryKey).toBe(true)
    expect(status.publicKey).toEqual(Array.from(publicKey))
  })

  it('a subsequent primary `load` preserves the aux slot (recovery dual-rootKey window)', async () => {
    // The recovery flow is: loadAuxiliaryFromPhrase (aux = lost account)
    // → coldStart → client.load (primary = fresh passkey account)
    // → sweep signs with both slots. If the primary `load` zeroed the
    // aux slot the sweep would fail with `no auxiliary session key
    // loaded` on the first source-side leg.
    const { rootKey: lostRootKey, publicKey: lostPk } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(lostRootKey),
      publicKey: Array.from(lostPk),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    const phraseReply = (await send({ type: 'exportPhrase' })) as unknown as { phrase: string }
    await send({ type: 'clear' })

    await send({ type: 'loadAuxiliaryFromPhrase', phrase: phraseReply.phrase })

    // Simulate coldStart's primary load with a DIFFERENT keypair.
    const freshPrf = new Uint8Array(32)
    crypto.getRandomValues(freshPrf)
    const { rootKey: freshRootKey, publicKey: freshPk } = await deriveSessionMaterial(freshPrf)
    await send({
      type: 'load',
      rootKey: Array.from(freshRootKey),
      publicKey: Array.from(freshPk),
      prfBytes: Array.from(freshPrf),
      loadedAt: Date.now(),
    })

    const status = (await send({ type: 'status' })) as unknown as {
      hasKey: boolean
      hasAuxiliaryKey: boolean
      publicKey: number[] | null
      auxiliaryPublicKey: number[] | null
    }
    expect(status.hasKey).toBe(true)
    expect(status.hasAuxiliaryKey).toBe(true)
    expect(status.publicKey).toEqual(Array.from(freshPk))
    expect(status.auxiliaryPublicKey).toEqual(Array.from(lostPk))

    // Both slots must be able to sign — this is the assertion that
    // would have caught the original bug.
    const auxSig = (await send({
      type: 'sign',
      message: Array.from(new Uint8Array(32)),
      signWith: 'auxiliary',
    })) as unknown as { type: string; signature?: number[] }
    expect(auxSig.type).toBe('sign')
    expect(auxSig.signature!.length).toBe(64)
  })

  it('clearAuxiliary zeroes the aux without touching primary', async () => {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    const phrase = (await send({ type: 'exportPhrase' })) as unknown as { phrase: string }
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: phrase.phrase })
    await send({ type: 'clearAuxiliary' })

    const status = (await send({ type: 'status' })) as unknown as {
      hasKey: boolean
      hasAuxiliaryKey: boolean
    }
    expect(status.hasKey).toBe(true)
    expect(status.hasAuxiliaryKey).toBe(false)
  })
})
