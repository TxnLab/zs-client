// @vitest-environment node
// Most of revoke-deps.ts is pinned in revoke-chain.test.ts, not here:
// revokeChainDeps is this core with the app's wiring, and the read rules
// (the account checks around the keys, the card that must match them, which
// address each read takes, the floor each read is held to, the card's class),
// the fee, the signers, the one algod a send goes through and the read
// timeout are tested there together with that wiring. Run alone, this file
// covers little of the module; run both before calling a change here safe.
//
// This file holds what the dev script leans on beyond that: the inspection
// before signing, the confirmed ids, and a floor kept without localStorage.
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CardSnapshot } from './chain'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD_KEY = new Uint8Array(32).fill(2)
const CARD = algosdk.encodeAddress(CARD_KEY)
const TOMBSTONE_KEY = new Uint8Array(32).fill(102)
const PARAMS = {
  fee: 0,
  flatFee: false,
  firstValid: 500n,
  lastValid: 1_500n,
  genesisID: 'mainnet-v1.0',
  genesisHash: new Uint8Array(32).fill(3),
  minFee: 1_000,
}

const sendAndConfirm = vi.fn(async (group: algosdk.AtomicTransactionComposer) => {
  await group.gatherSignatures()
  return { confirmedRound: 42n, txIds: group.buildGroup().map((t) => t.txn.txID()) }
})
vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: async () => PARAMS,
  readAccount: async (address: string): Promise<CardSnapshot> => ({
    address,
    balance: 1_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: 1n,
    escrowOptedIn: true,
    round: 9n,
    escrowLocal: { algoBalance: 0n, openTickets: 0n },
  }),
  readTombstones: async (addresses: string[]) => ({
    revoked: addresses.map(() => false),
    mbr: 15_700n,
    round: 9n,
  }),
}))
vi.mock('./send-group', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./send-group')>()),
  sendAndConfirm: (group: algosdk.AtomicTransactionComposer) => sendAndConfirm(group),
}))

import { revokeDeps, type RevokeCore } from './revoke-deps'
import { resetRevokeFloorForTests } from './revoke-floor'
import { planKill } from './revoke-plan'
import { GroupNotSentError } from './send-group'

const signer = () => ({ sign: vi.fn(async () => new Uint8Array(64)) })

function core(over: Partial<RevokeCore> = {}): RevokeCore {
  return {
    network: 'mainnet',
    mainAddress: MAIN,
    cardAddress: CARD,
    algod: () => ({}) as algosdk.Algodv2,
    sendAlgod: () => ({}) as algosdk.Algodv2,
    ids: async () => ({ usdcAssetId: 31566704n, escrowAppId: 3628061142n }),
    checkAccount: async () => {},
    keys: async () => ({ card: CARD_KEY, tombstone: TOMBSTONE_KEY }),
    signers: { main: signer(), card: signer(), tombstone: signer() },
    storage: null,
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetRevokeFloorForTests()
})

describe('revokeDeps', () => {
  it('shows each group to the inspector before anything signs it, and stops on its throw', async () => {
    const c = core({
      inspect: () => {
        throw new Error('a receiver this phrase did not derive')
      },
    })
    const d = revokeDeps(c)
    const s = await d.readSnapshot(0n)
    const err = await d.sendKill(planKill(s, { cardLeg: true }), s).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(GroupNotSentError)
    expect(sendAndConfirm).not.toHaveBeenCalled()
    for (const k of ['main', 'card', 'tombstone'] as const) {
      expect(c.signers[k].sign).not.toHaveBeenCalled()
    }
  })

  it('hands the inspector the group as built, and reports its ids once confirmed', async () => {
    const seen: string[][] = []
    const confirmed: unknown[] = []
    const d = revokeDeps(
      core({
        inspect: (kind, txns) => seen.push([kind, ...txns.map((t) => t.sender.toString())]),
        onConfirmed: (kind, result) => confirmed.push([kind, result]),
      }),
    )
    const s = await d.readSnapshot(0n)
    await d.sendKill(planKill(s, { cardLeg: true }), s)
    expect(seen).toEqual([['kill', MAIN, s.tombstone.address, CARD]])
    expect(confirmed).toEqual([['kill', { confirmedRound: 42n, txIds: expect.any(Array) }]])
    expect((confirmed[0] as [string, { txIds: string[] }])[1].txIds).toHaveLength(3)
  })

  // The dev script runs where there is no localStorage.
  it('keeps the floor without storage', () => {
    const d = revokeDeps(core())
    d.raiseFloor(99n)
    expect(d.floor()).toBe(99n)
  })
})
