// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SolanaKey } from '@txnlab/zerosignal/accounts/solana'
import { deriveSessionMaterial } from './crypto'
import { handleMessage, registerPort } from './worker-protocol'
import type { MessagePortLike, VaultPortMessage, VaultRequest } from './worker-protocol'

// The aux slot's Solana key is the old passkey's spending key. These capture
// the very buffers the worker derives it from and holds it in, so a test can
// see them wiped rather than only that the slot stops answering.
const seen = vi.hoisted(() => ({ entropy: [] as Uint8Array[], keys: [] as SolanaKey[] }))

vi.mock('@txnlab/zerosignal/accounts/solana', async (importOriginal) => {
  const real = await importOriginal<typeof import('@txnlab/zerosignal/accounts/solana')>()
  return {
    ...real,
    solanaKeyFromEntropy: (e: Uint8Array) => {
      seen.entropy.push(e)
      const k = real.solanaKeyFromEntropy(e)
      seen.keys.push(k)
      return k
    },
    solanaKeyFromPhrase: (p: string) => {
      const k = real.solanaKeyFromPhrase(p)
      seen.keys.push(k)
      return k
    },
  }
})

const SOURCE_PRF = new Uint8Array(32).fill(0xa5)
const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art'

const replies: VaultPortMessage[] = []
const port: MessagePortLike = { postMessage: (m: VaultPortMessage) => void replies.push(m) }
let id = 1

async function send(req: VaultRequest): Promise<VaultPortMessage> {
  const mine = id++
  handleMessage(port, { id: mine, ...req } as never)
  for (let i = 0; i < 200; i++) {
    const r = replies.find((m) => (m as { id?: number }).id === mine)
    if (r) return r
    await new Promise((res) => setTimeout(res, 5))
  }
  throw new Error(`no reply for ${mine}`)
}

const allZero = (b: Uint8Array) => b.every((x) => x === 0)

beforeEach(async () => {
  registerPort(port)
  await send({ type: 'clear' })
  seen.entropy.length = 0
  seen.keys.length = 0
})

describe('the aux slot’s Solana key', () => {
  it('wipes its copy of the PRF bytes once the key is derived', async () => {
    const src = await deriveSessionMaterial(SOURCE_PRF)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(src.rootKey),
      publicKey: Array.from(src.publicKey),
      prfBytes: Array.from(SOURCE_PRF),
    })
    expect(seen.entropy).toHaveLength(1)
    expect(allZero(seen.entropy[0]!)).toBe(true)
    expect(allZero(seen.keys[0]!.seed)).toBe(false)
  })

  it.each([
    ['loaded from PRF bytes', 'prf'],
    ['loaded from a phrase', 'phrase'],
  ])('wipes the seed on clearAuxiliary when %s', async (_l, how) => {
    if (how === 'prf') {
      const src = await deriveSessionMaterial(SOURCE_PRF)
      await send({
        type: 'loadAuxiliary',
        rootKey: Array.from(src.rootKey),
        publicKey: Array.from(src.publicKey),
        prfBytes: Array.from(SOURCE_PRF),
      })
    } else {
      await send({ type: 'loadAuxiliaryFromPhrase', phrase: PHRASE })
    }
    const key = seen.keys.at(-1)!
    expect(allZero(key.seed)).toBe(false)
    await send({ type: 'clearAuxiliary' })
    expect(allZero(key.seed)).toBe(true)
  })
})
