import algosdk from 'algosdk'
import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import { describe, expect, it } from 'vitest'

import type { Signer } from '../auth/sign-submit'

import { makeAccountTransactionSigner } from './signer.ts'

const MOCK_SIG_BYTE = 0x42
const mockSigBytes = () => new Uint8Array(64).fill(MOCK_SIG_BYTE)

const SUGGESTED_PARAMS: algosdk.SuggestedParams = {
  fee: 0,
  flatFee: false,
  firstValid: 1000,
  lastValid: 2000,
  genesisID: 'testnet-v1.0',
  genesisHash: new Uint8Array(32),
  minFee: 1000,
}

function makeMockSigner(
  impl: (msg: Uint8Array) => Promise<Uint8Array> | Uint8Array = () => mockSigBytes(),
): Signer & { calls: Uint8Array[] } {
  const calls: Uint8Array[] = []
  return {
    calls,
    async sign(message) {
      calls.push(message)
      return impl(message)
    },
  }
}

function makeGroup(address: string): algosdk.Transaction[] {
  const t0 = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address,
    receiver: address,
    amount: 0,
    suggestedParams: SUGGESTED_PARAMS,
  })
  const t1 = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address,
    receiver: address,
    amount: 1,
    suggestedParams: SUGGESTED_PARAMS,
  })
  return algosdk.assignGroupID([t0, t1])
}

describe('makeAccountTransactionSigner — adapter shape', () => {
  it('signs each requested index, attaches signature, returns msgpack-encoded signed bytes', async () => {
    const account = algosdk.generateAccount()
    const address = account.addr.toString()
    const group = makeGroup(address)
    const mock = makeMockSigner()

    const signer = makeAccountTransactionSigner(mock, address)
    const out = await signer(group, [0, 1])

    expect(out).toHaveLength(2)
    expect(mock.calls).toHaveLength(2)
    // Each request's input was the corresponding txn's bytesToSign().
    expect(mock.calls[0]).toEqual(group[0].bytesToSign())
    expect(mock.calls[1]).toEqual(group[1].bytesToSign())

    for (let i = 0; i < 2; i++) {
      const decoded = algosdk.decodeSignedTransaction(out[i])
      expect(decoded.sig).toBeDefined()
      expect(Array.from(decoded.sig!)).toEqual(Array.from(mockSigBytes()))
    }
  })

  it('returns results in requested-index order, not group order', async () => {
    const account = algosdk.generateAccount()
    const address = account.addr.toString()
    const group = makeGroup(address)
    const mock = makeMockSigner()

    const signer = makeAccountTransactionSigner(mock, address)
    const out = await signer(group, [1, 0])

    expect(out).toHaveLength(2)
    // First entry must correspond to group[1], second to group[0].
    expect(mock.calls[0]).toEqual(group[1].bytesToSign())
    expect(mock.calls[1]).toEqual(group[0].bytesToSign())
  })

  it('throws synchronously when address is empty', () => {
    const mock = makeMockSigner()
    expect(() => makeAccountTransactionSigner(mock, '')).toThrow(/address is required/)
  })

  it('propagates errors from the underlying signer', async () => {
    const account = algosdk.generateAccount()
    const address = account.addr.toString()
    const group = makeGroup(address)
    const mock = makeMockSigner(() => {
      throw new Error('worker exploded')
    })

    const signer = makeAccountTransactionSigner(mock, address)
    await expect(signer(group, [0])).rejects.toThrow('worker exploded')
  })
})

// Mirrors the session-provider seam: the payer signer is registered once on
// the AlgorandClient at session-unlock, and "de-registered" on session-lock
// by re-registering a throw-on-call stub (algokit-utils 9.2.0 has no signer
// removal API). The threat model: a locked session must fail loudly at
// signing time rather than silently sign with a stale signer.
// A card rekeyed to the user's account is swept by transactions the card
// sends and the user's key signs. algod accepts those only when the signed
// transaction names the signing account.
describe('makeAccountTransactionSigner — signing for another sender', () => {
  it('names the signing account as sgnr when it is not the sender', async () => {
    const sender = algosdk.generateAccount().addr.toString()
    const authority = algosdk.generateAccount().addr.toString()
    const group = makeGroup(sender)

    const [signed] = await makeAccountTransactionSigner(makeMockSigner(), authority)(group, [0])

    const decoded = algosdk.decodeSignedTransaction(signed)
    expect(decoded.txn.sender.toString()).toBe(sender)
    expect(decoded.sgnr?.toString()).toBe(authority)
  })

  it('leaves sgnr out when the sender signs for itself', async () => {
    const sender = algosdk.generateAccount().addr.toString()
    const group = makeGroup(sender)

    const [signed] = await makeAccountTransactionSigner(makeMockSigner(), sender)(group, [0])

    expect(algosdk.decodeSignedTransaction(signed).sgnr).toBeUndefined()
  })
})

describe('payer signer registration lifecycle (AlgorandClient.setSigner)', () => {
  const lockedSigner: algosdk.TransactionSigner = () => {
    throw new Error('session locked: no payer signer registered')
  }

  it('resolves the registered signer while unlocked, then throws on invocation once locked', async () => {
    const account = algosdk.generateAccount()
    const address = account.addr.toString()
    const group = makeGroup(address)
    const mock = makeMockSigner()

    const algorand = AlgorandClient.testNet()
    algorand.setSigner(address, makeAccountTransactionSigner(mock, address))

    // Unlocked: getSigner(sender) resolves the real signer and it signs.
    const live = algorand.account.getSigner(address)
    const out = await live(group, [0, 1])
    expect(out).toHaveLength(2)

    // Locked: re-register the throwing stub. getSigner still resolves a
    // function synchronously (no removal), but invoking it fails loudly.
    algorand.setSigner(address, lockedSigner)
    const locked = algorand.account.getSigner(address)
    expect(() => locked(group, [0, 1])).toThrow(/session locked/)
  })

  it('getSigner throws for an address with no registered signer', () => {
    const account = algosdk.generateAccount()
    const algorand = AlgorandClient.testNet()
    expect(() => algorand.account.getSigner(account.addr.toString())).toThrow(/No signer found/)
  })
})
