import { bytesToHex } from '@noble/hashes/utils.js'
import { grantBoxKey } from '@txnlab/zs-proto/escrow'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { grantBoxes, grantKey, NO_LIMIT, ownedGrant, testAddress } from '../test/grants'

type Box = { name: Uint8Array; value?: Uint8Array }
interface Page {
  round?: number
  boxes: Box[]
  nextToken?: string
}

// The escrow's boxes, and what algod says of them.
let boxes: Box[] = []
let answer: (query: Query) => Page
interface Query {
  appId: bigint
  prefix: string
  include: string
  limit: number
  next: string | undefined
}
const queries: Query[] = []

function boxRequest(appId: bigint) {
  const q: Query = { appId, prefix: '', include: '', limit: 0, next: undefined }
  const request = {
    prefix: (p: Uint8Array) => ((q.prefix = bytesToHex(p)), request),
    include: (what: string) => ((q.include = what), request),
    limit: (n: number) => ((q.limit = n), request),
    next: (token: string) => ((q.next = token), request),
    do: async () => {
      queries.push({ ...q })
      return answer(q)
    },
  }
  return request
}

vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => ({ getApplicationBoxes: (appId: bigint) => boxRequest(appId) }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))

import { ConnectChainReadError } from './chain'
import {
  approvedOperators,
  freeDeposit,
  grantServes,
  readOwnedGrants,
  readOwnedGrantsAtFloor,
} from './grant-read'
import {
  READ_AT_OR_AFTER_RETRIES,
  ReadBehindError,
  raiseRevokeFloor,
  resetRevokeFloorForTests,
} from './revoke-floor'

const OWNER = testAddress(1)
const AGENT = testAddress(55)
const matching = (q: Query) => boxes.filter((b) => bytesToHex(b.name).startsWith(q.prefix))

beforeEach(() => {
  boxes = []
  queries.length = 0
  answer = (q) => ({ round: 900, boxes: matching(q) })
  localStorage.clear()
  resetRevokeFloorForTests()
})

describe('readOwnedGrants', () => {
  it('reads the owner’s grants with their keys, lowest id first', async () => {
    const twelve = ownedGrant({ id: 12n, keys: [] })
    const seven = ownedGrant({
      keys: [grantKey(AGENT), grantKey(testAddress(56), { status: 2, openTickets: 1n })],
    })
    boxes = [...grantBoxes(twelve), ...grantBoxes(seven)]
    expect(await readOwnedGrants({ owner: OWNER })).toEqual({
      grants: [seven, twelve],
      round: 900n,
    })
    expect(queries.every((q) => q.appId === 3628061142n && q.include === 'values')).toBe(true)
  })

  it('passes over another owner’s grants, one it cannot parse included', async () => {
    const theirs = ownedGrant({ id: 3n, ownerAddr: testAddress(9) })
    const [box] = grantBoxes(theirs)
    boxes = [{ name: box.name, value: box.value.slice(0, 40) }, ...grantBoxes(ownedGrant())]
    expect((await readOwnedGrants({ owner: OWNER })).grants.map((g) => g.grantId)).toEqual(['7'])
  })

  // Left out, it would read as a site with no grant, and a second be made.
  it('throws for one of the owner’s own it cannot parse', async () => {
    const [box] = grantBoxes(ownedGrant())
    boxes = [{ name: box.name, value: box.value.slice(0, 40) }]
    await expect(readOwnedGrants({ owner: OWNER })).rejects.toThrow('too short')
  })

  it('reads one grant by its own box name', async () => {
    boxes = [...grantBoxes(ownedGrant()), ...grantBoxes(ownedGrant({ id: 8n }))]
    const read = await readOwnedGrants({ owner: OWNER, grantId: '7' })
    expect(read.grants.map((g) => g.grantId)).toEqual(['7'])
    expect(queries[0].prefix).toBe(bytesToHex(grantBoxKey(7n)))
  })

  it('follows every page, and reports the earliest round any was read at', async () => {
    const all = [ownedGrant({ keys: [] }), ownedGrant({ id: 8n, keys: [] })]
    answer = (q) => {
      if (q.prefix !== bytesToHex(new TextEncoder().encode('g:'))) return { round: 905, boxes: [] }
      return q.next === undefined
        ? { round: 904, boxes: grantBoxes(all[0]), nextToken: 'more' }
        : { round: 903, boxes: grantBoxes(all[1]) }
    }
    expect(await readOwnedGrants({ owner: OWNER })).toEqual({ grants: all, round: 903n })
    expect(queries.map((q) => q.next).slice(0, 2)).toEqual([undefined, 'more'])
  })

  it('counts the rounds the keys were read at', async () => {
    boxes = grantBoxes(ownedGrant())
    answer = (q) => ({ round: queries.length === 1 ? 900 : 899, boxes: matching(q) })
    expect((await readOwnedGrants({ owner: OWNER })).round).toBe(899n)
  })

  // algosdk reads a gateway's error body served with a 200 as an empty list.
  it.each([
    ['no round', { boxes: [] }],
    ['round 0', { round: 0, boxes: [] }],
  ])('throws for a list with %s, rather than read it as no grants', async (_name, page) => {
    answer = () => page
    await expect(readOwnedGrants({ owner: OWNER })).rejects.toBeInstanceOf(ConnectChainReadError)
  })

  it('throws for a node that lists names without values', async () => {
    answer = () => ({ round: 900, boxes: [{ name: grantBoxKey(7n) }] })
    await expect(readOwnedGrants({ owner: OWNER })).rejects.toThrow('does not list box values')
  })
})

describe('readOwnedGrantsAtFloor', () => {
  const pause = vi.fn(async () => {})
  const read = (minRound?: bigint) =>
    readOwnedGrantsAtFloor({ owner: OWNER, network: 'mainnet', pause, minRound })
  beforeEach(() => pause.mockClear())

  // A grant made a moment ago is not there from a node behind it.
  it('waits for a node at the account’s floor', async () => {
    raiseRevokeFloor('mainnet', OWNER, 901n)
    let round = 900
    answer = () => ({ round: round++, boxes: [] })
    expect((await read()).round).toBe(901n)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('waits for a round the run itself saw, past the floor', async () => {
    raiseRevokeFloor('mainnet', OWNER, 100n)
    await expect(read(901n)).rejects.toBeInstanceOf(ReadBehindError)
    expect(pause).toHaveBeenCalledTimes(READ_AT_OR_AFTER_RETRIES)
    raiseRevokeFloor('mainnet', OWNER, 902n)
    await expect(read(1n)).rejects.toBeInstanceOf(ReadBehindError)
  })

  it('throws a read that fails at once', async () => {
    answer = () => {
      throw new Error('offline')
    }
    await expect(read()).rejects.toThrow('offline')
    expect(pause).not.toHaveBeenCalled()
  })
})

describe('what a grant’s record says', () => {
  const NOW = 1_800_000_000_000
  const serves = (over: Parameters<typeof ownedGrant>[0]) =>
    grantServes(ownedGrant(over), AGENT, NOW)

  it('serves a site whose key and grant both stand, whatever is left on it', () => {
    expect(serves({})).toBe(true)
    expect(serves({ usdcBalance: 0n, algoBalance: 0n })).toBe(true)
  })

  it.each([
    ['a revoked grant', { status: 2 }],
    ['an expired grant', { expiresAt: 1_800_000_000n }],
    ['a revoked key', { keys: [grantKey(AGENT, { status: 2 })] }],
    ['an expired key', { keys: [grantKey(AGENT, { expiresAt: 1_800_000_000n })] }],
    ['another site’s key', { keys: [grantKey(testAddress(56))] }],
    ['no key', { keys: [] }],
  ])('does not serve it from %s', (_name, over) => {
    expect(serves(over)).toBe(false)
  })

  it('counts out of the deposit what open tickets hold, and never goes below none', () => {
    expect(freeDeposit(ownedGrant({ openTickets: 1n }), 115_300n)).toBe(345_900n)
    expect(freeDeposit(ownedGrant({ openTickets: 4n }), 115_300n)).toBe(0n)
    expect(freeDeposit(ownedGrant({ openTickets: 5n }), 115_300n)).toBe(0n)
  })

  it('lists the operators without the empty slots', () => {
    expect(approvedOperators(ownedGrant())).toEqual([3n, 9n])
    expect(approvedOperators(ownedGrant({ operators: [] }))).toEqual([])
    expect(NO_LIMIT).toBe(2n ** 64n - 1n)
  })
})
