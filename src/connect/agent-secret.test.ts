import 'fake-indexeddb/auto'
import { grantCalls, type GrantCall } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import {
  NO_LIMIT,
  grantKey,
  ownedGrant,
  testAddress,
  type OwnedGrantOverrides,
} from '../test/grants'
import type { GrantChange } from './agent-plan'
import type { GrantChangeOutcome } from './grant-owner'
import type { OwnedGrant } from './grant-read'

const MBR = 115_300n
const m = vi.hoisted(() => ({
  grant: null as unknown,
  sent: null as null | readonly unknown[],
  atSend: vi.fn(),
  outcome: { kind: 'changed' } as unknown,
}))
// The read, the checks and the send of a change are ./grant-owner's, and have
// their own tests.
vi.mock('./grant-owner', () => ({
  changeGrant: async (
    _args: unknown,
    plan: (grant: OwnedGrant, mbr: bigint) => Promise<GrantChange>,
  ): Promise<GrantChangeOutcome> => {
    if (m.grant === null) return { kind: 'refused', reason: 'switched-off' }
    m.sent = (await plan(m.grant as OwnedGrant, 115_300n)).calls
    await m.atSend()
    return m.outcome as GrantChangeOutcome
  },
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 1001n }))

import { resetAgentAddressesForTests } from './agent-keys'
import { listGrantNames, saveGrantName } from './agent-names'
import { addAgentKey } from './agent-secret'
import { connectCodecs } from './connect-codecs'

const MAIN_KEY = new Uint8Array(32).fill(1)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const ROOT = new Uint8Array(32).fill(6)
const keyOf = (grantId: string, i: number) => {
  const key = new Uint8Array(32).fill(90)
  key[0] = Number(grantId)
  key[1] = i
  return key
}
const agentOf = (i: number) => algosdk.encodeAddress(keyOf('7', i))
const client = {
  status: async () => ({ publicKey: MAIN_KEY }),
  derive: async (info: string) => deriveAgeIdentityFromRootKey(ROOT, info),
  connectAgentKeys: async (grantId: string, from: number, count: number) =>
    Array.from({ length: count }, (_, i) => keyOf(grantId, from + i)),
}
const REF = { network: 'mainnet', escrowAppId: '1001', grantId: '7' } as const
const LIMITS = { expiresAt: 5n, dailyLimit: 6n, totalLimit: 8n }

let credSeq = 0
let cred = ''
const store = async () => (await connectCodecs(client, MAIN)).store
const names = async () => listGrantNames(cred, await store())
const add = (limits = LIMITS) =>
  addAgentKey(
    {
      network: 'mainnet',
      mainAddress: MAIN,
      grantId: '7',
      credentialId: cred,
      client,
      sign: async () => new Uint8Array(64),
    },
    limits,
    () => {},
  )
const holds = (over: OwnedGrantOverrides) => {
  m.grant = ownedGrant(over)
}

beforeEach(() => {
  cred = `cred-agent-secret-${++credSeq}`
  resetAgentAddressesForTests()
  m.sent = null
  m.outcome = { kind: 'changed' }
  m.atSend.mockReset()
  holds({ keys: [grantKey(agentOf(0))] })
})

describe('addAgentKey', () => {
  it('adds the next key within its limits, for as many requests as the grant', async () => {
    holds({ keys: [grantKey(agentOf(0), { maxOpenTickets: 6n })], algoBalance: 6n * MBR })
    const { made } = await add()
    expect(m.sent).toEqual([
      grantCalls.addKey('7', agentOf(1), { ...LIMITS, maxPerTicket: NO_LIMIT, maxOpenTickets: 6n }),
    ])
    expect(made).toEqual({ grantId: '7', index: 1, agent: agentOf(1) })
  })

  // The contract lets a deleted key be added again, and its secret would work.
  it('never uses a number twice, though only this device remembers it', async () => {
    await saveGrantName(cred, REF, { name: 'CI', nextKey: 3 }, await store())
    const { made } = await add()
    expect(made?.index).toBe(3)
    expect(await names()).toMatchObject([{ name: 'CI', nextKey: 4 }])
  })

  it('goes past a revoked key, and deletes it', async () => {
    holds({ keys: [grantKey(agentOf(0)), grantKey(agentOf(4), { status: 2 })] })
    expect((await add()).made?.index).toBe(5)
    expect((m.sent as GrantCall[]).map((c) => c.method)).toEqual(['deleteGrantKey', 'addGrantKey'])
  })

  it('writes the number down as used before it is sent, whatever comes of it', async () => {
    let atSend: unknown
    m.atSend.mockImplementation(async () => {
      atSend = (await names())[0]?.nextKey
      throw new Error('timed out')
    })
    await expect(add()).rejects.toThrow('timed out')
    expect(atSend).toBe(2)
    m.atSend.mockReset()
    expect((await add()).made?.index).toBe(2)
  })

  it('takes no number from another grant’s, app’s or network’s name', async () => {
    const codec = await store()
    await saveGrantName(cred, { ...REF, grantId: '8' }, { nextKey: 9 }, codec)
    await saveGrantName(cred, { ...REF, escrowAppId: '1002' }, { nextKey: 9 }, codec)
    await saveGrantName(cred, { ...REF, network: 'testnet' }, { nextKey: 9 }, codec)
    expect((await add()).made?.index).toBe(1)
  })

  it('asks for one request at once where the deposit has been taken out', async () => {
    holds({ keys: [grantKey(agentOf(0))], algoBalance: 0n })
    await add()
    expect((m.sent as GrantCall[])[0].args.at(-1)).toBe(1n)
  })

  // Its deposit still says four: open requests held it when the user lowered it.
  it('gives a new key no more requests at once than the user left the others', async () => {
    holds({ keys: [grantKey(agentOf(0), { maxOpenTickets: 1n })] })
    await add()
    expect((m.sent as GrantCall[])[0].args.at(-1)).toBe(1n)
  })

  // The name on another device may be newer than this one's, or all there is.
  it('leaves the date of the grant’s name alone', async () => {
    await add()
    expect(await names()).toMatchObject([{ name: '', nextKey: 2, updatedAt: 0 }])
    await saveGrantName(cred, REF, { name: 'CI' }, await store(), 50)
    await add()
    expect(await names()).toMatchObject([{ name: 'CI', nextKey: 3, updatedAt: 50 }])
  })

  it('has nothing to hand out when nothing was added', async () => {
    m.outcome = { kind: 'refused', reason: 'needs-algo', shortfall: 1n }
    expect(await add()).toEqual({ outcome: m.outcome, made: null })
    m.grant = null
    expect(await add()).toEqual({
      outcome: { kind: 'refused', reason: 'switched-off' },
      made: null,
    })
  })

  it('stops at the last number, and on a grant with all its keys', async () => {
    holds({ keys: [grantKey(agentOf(255))] })
    await expect(add()).rejects.toThrow('every key number')
    holds({ keys: Array.from({ length: 12 }, (_, i) => grantKey(testAddress(100 + i))) })
    await expect(add()).rejects.toThrow('at most 12 keys')
    expect(await names()).toEqual([])
  })
})
