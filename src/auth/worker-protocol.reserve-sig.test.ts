// @vitest-environment node
/**
 * Reserve-request payer signature on the session-vault worker (SPEC.md §3a).
 * The crux verification for the net-new raw-bytes signer: the
 * worker's `signBytes` (a raw Ed25519 sign, no "TX"/"MX" tag)
 * produces a standard ed25519 signature that the proto's `verifyReserveRequestFor`
 * — the same bare `ed25519.Verify` the node runs — accepts under the payer
 * address's public key, and only for the target (operator_id, node_id) the
 * digest was bound to.
 *
 * This proves the signature correctness end-to-end WITHOUT a browser: the only
 * passkey/WebAuthn-gated step is PRF → seed, which this path does not touch
 * (the test derives the same rootKey from a fixed PRF vector).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { XHDWalletAPI } from '@algorandfoundation/xhd-wallet-api'

import {
  DEFAULT_RESERVE_SKEW_SEC,
  encodeAlgorandAddress,
  reserveSigDigest,
  verifyReserveRequestFor,
  ReserveSigExpiredError,
  type ReserveRequest,
} from '@txnlab/zs-proto'
import { xhdSigner } from '@txnlab/zerosignal/accounts/xhd'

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

async function loadPrimary(): Promise<Uint8Array> {
  const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
  await send({
    type: 'load',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
    prfBytes: Array.from(PRF_VECTOR),
    loadedAt: 0,
  })
  return publicKey
}

// From 9.14 a node verifies only a reserve bound to its own deployment.
const DEPLOYMENT = new Uint8Array(32).fill(9)

function sampleReq(payerAddr: string, issuedAt: number): ReserveRequest {
  return {
    deployment: Buffer.from(DEPLOYMENT).toString('base64'),
    model: 'gpt-test',
    input_count: 100,
    max_output_count: 50,
    stream: false,
    proxy_recipient: 'age1rc8wp62cfvmldwhm49mdp5lg3gu6qkrs2whhactp0w9nqjk6wp7sl74d8s',
    payer_addr: payerAddr,
    payer_issued_at: issuedAt,
  }
}

describe('worker-protocol signBytes (reserve payer signature)', () => {
  it('errors with no-session-key when the primary slot is empty', async () => {
    const reply = await send({ type: 'signBytes', digest: Array.from(new Uint8Array(32)) })
    expect(reply).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('produces a node-verifiable ed25519 signature over the reserve digest', async () => {
    const publicKey = await loadPrimary()
    const payerAddr = encodeAlgorandAddress(publicKey)
    const operatorId = 42n
    const nodeId = 7n
    const issuedAt = 1_700_000_000
    const req = sampleReq(payerAddr, issuedAt)

    const digest = reserveSigDigest(operatorId, nodeId, req)
    const reply = await send({ type: 'signBytes', digest: Array.from(digest) })
    expect(reply.type).toBe('signBytes')
    const sig = new Uint8Array((reply as { signature: number[] }).signature)
    expect(sig.length).toBe(64)

    req.payer_sig = Buffer.from(sig).toString('base64')

    // The node's bare ed25519.Verify accepts it — under the payer address's
    // pubkey, for the target the digest was bound to, inside the window.
    const now = issuedAt + 30
    expect(() =>
      verifyReserveRequestFor(
        operatorId,
        nodeId,
        req,
        publicKey,
        now,
        DEFAULT_RESERVE_SKEW_SEC,
        DEPLOYMENT,
      ),
    ).not.toThrow()
  })

  // A digest is random bytes, so about 1 in 2,700 starts with one of the
  // Algorand domain tags ("TX", "MX", …). xhd-wallet-api's signData refuses
  // those; the SDK's xhdSigner, and Go's, sign them as any other.
  it('signs a digest that starts with an Algorand domain tag, as the SDK signer does', async () => {
    const publicKey = await loadPrimary()
    const { rootKey } = await deriveSessionMaterial(PRF_VECTOR)
    const sdk = xhdSigner({ rootKey, publicKey, address: encodeAlgorandAddress(publicKey) })
    for (const tag of ['TX', 'MX', 'Program']) {
      const digest = new Uint8Array(32)
      digest.set(new TextEncoder().encode(tag))
      const reply = await send({ type: 'signBytes', digest: Array.from(digest) })
      expect(reply.type).toBe('signBytes')
      const sig = new Uint8Array((reply as { signature: number[] }).signature)
      expect(sig).toEqual(await sdk.signBytes(sdk.address, digest))
    }
  })

  it('replies sign-failed when the sign itself fails', async () => {
    await loadPrimary()
    const spy = vi
      .spyOn(XHDWalletAPI.prototype, 'signAlgoTransaction')
      .mockRejectedValueOnce(new Error('boom'))
    try {
      const reply = await send({ type: 'signBytes', digest: Array.from(new Uint8Array(32)) })
      expect(reply).toMatchObject({ type: 'error', kind: 'sign-failed', message: 'boom' })
    } finally {
      spy.mockRestore()
    }
  })

  it('is target-bound: a sibling node / other operator rejects it', async () => {
    const publicKey = await loadPrimary()
    const payerAddr = encodeAlgorandAddress(publicKey)
    const operatorId = 42n
    const nodeId = 7n
    const issuedAt = 1_700_000_000
    const req = sampleReq(payerAddr, issuedAt)

    const digest = reserveSigDigest(operatorId, nodeId, req)
    const reply = await send({ type: 'signBytes', digest: Array.from(digest) })
    req.payer_sig = Buffer.from((reply as { signature: number[] }).signature).toString('base64')

    const now = issuedAt + 30
    const verify = (op: bigint, node: bigint) =>
      verifyReserveRequestFor(op, node, req, publicKey, now, DEFAULT_RESERVE_SKEW_SEC, DEPLOYMENT)
    expect(() => verify(operatorId, nodeId + 1n)).toThrow()
    expect(() => verify(operatorId + 1n, nodeId)).toThrow()
    // The correct target still verifies.
    expect(() => verify(operatorId, nodeId)).not.toThrow()
  })

  it('surfaces the expiry sentinel past the window', async () => {
    const publicKey = await loadPrimary()
    const payerAddr = encodeAlgorandAddress(publicKey)
    const operatorId = 42n
    const nodeId = 7n
    const issuedAt = 1_700_000_000
    const req = sampleReq(payerAddr, issuedAt)

    const digest = reserveSigDigest(operatorId, nodeId, req)
    const reply = await send({ type: 'signBytes', digest: Array.from(digest) })
    req.payer_sig = Buffer.from((reply as { signature: number[] }).signature).toString('base64')

    // now well past issued_at + 60s + skew.
    const tooLate = issuedAt + 60 + DEFAULT_RESERVE_SKEW_SEC + 5
    expect(() =>
      verifyReserveRequestFor(
        operatorId,
        nodeId,
        req,
        publicKey,
        tooLate,
        DEFAULT_RESERVE_SKEW_SEC,
        DEPLOYMENT,
      ),
    ).toThrow(ReserveSigExpiredError)
  })
})
