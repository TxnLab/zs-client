// @vitest-environment node
import { SignerAddressError } from '@txnlab/zerosignal'
import { xhdSigner } from '@txnlab/zerosignal/accounts/xhd'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveSessionMaterial } from './crypto'
import type { Signer } from './sign-submit'
import { handleMessage, registerPort } from './worker-protocol'
import type {
  MessagePortLike,
  VaultPortMessage,
  VaultRequest,
  VaultRequestMessage,
} from './worker-protocol'
import { zsSigner } from './zs-signer'

const PRF = new Uint8Array(32).fill(7)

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

async function signature(req: VaultRequest): Promise<Uint8Array> {
  const reply = await send(req)
  if (!('signature' in reply)) throw new Error(JSON.stringify(reply))
  return new Uint8Array(reply.signature)
}

// The real worker behind the session client's two calls, and the SDK's own
// signer over the same key.
async function loaded() {
  const { rootKey, publicKey } = await deriveSessionMaterial(PRF)
  await send({
    type: 'load',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
    prfBytes: Array.from(PRF),
    loadedAt: 0,
  })
  const address = algosdk.encodeAddress(publicKey)
  const worker: Required<Signer> = {
    sign: (m) => signature({ type: 'sign', message: Array.from(m) }),
    signBytes: (d) => signature({ type: 'signBytes', digest: Array.from(d) }),
  }
  return { address, worker, sdk: xhdSigner({ rootKey, publicKey, address }) }
}

describe('zsSigner', () => {
  it('signs bytes and transactions exactly as the SDK’s xhdSigner does', async () => {
    const { address, worker, sdk } = await loaded()
    const s = zsSigner(address, worker)
    expect(s.address).toBe(address)

    // Starts with a domain tag, which a tag-checking sign would refuse.
    const digest = new Uint8Array(32).fill(9)
    digest.set(new TextEncoder().encode('TX'))
    expect(await s.signBytes(address, digest)).toEqual(await sdk.signBytes(address, digest))

    const params = {
      fee: 1000n,
      minFee: 1000n,
      firstValid: 1n,
      lastValid: 100n,
      genesisHash: new Uint8Array(32),
      genesisID: 'test',
      flatFee: true,
    }
    const pay = (amount: number) =>
      algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: address,
        receiver: address,
        amount,
        suggestedParams: params,
      })
    const group = [pay(1), pay(2), pay(3)]
    expect(await s.signTransactions(group, [0, 2])).toEqual(
      await sdk.signTransactions(group, [0, 2]),
    )
  })

  it('refuses to sign bytes for another account', async () => {
    const { address, worker } = await loaded()
    const other = algosdk.generateAccount().addr.toString()
    const signing = zsSigner(address, worker).signBytes(other, new Uint8Array(32))
    await expect(signing).rejects.toThrow(SignerAddressError)
    await expect(signing).rejects.toMatchObject({ want: address, got: other })
  })

  // The two worker calls sign alike today; the adapter must still keep bytes
  // on the untagged call, for the day they don't.
  it('signs bytes through the worker’s signBytes, never its transaction sign', async () => {
    const address = algosdk.generateAccount().addr.toString()
    const sign = vi.fn(async () => new Uint8Array([1]))
    const signBytes = vi.fn(async () => new Uint8Array([2]))
    const s = zsSigner(address, { sign, signBytes })
    expect(await s.signBytes(address, new Uint8Array(32))).toEqual(new Uint8Array([2]))
    expect(sign).not.toHaveBeenCalled()
  })
})
