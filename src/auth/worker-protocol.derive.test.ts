// @vitest-environment node
/**
 * Slot-aware derive on the session-vault worker:
 *
 *  - rejects when the requested slot is empty (no-session-key)
 *  - returns a Bech32 AGE identity (`AGE-SECRET-KEY-1...`) on success
 *  - is deterministic per (rootKey, info, slot)
 *  - distinct `info` strings yield distinct identities
 *  - primary vs auxiliary slots derive from distinct rootKeys
 *
 * The rootKey itself is NOT in the protocol surface — only the derived,
 * purpose-bound identity is.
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

const AUX_PHRASE =
  // 24 BIP-39 words deriving to a fixed auxiliary rootKey.
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art'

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
  await send({ type: 'clear' })
  port.reset()
})

async function send(req: VaultRequest): Promise<VaultPortMessage> {
  const id = nextId++
  const before = port.messages.length
  const msg: VaultRequestMessage = { id, ...req } as VaultRequestMessage
  handleMessage(port, msg)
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

async function loadPrimary() {
  const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
  await send({
    type: 'load',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
    prfBytes: Array.from(PRF_VECTOR),
    loadedAt: Date.now(),
  })
}

describe('worker-protocol derive', () => {
  it('errors with no-session-key when the primary slot is empty', async () => {
    const reply = await send({ type: 'derive', info: 'dek.content' })
    expect(reply).toMatchObject({
      type: 'error',
      kind: 'no-session-key',
    })
  })

  it('errors with no-session-key when the auxiliary slot is empty', async () => {
    await loadPrimary()
    const reply = await send({ type: 'derive', info: 'dek.content', slot: 'auxiliary' })
    expect(reply).toMatchObject({
      type: 'error',
      kind: 'no-session-key',
    })
  })

  it('returns a Bech32 AGE identity for the primary slot', async () => {
    await loadPrimary()
    const reply = await send({ type: 'derive', info: 'dek.content' })
    expect(reply).toMatchObject({ type: 'derive' })
    const id = (reply as { identity: string }).identity
    expect(id.startsWith('AGE-SECRET-KEY-1')).toBe(true)
  })

  it('is deterministic per (rootKey, info, slot)', async () => {
    await loadPrimary()
    const a = (await send({ type: 'derive', info: 'dek.content' })) as { identity: string }
    const b = (await send({ type: 'derive', info: 'dek.content' })) as { identity: string }
    expect(a.identity).toBe(b.identity)
  })

  it('returns distinct identities for distinct info strings', async () => {
    await loadPrimary()
    const a = (await send({ type: 'derive', info: 'dek.content' })) as { identity: string }
    const b = (await send({ type: 'derive', info: 'dek.search_index' })) as { identity: string }
    expect(a.identity).not.toBe(b.identity)
  })

  it('primary and auxiliary slots derive distinct identities for the same info', async () => {
    await loadPrimary()
    await send({ type: 'loadAuxiliaryFromPhrase', phrase: AUX_PHRASE })
    const primary = (await send({ type: 'derive', info: 'dek.content' })) as { identity: string }
    const aux = (await send({
      type: 'derive',
      info: 'dek.content',
      slot: 'auxiliary',
    })) as { identity: string }
    expect(primary.identity).not.toBe(aux.identity)
  })
})
