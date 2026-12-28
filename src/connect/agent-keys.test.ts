import { ed25519 } from '@noble/curves/ed25519.js'
import { parseGrantToken } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { grantKey, ownedGrant, testAddress } from '../test/grants'

vi.mock('../algorand/algod', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../algorand/algod')>()),
  resolveAlgodConfig: () => ({ network: 'testnet', endpoint: '', token: '' }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 1001n }))

import {
  agentAddresses,
  agentKeyNumbers,
  agentToken,
  nextKeyNumber,
  resetAgentAddressesForTests,
} from './agent-keys'
import { AccountChangedError } from './fund'

const MAIN_KEY = new Uint8Array(32).fill(1)
const MAIN = algosdk.encodeAddress(MAIN_KEY)

// Key i of grant g, as the worker would derive it.
const keyOf = (grantId: string, i: number) => {
  const key = new Uint8Array(32).fill(7)
  key[0] = Number(grantId)
  key[1] = i
  return key
}
const addressOf = (grantId: string, i: number) => algosdk.encodeAddress(keyOf(grantId, i))
const client = {
  status: vi.fn(async (): Promise<{ publicKey: Uint8Array | null }> => ({ publicKey: MAIN_KEY })),
  connectAgentKeys: vi.fn(async (grantId: string, from: number, count: number) =>
    Array.from({ length: count }, (_, i) => keyOf(grantId, from + i)),
  ),
}
const grantWith = (...agents: string[]) => ownedGrant({ keys: agents.map((a) => grantKey(a)) })

beforeEach(() => {
  resetAgentAddressesForTests()
  vi.clearAllMocks()
  client.status.mockReset().mockResolvedValue({ publicKey: MAIN_KEY })
})

describe('agentKeyNumbers', () => {
  it('finds the user’s own keys, and leaves the others out', async () => {
    const grant = grantWith(addressOf('7', 2), testAddress(99), addressOf('7', 0))
    expect(await agentKeyNumbers(client, MAIN, grant)).toEqual(
      new Map([
        [addressOf('7', 0), 0],
        [addressOf('7', 2), 2],
      ]),
    )
  })

  it('asks for a few keys when they answer for all of them', async () => {
    await agentKeyNumbers(client, MAIN, grantWith(addressOf('7', 7)))
    expect(client.connectAgentKeys.mock.calls).toEqual([['7', 0, 8]])
  })

  // A key whose number was missed would be shown as another tool's, and its
  // number given out again.
  it('looks as far as the last number there is', async () => {
    const grant = grantWith(addressOf('7', 0), addressOf('7', 255))
    expect((await agentKeyNumbers(client, MAIN, grant)).get(addressOf('7', 255))).toBe(255)
  })

  it('asks the worker once for a grant that is no agent’s', async () => {
    const grant = grantWith(testAddress(99))
    expect((await agentKeyNumbers(client, MAIN, grant)).size).toBe(0)
    expect((await agentKeyNumbers(client, MAIN, grant)).size).toBe(0)
    expect(client.connectAgentKeys.mock.calls).toEqual([
      ['7', 0, 8],
      ['7', 8, 248],
    ])
  })

  it('derives nothing for a grant with no key', async () => {
    expect((await agentKeyNumbers(client, MAIN, grantWith())).size).toBe(0)
    expect(client.connectAgentKeys).not.toHaveBeenCalled()
  })

  it.each([
    ['another account’s', new Uint8Array(32).fill(2)],
    ['cleared', null],
  ])('throws, and keeps nothing, when the session is %s', async (_name, publicKey) => {
    const grant = grantWith(addressOf('7', 0))
    client.status.mockResolvedValueOnce({ publicKey })
    await expect(agentKeyNumbers(client, MAIN, grant)).rejects.toBeInstanceOf(AccountChangedError)
    expect((await agentKeyNumbers(client, MAIN, grant)).size).toBe(1)
    expect(client.connectAgentKeys).toHaveBeenCalledTimes(2)
  })

  it('keeps each grant’s addresses apart', async () => {
    expect(await agentAddresses(client, MAIN, '7', 1)).toEqual([addressOf('7', 0)])
    expect(await agentAddresses(client, MAIN, '8', 1)).toEqual([addressOf('8', 0)])
    expect(await agentAddresses(client, MAIN, '7', 3)).toEqual(
      [0, 1, 2].map((i) => addressOf('7', i)),
    )
  })

  // The next grant's number is asked for before the grant is there, so two
  // accounts used in one tab can ask for the same one.
  it('keeps each account’s apart', async () => {
    await agentAddresses(client, MAIN, '7', 1)
    const other = new Uint8Array(32).fill(2)
    client.status.mockResolvedValue({ publicKey: other })
    client.connectAgentKeys.mockResolvedValueOnce([keyOf('9', 0)])
    expect(await agentAddresses(client, algosdk.encodeAddress(other), '7', 1)).toEqual([
      addressOf('9', 0),
    ])
  })

  it('throws when the worker answers for another number of keys', async () => {
    client.connectAgentKeys.mockResolvedValueOnce([keyOf('7', 0)])
    await expect(agentAddresses(client, MAIN, '7', 2)).rejects.toThrow('1 agent keys, not 2')
  })
})

describe('nextKeyNumber', () => {
  const on = (...numbers: number[]) => new Map(numbers.map((n) => [`key ${n}`, n]))
  it.each([
    ['none', on(), 0, 0],
    ['one', on(0), 0, 1],
    // 1 was deleted: it is not free again.
    ['a gap', on(0, 2), 0, 3],
    ['fewer than this device knows of', on(0), 5, 5],
    ['more than this device knows of', on(0, 6), 2, 7],
    ['the last but one', on(254), 0, 255],
  ])('with %s on the grant', (_what, numbers, known, next) => {
    expect(nextKeyNumber(numbers, known)).toBe(next)
  })

  it('is null once every number has been used', () => {
    expect(nextKeyNumber(on(255), 0)).toBeNull()
    expect(nextKeyNumber(on(0), 256)).toBeNull()
  })
})

describe('agentToken', () => {
  const seed = () => new Uint8Array(32).fill(9)
  const publicKey = ed25519.getPublicKey(seed())
  const agent = algosdk.encodeAddress(publicKey)
  const seeds = (given: Uint8Array) => ({
    connectAgentSeed: vi.fn(async () => ({ seed: given, publicKey })),
  })

  it('is the token of that key on that grant, and wipes the seed', async () => {
    const given = seed()
    const worker = seeds(given)
    const token = await agentToken(worker, '7', 3, agent)
    expect(worker.connectAgentSeed).toHaveBeenCalledExactlyOnceWith('7', 3)
    expect(token).toMatch(/^zsg1:testnet:1001:7:/)
    const read = parseGrantToken(token)
    expect(read.address).toBe(agent)
    expect(read.seed).toEqual(seed())
    expect(given.every((b) => b === 0)).toBe(true)
  })

  // Another account loaded in another tab: its key is on no grant of this one.
  it('hands out nothing for a key that isn’t the one on the grant', async () => {
    const given = seed()
    await expect(agentToken(seeds(given), '7', 3, testAddress(4))).rejects.toBeInstanceOf(
      AccountChangedError,
    )
    expect(given.every((b) => b === 0)).toBe(true)
  })
})
