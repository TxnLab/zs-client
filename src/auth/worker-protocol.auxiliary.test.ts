// @vitest-environment node
/**
 * Auxiliary-slot behaviors on the session-vault worker:
 *
 *  - `sign` with `signWith: 'auxiliary'` errors with `no-session-key` when
 *    nothing is loaded into the aux slot (default path is `'primary'`).
 *  - `clearAuxiliary` is a no-op on empty state and replies success.
 *  - `clear` zeroizes both slots; `status` reports the aux fields.
 *
 * The loaders that populate the aux slot are consumer-specific and ship in
 * the migration / recovery prompts — this suite covers only the generic
 * capability shipped with the sweep core.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { ed25519 } from '@noble/curves/ed25519.js'
import { entropyToMnemonic } from '@scure/bip39'
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english.js'
import { solanaKeyFromEntropy } from '@txnlab/zerosignal/accounts/solana'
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

// A second, distinct PRF input standing in for the SOURCE account (A) in a
// Path-2 account-to-account move — a different passkey than the primary.
const PRF_VECTOR_SOURCE = new Uint8Array([
  0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xb0, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7,
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7,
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

describe('worker-protocol auxiliary slot', () => {
  it('sign with signWith=auxiliary errors when no aux key loaded', async () => {
    // Load only the primary slot.
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })

    const reply = await send({
      type: 'sign',
      message: Array.from(new Uint8Array(32)),
      signWith: 'auxiliary',
    })
    expect((reply as { type: string }).type).toBe('error')
    expect((reply as { kind: string }).kind).toBe('no-session-key')
    expect((reply as { message: string }).message).toMatch(/auxiliary/)
  })

  it('sign defaults to primary slot (back-compat)', async () => {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })

    const reply = await send({
      type: 'sign',
      message: Array.from(new Uint8Array(32)),
    })
    expect((reply as { type: string }).type).toBe('sign')
    expect((reply as { signature: number[] }).signature.length).toBe(64)
  })

  it('clearAuxiliary on empty state replies ok', async () => {
    const reply = await send({ type: 'clearAuxiliary' })
    expect((reply as { type: string }).type).toBe('clearAuxiliary')
    expect((reply as { ok: boolean }).ok).toBe(true)
  })

  it('status reports the auxiliary fields (always present, defaulting to empty)', async () => {
    const reply = await send({ type: 'status' })
    expect((reply as { type: string }).type).toBe('status')
    const s = reply as unknown as {
      hasKey: boolean
      hasAuxiliaryKey: boolean
      auxiliaryLoadedAt: number | null
      auxiliaryPublicKey: number[] | null
    }
    expect(s.hasKey).toBe(false)
    expect(s.hasAuxiliaryKey).toBe(false)
    expect(s.auxiliaryLoadedAt).toBeNull()
    expect(s.auxiliaryPublicKey).toBeNull()
  })

  it('clearAuxiliary does not disturb the primary slot', async () => {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })

    await send({ type: 'clearAuxiliary' })

    const reply = await send({ type: 'status' })
    const s = reply as unknown as {
      hasKey: boolean
      publicKey: number[] | null
    }
    expect(s.hasKey).toBe(true)
    expect(s.publicKey).toEqual(Array.from(publicKey))
  })
})

// Account-to-account migration (Path 2). Covers `loadAuxiliary` — the
// loader that lands a SOURCE account's pre-derived rootKey in the aux slot
// from a fresh PRF assertion against that account's own credential (the
// main thread runs the assertion + `deriveSessionMaterial`; the worker only
// stores the result).
describe('worker-protocol loadAuxiliary (account-to-account migration)', () => {
  it('lands the source pubkey in the aux slot and replies with loadedAt', async () => {
    const { publicKey: sourcePk } = await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    const { rootKey: sourceRoot } = await deriveSessionMaterial(PRF_VECTOR_SOURCE)

    const reply = await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(sourceRoot),
      publicKey: Array.from(sourcePk),
    })
    expect((reply as { type: string }).type).toBe('loadAuxiliary')
    expect(typeof (reply as { loadedAt: number }).loadedAt).toBe('number')

    const status = (await send({ type: 'status' })) as unknown as {
      hasKey: boolean
      hasAuxiliaryKey: boolean
      auxiliaryPublicKey: number[] | null
    }
    expect(status.hasKey).toBe(false) // primary never touched
    expect(status.hasAuxiliaryKey).toBe(true)
    expect(status.auxiliaryPublicKey).toEqual(Array.from(sourcePk))
  })

  it('a subsequent primary load does NOT clear the aux slot (mint-destination-after-source ordering)', async () => {
    // The load-bearing invariant for the move: load source (A) into aux,
    // THEN mint destination (B) as primary via `load`. The primary load must
    // leave A in the aux slot so the sweep can still sign A's legs.
    const { rootKey: sourceRoot, publicKey: sourcePk } =
      await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(sourceRoot),
      publicKey: Array.from(sourcePk),
    })

    const { rootKey: destRoot, publicKey: destPk } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(destRoot),
      publicKey: Array.from(destPk),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })

    const status = (await send({ type: 'status' })) as unknown as {
      hasKey: boolean
      publicKey: number[] | null
      hasAuxiliaryKey: boolean
      auxiliaryPublicKey: number[] | null
    }
    expect(status.hasKey).toBe(true)
    expect(status.publicKey).toEqual(Array.from(destPk))
    expect(status.hasAuxiliaryKey).toBe(true)
    expect(status.auxiliaryPublicKey).toEqual(Array.from(sourcePk))
  })

  it('sign and derive route to the source key via the auxiliary slot', async () => {
    const { rootKey: sourceRoot, publicKey: sourcePk } =
      await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(sourceRoot),
      publicKey: Array.from(sourcePk),
    })
    // Mint destination as primary alongside it.
    const { rootKey: destRoot, publicKey: destPk } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(destRoot),
      publicKey: Array.from(destPk),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })

    // Sweep legs: A signs with the aux slot; distinct key → distinct sig.
    const primarySig = (await send({
      type: 'sign',
      message: Array.from(new Uint8Array(32)),
      signWith: 'primary',
    })) as { signature: number[] }
    const auxSig = (await send({
      type: 'sign',
      message: Array.from(new Uint8Array(32)),
      signWith: 'auxiliary',
    })) as { signature: number[] }
    expect(primarySig.signature).not.toEqual(auxSig.signature)

    // History carry: A's dek.content derives off the aux slot, B's off
    // primary — they must differ so re-encrypt-under-B is a real recode.
    const auxDek = (await send({
      type: 'derive',
      info: 'dek.content',
      slot: 'auxiliary',
    })) as { identity: string }
    const primaryDek = (await send({
      type: 'derive',
      info: 'dek.content',
      slot: 'primary',
    })) as { identity: string }
    expect(auxDek.identity).not.toEqual(primaryDek.identity)
  })

  it('loadAuxiliary replaces a prior aux load (clearAuxiliaryState first)', async () => {
    const legacy = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(legacy.rootKey),
      publicKey: Array.from(legacy.publicKey),
    })
    const source = await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(source.rootKey),
      publicKey: Array.from(source.publicKey),
    })

    const status = (await send({ type: 'status' })) as unknown as {
      auxiliaryPublicKey: number[] | null
    }
    expect(status.auxiliaryPublicKey).toEqual(Array.from(source.publicKey))
  })

  // A reserve signed by the aux slot would bind a ticket to the wrong payer.
  it('signBytes signs with the primary key only, whatever the request names', async () => {
    const source = await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(source.rootKey),
      publicKey: Array.from(source.publicKey),
    })
    const digest = Array.from(new Uint8Array(32).fill(5))
    const auxOnly = await send({ type: 'signBytes', digest })
    expect(auxOnly).toMatchObject({ type: 'error', kind: 'no-session-key' })

    const dest = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(dest.rootKey),
      publicKey: Array.from(dest.publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: Date.now(),
    })
    const primary = (await send({ type: 'sign', message: digest, signWith: 'primary' })) as {
      signature: number[]
    }
    const smuggled = (await send({
      type: 'signBytes',
      digest,
      signWith: 'auxiliary',
    } as VaultRequest)) as { signature: number[] }
    expect(smuggled.signature).toEqual(primary.signature)
  })
})

// An account move sweeps the source's Solana account too, so the aux slot
// holds its Solana key: the same one the source's own session derives.
describe('worker-protocol auxiliary Solana key', () => {
  async function loadPrimary() {
    const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    await send({
      type: 'load',
      rootKey: Array.from(rootKey),
      publicKey: Array.from(publicKey),
      prfBytes: Array.from(PRF_VECTOR),
      loadedAt: 1,
    })
  }

  async function solanaAddress(slot: 'primary' | 'auxiliary') {
    return send({ type: 'solanaKey', slot }) as Promise<{ address?: string; kind?: string }>
  }

  it('derives the source’s Solana key from the PRF bytes loadAuxiliary carries', async () => {
    await loadPrimary()
    const src = await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(src.rootKey),
      publicKey: Array.from(src.publicKey),
      prfBytes: Array.from(PRF_VECTOR_SOURCE),
    })
    expect((await solanaAddress('auxiliary')).address).toBe(
      solanaKeyFromEntropy(PRF_VECTOR_SOURCE).address,
    )
    expect((await solanaAddress('primary')).address).toBe(solanaKeyFromEntropy(PRF_VECTOR).address)
  })

  it('signs with the aux Solana key only when asked for the aux slot', async () => {
    await loadPrimary()
    const src = await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(src.rootKey),
      publicKey: Array.from(src.publicKey),
      prfBytes: Array.from(PRF_VECTOR_SOURCE),
    })
    const msg = new Uint8Array([1, 2, 3])
    const aux = (await send({ type: 'solanaSign', message: [1, 2, 3], slot: 'auxiliary' })) as {
      signature: number[]
    }
    const primary = (await send({ type: 'solanaSign', message: [1, 2, 3] })) as {
      signature: number[]
    }
    const auxKey = solanaKeyFromEntropy(PRF_VECTOR_SOURCE)
    expect(ed25519.verify(new Uint8Array(aux.signature), msg, auxKey.publicKey)).toBe(true)
    expect(
      ed25519.verify(
        new Uint8Array(primary.signature),
        msg,
        solanaKeyFromEntropy(PRF_VECTOR).publicKey,
      ),
    ).toBe(true)
  })

  it('derives the source’s Solana key from a recovery phrase', async () => {
    const phrase = entropyToMnemonic(PRF_VECTOR_SOURCE, englishWordlist)
    await send({ type: 'loadAuxiliaryFromPhrase', phrase })
    expect((await solanaAddress('auxiliary')).address).toBe(
      solanaKeyFromEntropy(PRF_VECTOR_SOURCE).address,
    )
  })

  it('has no aux Solana key without the entropy for one, and none after clearAuxiliary', async () => {
    await loadPrimary()
    const src = await deriveSessionMaterial(PRF_VECTOR_SOURCE)
    await send({
      type: 'loadAuxiliary',
      rootKey: Array.from(src.rootKey),
      publicKey: Array.from(src.publicKey),
    })
    expect((await solanaAddress('auxiliary')).kind).toBe('no-session-key')

    await send({
      type: 'loadAuxiliaryFromPhrase',
      phrase: entropyToMnemonic(PRF_VECTOR_SOURCE, englishWordlist),
    })
    expect((await solanaAddress('auxiliary')).address).toBeDefined()
    await send({ type: 'clearAuxiliary' })
    expect((await solanaAddress('auxiliary')).kind).toBe('no-session-key')
    expect(
      ((await send({ type: 'solanaSign', message: [1], slot: 'auxiliary' })) as { kind?: string })
        .kind,
    ).toBe('no-session-key')
    // The primary's Solana key is untouched.
    expect((await solanaAddress('primary')).address).toBe(solanaKeyFromEntropy(PRF_VECTOR).address)
  })
})
