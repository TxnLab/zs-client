// @vitest-environment node
/**
 * `connectSign` with `key: 'tombstone'` on the session-vault worker: a
 * signature as an origin's tombstone key, for the escrow call that writes its
 * own revocation box alone (../connect/tombstone-rule.ts), on the escrow app
 * and network the build names, from the PRIMARY slot.
 */
import { ed25519 } from '@noble/curves/ed25519.js'
import { addSetTombstone, withReadBudget } from '@txnlab/zerosignal'
import { tombstoneBoxKey } from '@txnlab/zs-proto/escrow'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real derivations, with every seed each returns kept, so a test can see
// which ones the worker made and what it did to them afterwards.
const tombstoneSeeds: Uint8Array[] = []
const cardSeeds: Uint8Array[] = []
vi.mock('../connect/tombstone', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connect/tombstone')>()
  return {
    ...actual,
    deriveConnectTombstoneSeed: (...args: Parameters<typeof actual.deriveConnectTombstoneSeed>) => {
      const seed = actual.deriveConnectTombstoneSeed(...args)
      tombstoneSeeds.push(seed)
      return seed
    },
  }
})
vi.mock('../connect/seed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../connect/seed')>()
  return {
    ...actual,
    deriveConnectSeed: (...args: Parameters<typeof actual.deriveConnectSeed>) => {
      const seed = actual.deriveConnectSeed(...args)
      cardSeeds.push(seed)
      return seed
    },
  }
})

import { __resetEscrowAppIdCacheForTests } from '../algorand/escrow-app-id'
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
const AUX_PRF = new Uint8Array(32).map((_, i) => (i * 19 + 2) & 0xff)
const ORIGIN = 'https://app.example.com'
const ESCROW_APP_ID = 3_210_789_456n
const OTHER_APP_ID = 1_002_541_853n

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const MAINNET = {
  genesisID: 'mainnet-v1.0',
  genesisHash: b64('wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='),
}
const TESTNET = {
  genesisID: 'testnet-v1.0',
  genesisHash: b64('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI='),
}

class CapturePort implements MessagePortLike {
  messages: VaultPortMessage[] = []
  postMessage(msg: VaultPortMessage): void {
    this.messages.push(msg)
  }
}

let port: CapturePort
let nextId = 1

// A mainnet build with its escrow app id: the rule pins both.
beforeEach(async () => {
  vi.stubEnv('VITE_ZS_CONNECT', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', String(ESCROW_APP_ID))
  __resetEscrowAppIdCacheForTests()
  port = new CapturePort()
  registerPort(port)
  await send({ type: 'clear' })
  tombstoneSeeds.length = 0
  cardSeeds.length = 0
})

afterEach(() => {
  vi.unstubAllEnvs()
  __resetEscrowAppIdCacheForTests()
})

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

interface Session {
  rootKey: Uint8Array
  main: string
}

async function loadPrimary(): Promise<Session> {
  const { rootKey, publicKey } = await deriveSessionMaterial(PRF_VECTOR)
  await send({
    type: 'load',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
    prfBytes: Array.from(PRF_VECTOR),
    loadedAt: Date.now(),
  })
  return { rootKey, main: algosdk.encodeAddress(publicKey) }
}

async function loadAuxiliary(): Promise<Session> {
  const { rootKey, publicKey } = await deriveSessionMaterial(AUX_PRF)
  await send({
    type: 'loadAuxiliary',
    rootKey: Array.from(rootKey),
    publicKey: Array.from(publicKey),
  })
  return { rootKey, main: algosdk.encodeAddress(publicKey) }
}

const tombstoneKey = (rootKey: Uint8Array, generation: number, origin = ORIGIN) =>
  deriveConnectTombstonePublicKey(rootKey, origin, generation)
const tombstoneAddress = (rootKey: Uint8Array, generation: number, origin = ORIGIN) =>
  algosdk.encodeAddress(tombstoneKey(rootKey, generation, origin))
const cardKey = (rootKey: Uint8Array, generation: number) =>
  ed25519.getPublicKey(deriveConnectSeed(rootKey, ORIGIN, generation))
const cardAddress = (rootKey: Uint8Array, generation: number) =>
  algosdk.encodeAddress(cardKey(rootKey, generation))

interface CallFields {
  /** The key that sends the call and whose box it names. */
  key: Uint8Array
  /** Main's account, which pays the box's minimum balance. */
  payer: string
  appId?: bigint
  network?: { genesisID: string; genesisHash: Uint8Array }
  note?: Uint8Array
  rekeyTo?: string
}

/**
 * The setTombstone leg after main's payment: from the SDK's builder, as the
 * kill group builds it, or by hand for a note or a rekey, which the builder
 * cannot set and the worker must refuse.
 */
function setCall(fields: CallFields): Uint8Array {
  const appId = fields.appId ?? ESCROW_APP_ID
  const network = fields.network ?? MAINNET
  const params: algosdk.SuggestedParams = {
    fee: 0n,
    flatFee: true,
    firstValid: 67_543_198n,
    lastValid: 67_543_208n,
    ...network,
    minFee: 1000,
  }
  const signer = algosdk.makeEmptyTransactionSigner()
  const atc = new algosdk.AtomicTransactionComposer()
  if (fields.note === undefined && fields.rekeyTo === undefined) {
    addSetTombstone(atc, {
      appId,
      sender: algosdk.encodeAddress(fields.key),
      signer,
      suggestedParams: params,
      payment: {
        sender: fields.payer,
        signer,
        amount: 15_700n,
        suggestedParams: { ...params, fee: 3_000n },
      },
    })
    return atc.buildGroup()[1].txn.bytesToSign()
  }
  atc.addMethodCall({
    appID: appId,
    method: algosdk.ABIMethod.fromSignature('setTombstone(pay)void'),
    methodArgs: [
      {
        txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: fields.payer,
          receiver: algosdk.getApplicationAddress(appId),
          amount: 15_700n,
          suggestedParams: { ...params, fee: 3_000n },
        }),
        signer,
      },
    ],
    sender: algosdk.encodeAddress(fields.key),
    suggestedParams: params,
    // As the SDK's builder names them, so only the note or the rekey differs.
    boxes: withReadBudget([tombstoneBoxKey(algosdk.encodeAddress(fields.key))]),
    note: fields.note,
    rekeyTo: fields.rekeyTo,
    signer,
  })
  return atc.buildGroup()[1].txn.bytesToSign()
}

const ownCall = (s: Session, over: Partial<CallFields> = {}) =>
  setCall({ key: tombstoneKey(s.rootKey, 0), payer: s.main, ...over })

function signAsTombstone(message: Uint8Array, generation = 0, origin = ORIGIN, key = 'tombstone') {
  return send({
    type: 'connectSign',
    origin,
    generation,
    key,
    message: Array.from(message),
  } as VaultRequest)
}

const signatureOf = (reply: VaultPortMessage) =>
  new Uint8Array((reply as unknown as { signature: number[] }).signature)

describe('worker-protocol connectSign as the tombstone key', () => {
  it('signs its setTombstone call so it verifies under the key connectKeys gives, and not the card’s', async () => {
    const session = await loadPrimary()
    const call = setCall({ key: tombstoneKey(session.rootKey, 2), payer: session.main })

    const reply = await signAsTombstone(call, 2)
    expect(reply).toMatchObject({ type: 'connectSign' })

    const keys = (await send({
      type: 'connectKeys',
      origin: ORIGIN,
      generation: 2,
    })) as unknown as { card: number[]; tombstone: number[] }
    expect(ed25519.verify(signatureOf(reply), call, new Uint8Array(keys.tombstone))).toBe(true)
    expect(ed25519.verify(signatureOf(reply), call, new Uint8Array(keys.card))).toBe(false)
  })

  // The card's key is the app's; nothing on the tombstone's path needs it.
  it('never derives the card’s seed, and wipes the tombstone’s', async () => {
    const session = await loadPrimary()
    const reply = await signAsTombstone(ownCall(session))
    expect(reply).toMatchObject({ type: 'connectSign' })
    expect(Object.keys(reply).sort()).toEqual(['id', 'signature', 'type'])
    expect(cardSeeds).toHaveLength(0)
    expect(tombstoneSeeds).toHaveLength(1)
    expect(tombstoneSeeds[0].every((b) => b === 0)).toBe(true)
  })

  it('wipes the tombstone’s seed after a refusal too', async () => {
    const session = await loadPrimary()
    const reply = await signAsTombstone(ownCall(session, { appId: OTHER_APP_ID }))
    expect(reply).toMatchObject({
      type: 'error',
      kind: 'invalid-connect-request',
      message: 'not the tombstone call for this key',
    })
    expect(tombstoneSeeds).toHaveLength(1)
    expect(tombstoneSeeds[0].every((b) => b === 0)).toBe(true)
    expect(cardSeeds).toHaveLength(0)
  })

  it.each([
    ['the call on another app', (s: Session) => ownCall(s, { appId: OTHER_APP_ID })],
    ['the call on another network', (s: Session) => ownCall(s, { network: TESTNET })],
    [
      'another network’s genesis hash under this one’s id',
      (s: Session) =>
        ownCall(s, { network: { genesisID: MAINNET.genesisID, genesisHash: TESTNET.genesisHash } }),
    ],
    ['the call with a note', (s: Session) => ownCall(s, { note: new Uint8Array([1]) })],
    ['the call with a rekey', (s: Session) => ownCall(s, { rekeyTo: s.main })],
    [
      'the call for the next generation’s key',
      (s: Session) => setCall({ key: tombstoneKey(s.rootKey, 1), payer: s.main }),
    ],
    [
      'the call for another origin’s key',
      (s: Session) =>
        setCall({ key: tombstoneKey(s.rootKey, 0, 'https://other.example.com'), payer: s.main }),
    ],
    [
      'the call from the card, for the card’s box',
      (s: Session) => setCall({ key: cardKey(s.rootKey, 0), payer: s.main }),
    ],
    [
      'a zero payment from the tombstone key to itself',
      (s: Session) =>
        algosdk
          .makePaymentTxnWithSuggestedParamsFromObject({
            sender: tombstoneAddress(s.rootKey, 0),
            receiver: tombstoneAddress(s.rootKey, 0),
            amount: 0n,
            suggestedParams: {
              fee: 0n,
              flatFee: true,
              firstValid: 10n,
              lastValid: 20n,
              ...MAINNET,
              minFee: 1000,
            },
          })
          .bytesToSign(),
    ],
    ['bytes that are no transaction', () => new Uint8Array([0x54, 0x58, 1, 2, 3])],
  ])('refuses %s', async (_name, build) => {
    const session = await loadPrimary()
    const reply = await signAsTombstone(build(session), 0)
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
  })

  // The app id is the build's: the same bytes sign once the build names it.
  it('signs a call on the app the build names, and only that one', async () => {
    const session = await loadPrimary()
    const onOther = ownCall(session, { appId: OTHER_APP_ID })
    expect(await signAsTombstone(onOther)).toMatchObject({ type: 'error' })
    vi.stubEnv('VITE_ZS_ESCROW_APP_ID', String(OTHER_APP_ID))
    __resetEscrowAppIdCacheForTests()
    expect(await signAsTombstone(onOther)).toMatchObject({ type: 'connectSign' })
    expect(await signAsTombstone(ownCall(session))).toMatchObject({ type: 'error' })
  })

  it('on a testnet build, signs testnet’s call and refuses mainnet’s', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    const session = await loadPrimary()
    expect(await signAsTombstone(ownCall(session, { network: TESTNET }))).toMatchObject({
      type: 'connectSign',
    })
    expect(await signAsTombstone(ownCall(session))).toMatchObject({
      type: 'error',
      kind: 'invalid-connect-request',
    })
  })

  // A localnet's genesis is made fresh by each reset; there is none to pin.
  it('on a localnet build, signs the call whatever its genesis', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    const session = await loadPrimary()
    const dockernet = { genesisID: 'dockernet-v1', genesisHash: new Uint8Array(32).fill(7) }
    for (const network of [dockernet, MAINNET, TESTNET]) {
      expect(await signAsTombstone(ownCall(session, { network }))).toMatchObject({
        type: 'connectSign',
      })
    }
  })

  it('errors, signing nothing and deriving nothing, when the build names no escrow app', async () => {
    const session = await loadPrimary()
    vi.stubEnv('VITE_ZS_ESCROW_APP_ID', '')
    __resetEscrowAppIdCacheForTests()
    const reply = await signAsTombstone(ownCall(session))
    expect(reply).toMatchObject({ type: 'error', kind: 'internal' })
    expect('signature' in reply).toBe(false)
    expect(tombstoneSeeds).toHaveLength(0)
  })

  it('errors, signing nothing, when the build names no known network', async () => {
    const session = await loadPrimary()
    vi.stubEnv('VITE_ALGOD_NETWORK', 'betanet')
    const reply = await signAsTombstone(ownCall(session))
    expect(reply).toMatchObject({ type: 'error', kind: 'internal' })
    expect('signature' in reply).toBe(false)
    expect(tombstoneSeeds).toHaveLength(0)
  })

  // The old marker key is gone; nothing of it is left to answer to.
  it('treats marker as an unknown key', async () => {
    const session = await loadPrimary()
    const reply = await signAsTombstone(ownCall(session), 0, ORIGIN, 'marker')
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
    expect(tombstoneSeeds).toHaveLength(0)
    expect(cardSeeds).toHaveLength(0)
  })

  it('refuses bytes without the TX tag before deriving anything', async () => {
    const session = await loadPrimary()
    const reply = await signAsTombstone(ownCall(session).slice(2))
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
    expect(tombstoneSeeds).toHaveLength(0)
  })

  it('does not sign as the auxiliary account’s tombstone key', async () => {
    await loadPrimary()
    const aux = await loadAuxiliary()
    const reply = await signAsTombstone(ownCall(aux))
    expect(reply).toMatchObject({ type: 'error', kind: 'invalid-connect-request' })
  })

  it('errors with no-session-key when no primary session is loaded', async () => {
    const session = await loadPrimary()
    const call = ownCall(session)
    await send({ type: 'clear' })
    expect(await signAsTombstone(call)).toMatchObject({ type: 'error', kind: 'no-session-key' })
    await loadAuxiliary()
    expect(await signAsTombstone(call)).toMatchObject({ type: 'error', kind: 'no-session-key' })
    expect(tombstoneSeeds).toHaveLength(0)
  })

  it.each([[''], ['0'], ['true']])(
    'answers unknown-message, deriving nothing, when the flag is %j',
    async (flag) => {
      const session = await loadPrimary()
      vi.stubEnv('VITE_ZS_CONNECT', flag)
      const before = port.messages.length
      const reply = await signAsTombstone(ownCall(session))
      expect(reply).toMatchObject({ type: 'error', kind: 'unknown-message' })
      await new Promise((r) => setTimeout(r, 20))
      expect(port.messages.slice(before)).toEqual([reply])
      expect(tombstoneSeeds).toHaveLength(0)
      expect(cardSeeds).toHaveLength(0)
    },
  )
})

describe('worker-protocol connectKeys for the auxiliary slot', () => {
  it('returns the auxiliary account’s keys, not the primary’s', async () => {
    const primary = await loadPrimary()
    const aux = await loadAuxiliary()
    const reply = (await send({
      type: 'connectKeys',
      origin: ORIGIN,
      generation: 1,
      slot: 'auxiliary',
    })) as unknown as { type: string; card: number[]; tombstone: number[] }
    expect(reply.type).toBe('connectKeys')
    // Before this test derives any seed of its own.
    expect(cardSeeds).toHaveLength(1)
    expect(cardSeeds[0].every((b) => b === 0)).toBe(true)
    expect(algosdk.encodeAddress(new Uint8Array(reply.card))).toBe(cardAddress(aux.rootKey, 1))
    expect(algosdk.encodeAddress(new Uint8Array(reply.tombstone))).toBe(
      tombstoneAddress(aux.rootKey, 1),
    )
    expect(algosdk.encodeAddress(new Uint8Array(reply.card))).not.toBe(
      cardAddress(primary.rootKey, 1),
    )
  })

  it('errors with no-session-key when the auxiliary slot is empty', async () => {
    await loadPrimary()
    const reply = await send({
      type: 'connectKeys',
      origin: ORIGIN,
      generation: 0,
      slot: 'auxiliary',
    })
    expect(reply).toMatchObject({ type: 'error', kind: 'no-session-key' })
  })

  it('answers for the primary slot when asked for it by name', async () => {
    const primary = await loadPrimary()
    await loadAuxiliary()
    const reply = (await send({
      type: 'connectKeys',
      origin: ORIGIN,
      generation: 0,
      slot: 'primary',
    })) as unknown as { card: number[] }
    expect(algosdk.encodeAddress(new Uint8Array(reply.card))).toBe(cardAddress(primary.rootKey, 0))
  })

  // Only the public keys may come from the auxiliary slot.
  it('does not let a site’s grant key or connectSign read the auxiliary slot', async () => {
    await loadAuxiliary()
    for (const req of [
      { type: 'connectGrantSeed', origin: ORIGIN, grantId: '7', slot: 'auxiliary' },
      {
        type: 'connectSign',
        origin: ORIGIN,
        generation: 0,
        key: 'card',
        message: [0x54, 0x58, 1],
        slot: 'auxiliary',
      },
    ]) {
      const reply = await send(req as unknown as VaultRequest)
      expect(reply).toMatchObject({ type: 'error', kind: 'no-session-key' })
    }
    expect(cardSeeds).toHaveLength(0)
  })
})
