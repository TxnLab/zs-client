// @vitest-environment node
import { ed25519 } from '@noble/curves/ed25519.js'
import { addSetTombstone } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { __resetEscrowAppIdCacheForTests } from '../algorand/escrow-app-id'
import { deriveConnectSeed } from '../connect/seed'
import { deriveConnectTombstonePublicKey } from '../connect/tombstone'
import { deriveSessionMaterial } from './crypto'
import { SessionClient } from './session-client'
import {
  handleMessage,
  registerPort,
  type MessagePortLike,
  type VaultPortMessage,
  type VaultRequestMessage,
} from './worker-protocol'

interface SessionClientInternals {
  port: unknown
  wireMessages(port: EventTarget): void
}

// The client wired to the real worker handler, as the SharedWorker connects
// them.
function connected(): SessionClient {
  const client = new SessionClient()
  const internals = client as unknown as SessionClientInternals
  const tab = new EventTarget()
  const worker: MessagePortLike = {
    postMessage: (msg: VaultPortMessage) =>
      tab.dispatchEvent(new MessageEvent('message', { data: msg })),
  }
  registerPort(worker)
  internals.port = {
    postMessage: (msg: VaultRequestMessage) => handleMessage(worker, msg),
  }
  internals.wireMessages(tab)
  return client
}

const ESCROW_APP_ID = 1001n

// Localnet, so the tombstone rule leaves the genesis hash free.
beforeEach(() => {
  vi.stubEnv('VITE_ZS_CONNECT', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', String(ESCROW_APP_ID))
  __resetEscrowAppIdCacheForTests()
})
afterEach(() => {
  vi.unstubAllEnvs()
  __resetEscrowAppIdCacheForTests()
})

// The generation walk reads the TOMBSTONE key's box. Handed the card's key in
// its place, it would find no tombstone for any generation and never see a
// revoke.
it('connectKeys returns the card key as card and the tombstone key as tombstone', async () => {
  const material = await deriveSessionMaterial(new Uint8Array(32).fill(3))
  const client = connected()
  await client.load(material.rootKey, material.publicKey, new Uint8Array(32).fill(3))

  const { card, tombstone } = await client.connectKeys('https://app.example.com', 1)

  expect(card).toEqual(
    ed25519.getPublicKey(deriveConnectSeed(material.rootKey, 'https://app.example.com', 1)),
  )
  expect(tombstone).toEqual(
    deriveConnectTombstonePublicKey(material.rootKey, 'https://app.example.com', 1),
  )
})

it('connectSign returns the card’s signature over the bytes given', async () => {
  const material = await deriveSessionMaterial(new Uint8Array(32).fill(3))
  const client = connected()
  await client.load(material.rootKey, material.publicKey, new Uint8Array(32).fill(3))
  const message = new Uint8Array([0x54, 0x58, 1, 2, 3])

  const signature = await client.connectSign('https://app.example.com', 1, message)

  const card = ed25519.getPublicKey(
    deriveConnectSeed(material.rootKey, 'https://app.example.com', 1),
  )
  expect(ed25519.verify(signature, message, card)).toBe(true)
})

// The account-move gate asks for the leaving account's cards while the new
// account holds the primary slot.
it('connectKeys answers for the auxiliary slot when asked, and the primary by default', async () => {
  const primary = await deriveSessionMaterial(new Uint8Array(32).fill(3))
  const aux = await deriveSessionMaterial(new Uint8Array(32).fill(4))
  const client = connected()
  await client.load(primary.rootKey, primary.publicKey, new Uint8Array(32).fill(3))
  await client.loadAuxiliary(aux.rootKey, aux.publicKey)

  const leaving = await client.connectKeys('https://app.example.com', 0, 'auxiliary')
  expect(leaving.card).toEqual(
    ed25519.getPublicKey(deriveConnectSeed(aux.rootKey, 'https://app.example.com', 0)),
  )
  expect(leaving.tombstone).toEqual(
    deriveConnectTombstonePublicKey(aux.rootKey, 'https://app.example.com', 0),
  )
  const current = await client.connectKeys('https://app.example.com', 0)
  expect(current.card).toEqual(
    ed25519.getPublicKey(deriveConnectSeed(primary.rootKey, 'https://app.example.com', 0)),
  )
})

it('connectSign signs as the tombstone key when asked, for its setTombstone call', async () => {
  const material = await deriveSessionMaterial(new Uint8Array(32).fill(3))
  const client = connected()
  await client.load(material.rootKey, material.publicKey, new Uint8Array(32).fill(3))
  const tombstoneKey = deriveConnectTombstonePublicKey(
    material.rootKey,
    'https://app.example.com',
    1,
  )
  const params: algosdk.SuggestedParams = {
    fee: 0,
    flatFee: true,
    firstValid: 10n,
    lastValid: 20n,
    genesisHash: new Uint8Array(32).fill(1),
    minFee: 1000,
  }
  const signer = algosdk.makeEmptyTransactionSigner()
  const atc = new algosdk.AtomicTransactionComposer()
  // The SDK's builder, as the kill group uses it: what the worker is asked to
  // sign is what the app really sends.
  addSetTombstone(atc, {
    appId: ESCROW_APP_ID,
    sender: algosdk.encodeAddress(tombstoneKey),
    signer,
    suggestedParams: params,
    payment: {
      sender: algosdk.encodeAddress(material.publicKey),
      signer,
      amount: 15_700n,
      suggestedParams: { ...params, fee: 2_000n },
    },
  })
  const message = atc.buildGroup()[1].txn.bytesToSign()

  const signature = await client.connectSign('https://app.example.com', 1, message, 'tombstone')

  expect(ed25519.verify(signature, message, tombstoneKey)).toBe(true)
})
