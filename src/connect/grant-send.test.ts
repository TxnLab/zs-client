import { ed25519 } from '@noble/curves/ed25519.js'
import { grantCalls } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { testAddress } from '../test/grants'

const PARAMS = {
  fee: 5,
  flatFee: false,
  firstValid: 500n,
  lastValid: 1_500n,
  genesisID: 'mainnet-v1.0',
  genesisHash: new Uint8Array(32).fill(3),
  minFee: 1_000,
}
const onceAlgod = { name: 'the algod that sends each request once' }
const readCheckedParams = vi.fn(async (..._args: unknown[]) => PARAMS)
const sendAndConfirm = vi.fn(async (_group: algosdk.AtomicTransactionComposer, _deps: unknown) => ({
  confirmedRound: 505n,
  txIds: ['TX'],
}))
const groupSendDeps = vi.fn((...args: unknown[]) => ({ args }))

vi.mock('../algorand/algod', () => ({ getAlgodClientNoRetry: () => onceAlgod }))
vi.mock('../algorand/escrow', () => ({ resolveUsdcAssetId: async () => 31566704n }))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))
vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: (...args: unknown[]) => readCheckedParams(...args),
}))
vi.mock('./send-group', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./send-group')>()),
  groupSendDeps: (...args: unknown[]) => groupSendDeps(...args),
  sendAndConfirm: (group: algosdk.AtomicTransactionComposer, deps: unknown) =>
    sendAndConfirm(group, deps),
}))

import { sendGrantCalls, type SendGrantCallsArgs } from './grant-send'
import { readRevokeFloor, resetRevokeFloorForTests } from './revoke-floor'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

const SECRET = new Uint8Array(32).fill(4)
const OWNER = algosdk.encodeAddress(ed25519.getPublicKey(SECRET))
const CALLS = [
  grantCalls.create(
    '12',
    { expiresAt: 9n, dailyLimit: 9n, operators: [3n] },
    { usdc: 250_000n, deposit: 461_200n },
  ),
  grantCalls.addKey('12', testAddress(55), {
    expiresAt: 9n,
    maxPerTicket: 9n,
    dailyLimit: 9n,
    totalLimit: 9n,
    maxOpenTickets: 4n,
  }),
]
const args = (over: Partial<SendGrantCallsArgs> = {}): SendGrantCallsArgs => ({
  network: 'mainnet',
  owner: OWNER,
  sign: async (message) => ed25519.sign(message, SECRET),
  minFee: 1_000n,
  note: new Uint8Array([1, 2]),
  lease: new Uint8Array(32).fill(8),
  ...over,
})
const built = (call = 0) => sendAndConfirm.mock.calls[call][0].buildGroup().map((t) => t.txn)

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  resetRevokeFloorForTests()
})

describe('sendGrantCalls', () => {
  it('sends every call as one group from the owner, at the fees it was priced at', async () => {
    readCheckedParams.mockResolvedValueOnce({ ...PARAMS, minFee: 7_000 })
    expect(await sendGrantCalls(CALLS, args())).toEqual({ confirmedRound: 505n })
    const txns = built()
    expect(txns).toHaveLength(5)
    expect(txns.every((t) => t.sender.toString() === OWNER)).toBe(true)
    expect(txns.reduce((sum, t) => sum + t.fee, 0n)).toBe(5_000n)
    const paid = txns.map((t) => t.payment?.amount ?? t.assetTransfer?.amount ?? 0n)
    // The grant's box and deposit, its USDC, and the key's box.
    expect(paid.filter((amount) => amount > 0n)).toEqual([83_700n + 461_200n, 250_000n, 61_300n])
    const escrow = algosdk.getApplicationAddress(3628061142n).toString()
    expect(txns[0].payment?.receiver.toString()).toBe(escrow)
    expect(txns[1].assetTransfer?.receiver.toString()).toBe(escrow)
    expect(txns[1].assetTransfer?.assetIndex).toBe(31566704n)
  })

  // Two groups for one site can then never both land: the network admits one
  // transaction per sender and lease at a time.
  it('carries the note and the lease on its first transaction', async () => {
    await sendGrantCalls(CALLS, args())
    const [first, ...rest] = built()
    expect(first.note).toEqual(new Uint8Array([1, 2]))
    expect(first.lease).toEqual(new Uint8Array(32).fill(8))
    expect(rest.every((t) => t.note.length === 0 && t.lease === undefined)).toBe(true)
  })

  it('is valid for ten rounds only', async () => {
    await sendGrantCalls(CALLS, args())
    expect(built().every((t) => t.firstValid === 500n && t.lastValid === 510n)).toBe(true)
  })

  // A client that sends again could have a refusal answer a second attempt
  // while the first lands.
  it('checks the network, sends and watches through the one client that sends once', async () => {
    const onSend = vi.fn()
    await sendGrantCalls(CALLS, args({ onSend }))
    expect(readCheckedParams).toHaveBeenCalledWith('mainnet', undefined, onceAlgod)
    expect(groupSendDeps).toHaveBeenCalledWith('mainnet', onceAlgod, onSend)
    expect(sendAndConfirm.mock.calls[0][1]).toBe(groupSendDeps.mock.results[0].value)
  })

  it('builds nothing on a node that serves another network', async () => {
    readCheckedParams.mockRejectedValueOnce(new Error('wrong network'))
    await expect(sendGrantCalls(CALLS, args())).rejects.toThrow('wrong network')
    expect(sendAndConfirm).not.toHaveBeenCalled()
  })

  describe('the floor the next read waits for', () => {
    const floor = () => readRevokeFloor('mainnet', OWNER)

    it('is the round it confirmed in', async () => {
      await sendGrantCalls(CALLS, args())
      expect(floor()).toBe(505n)
    })

    it.each([
      ['undecided', new GroupUndecidedError(['TX'], 510n)],
      ['expired', new GroupExpiredError(['TX'], 510n)],
    ])('is the last round it could land in when it is %s', async (_name, err) => {
      sendAndConfirm.mockRejectedValueOnce(err)
      await expect(sendGrantCalls(CALLS, args())).rejects.toBe(err)
      expect(floor()).toBe(510n)
    })

    it.each([
      ['refused', new GroupRejectedError(400, 'no', ['TX'])],
      ['not signed', new GroupNotSentError(new Error('locked'))],
    ])('is not raised for a group that was %s', async (_name, err) => {
      sendAndConfirm.mockRejectedValueOnce(err)
      await expect(sendGrantCalls(CALLS, args())).rejects.toBe(err)
      expect(floor()).toBe(0n)
    })
  })
})
