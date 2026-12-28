import 'fake-indexeddb/auto'
import { GRANT_KEY_MBR, GRANT_MBR, grantCalls, grantCallsFee } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { NO_LIMIT, grantKey, ownedGrant } from '../test/grants'
import type { AccountSnapshot } from './chain'
import type { GrantsRead } from './grant-read'

const MAIN_KEY = new Uint8Array(32).fill(200)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const MBR = 115_300n
const account: AccountSnapshot = {
  address: MAIN,
  balance: 9_000_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 50_000_000n,
  escrowOptedIn: true,
  round: 9n,
}
const readAccount = vi.fn(async (_address: string) => account)
const readOwnedGrantsAtFloor = vi.fn(async (_args: unknown): Promise<GrantsRead> => ({
  grants: [],
  round: 9n,
}))
const nextGrantId = vi.fn(async (_o: unknown) => '12')
const sendGrantCalls = vi.fn(async (_calls: unknown, _args: Record<string, unknown>) => ({
  confirmedRound: 12n,
}))
const convertUsdcToAlgo = vi.fn(async (_options: unknown): Promise<never> => {
  throw new Error('no swap in these tests')
})

vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  AlgodEscrowChain: class {
    config = async () => ({ hasGrants: true })
  },
  nextGrantId: (o: unknown) => nextGrantId(o),
}))
vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: async () => ({ minFee: 1_000 }),
  readAccount: (address: string) => readAccount(address),
}))
vi.mock('./grant-read', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./grant-read')>()),
  readOwnedGrantsAtFloor: (args: unknown) => readOwnedGrantsAtFloor(args),
}))
vi.mock('./grant-send', () => ({
  sendGrantCalls: (calls: unknown, args: Record<string, unknown>) => sendGrantCalls(calls, args),
}))
vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => ({}),
  resolveAlgodConfig: () => ({ network: 'mainnet', endpoint: '', token: '' }),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 1001n }))
vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: async () => 31566704n,
  resolveTicketMbr: async () => 115_300n,
}))
vi.mock('../funding/algo-price', () => ({ getLastSeenAlgoUSDPrice: () => 0.2 }))
vi.mock('../funding/convert', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../funding/convert')>()),
  quoteUsdcForAlgoTarget: async () => 152_255n,
  convertUsdcToAlgo: (options: unknown) => convertUsdcToAlgo(options),
}))

import { agentCreateDeps, agentTopUpDeps, runAgentCreate } from './agent-fund'
import { resetAgentAddressesForTests } from './agent-keys'
import { listGrantNames, saveGrantName } from './agent-names'
import { ConnectStoreError } from './app-store'
import { connectCodecs } from './connect-codecs'
import { AccountChangedError, PinnedGrantError, runFundingAdding } from './fund'
import { resetRevokeFloorForTests } from './revoke-floor'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

const ROOT = new Uint8Array(32).map((_, i) => (i * 13 + 5) & 0xff)
const keyOf = (grantId: string, i: number) => {
  const key = new Uint8Array(32).fill(90)
  key[0] = Number(grantId)
  key[1] = i
  return key
}
const agentOf = (grantId: string, i = 0) => algosdk.encodeAddress(keyOf(grantId, i))
const client = {
  status: vi.fn(async () => ({ publicKey: MAIN_KEY })),
  derive: async (info: string) => deriveAgeIdentityFromRootKey(ROOT, info),
  connectAgentKeys: vi.fn(async (grantId: string, from: number, count: number) =>
    Array.from({ length: count }, (_, i) => keyOf(grantId, from + i)),
  ),
}
let credSeq = 0
let cred = ''
const sign = vi.fn(async () => new Uint8Array(64))
const base = () => ({ mainAddress: MAIN, credentialId: cred, client, sign })
const SETUP = { expiresAt: 2_000_000_000n, dailyLimit: 1_000_000n, slots: 6n }
const createDeps = (over = {}) => {
  const deps = agentCreateDeps({ ...base(), name: 'Nightly CI', setup: SETUP, ...over })
  return { ...deps, pause: async () => {} }
}
const names = async () =>
  (await listGrantNames(cred, (await connectCodecs(client, MAIN)).store)).map((n) => [
    n.grantId,
    n.name,
    n.nextKey,
  ])
const pending = async () =>
  (await listGrantNames(cred, (await connectCodecs(client, MAIN)).store)).map((n) => n.pending)
const ANY = { algoFromMain: 10n ** 9n, usdcToGrant: 10n ** 9n, swapUsdc: 0n }
const create = (deps = createDeps()) => runAgentCreate(5_000_000n, [9n, 3n], ANY, deps, () => {})
const refused = () => new GroupRejectedError(400, 'x', ['T'])

beforeEach(() => {
  cred = `cred-agent-fund-${++credSeq}`
  localStorage.clear()
  resetRevokeFloorForTests()
  resetAgentAddressesForTests()
  vi.clearAllMocks()
  nextGrantId.mockReset().mockResolvedValue('12')
  sendGrantCalls.mockReset().mockResolvedValue({ confirmedRound: 12n })
  readAccount.mockReset().mockResolvedValue(account)
  readOwnedGrantsAtFloor.mockReset().mockResolvedValue({ grants: [], round: 9n })
})

describe('making a grant', () => {
  it('is one group: the grant with its limits and money, and its first key', async () => {
    const outcome = await create()
    const calls = [
      grantCalls.create(
        '12',
        { expiresAt: 2_000_000_000n, dailyLimit: 1_000_000n, operators: [3n, 9n] },
        { usdc: 5_000_000n, deposit: 6n * MBR },
      ),
      grantCalls.addKey('12', agentOf('12'), {
        expiresAt: NO_LIMIT,
        maxPerTicket: NO_LIMIT,
        dailyLimit: NO_LIMIT,
        totalLimit: NO_LIMIT,
        maxOpenTickets: 6n,
      }),
    ]
    expect(sendGrantCalls).toHaveBeenCalledTimes(1)
    expect(sendGrantCalls.mock.calls[0][0]).toEqual(calls)
    expect(outcome).toMatchObject({
      kind: 'funded',
      snapshot: { grant: { id: '12', agent: agentOf('12') } },
      plan: {
        usdcFromMain: 5_000_000n,
        algoFromMain: GRANT_MBR + GRANT_KEY_MBR + 6n * MBR + grantCallsFee(calls, 1_000n),
      },
    })
  })

  // A name is the user's alone, and a site's note would say whose grant it is.
  it('puts no note on chain', async () => {
    await create()
    const args = sendGrantCalls.mock.calls[0][1]
    expect(args).not.toHaveProperty('note')
    expect(args.lease).toHaveLength(32)
  })

  it('writes its name down before it is sent, and the number its key used', async () => {
    let atSend: unknown
    sendGrantCalls.mockImplementationOnce(async () => {
      atSend = [await names(), await pending()]
      return { confirmedRound: 12n }
    })
    await create()
    // Pending until it is made: until then no other device may have it.
    expect(atSend).toEqual([[['12', 'Nightly CI', 1]], [true]])
    expect(await names()).toEqual([['12', 'Nightly CI', 1]])
    expect(await pending()).toEqual([undefined])
  })

  it('sends nothing when the name can’t be kept', async () => {
    await expect(create(createDeps({ credentialId: null }))).rejects.toBeInstanceOf(
      ConnectStoreError,
    )
    expect(sendGrantCalls).not.toHaveBeenCalled()
  })

  it('refuses to be made for more than was shown, and keeps no name for it', async () => {
    const shown = { ...ANY, algoFromMain: 1n }
    const outcome = await runAgentCreate(5_000_000n, [3n], shown, createDeps(), () => {})
    expect(outcome).toEqual({ kind: 'refused', reason: 'costs-more' })
    expect(await names()).toEqual([])
  })

  // Another owner took the number between the read and the send.
  it('moves its name to the next number when it lost the first', async () => {
    sendGrantCalls.mockRejectedValueOnce(refused())
    nextGrantId.mockResolvedValueOnce('12').mockResolvedValue('13')
    const outcome = await create()
    expect(outcome).toMatchObject({ kind: 'funded', snapshot: { grant: { id: '13' } } })
    expect(sendGrantCalls.mock.calls[1][0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ method: 'addGrantKey' })]),
    )
    expect(await names()).toEqual([['13', 'Nightly CI', 1]])
  })

  // The account can change between the number it lost and the next one's checks.
  it('keeps no name for one refused after it was written down', async () => {
    sendGrantCalls.mockRejectedValueOnce(refused())
    nextGrantId.mockResolvedValueOnce('12').mockResolvedValue('13')
    readAccount.mockResolvedValueOnce(account).mockResolvedValue({ ...account, balance: 600_000n })
    expect(await create()).toEqual({ kind: 'refused', reason: 'needs-algo' })
    expect(await names()).toEqual([])
  })

  it.each([
    ['refused', refused()],
    ['never signed', new GroupNotSentError(new Error('x'))],
    ['expired', new GroupExpiredError(['T'], 9n)],
  ])('keeps no name for a group that was %s', async (_what, err) => {
    sendGrantCalls.mockRejectedValue(err)
    await expect(create()).rejects.toBe(err)
    expect(await names()).toEqual([])
  })

  it('keeps no name when its conversion fails', async () => {
    readAccount.mockResolvedValue({ ...account, balance: 600_000n })
    const shown = { ...ANY, swapUsdc: 10n ** 9n }
    await expect(runAgentCreate(5_000_000n, [3n], shown, createDeps(), () => {})).rejects.toThrow(
      'the swap did not land',
    )
    expect(convertUsdcToAlgo).toHaveBeenCalledTimes(1)
    expect(await names()).toEqual([])
  })

  // It may be there: without its name the user would find a grant they can't place.
  it.each([
    ['undecided', new GroupUndecidedError(['T'], 9n)],
    ['cut off', new Error('timed out')],
  ])('keeps the name of a group whose fate is %s, as pending', async (_what, err) => {
    sendGrantCalls.mockRejectedValue(err)
    await expect(create()).rejects.toBe(err)
    expect(await names()).toEqual([['12', 'Nightly CI', 1]])
    expect(await pending()).toEqual([true])
  })

  // What became of the money is what the user has to hear.
  it('says what happened to the grant when its name can’t be kept or forgotten', async () => {
    const broken = () => Promise.reject(new Error('blocked'))
    const stuck = () => ({ ...createDeps(), keep: broken, forget: broken })
    expect(await create(stuck())).toMatchObject({ kind: 'funded' })
    const shown = { ...ANY, algoFromMain: 1n }
    expect(await runAgentCreate(5_000_000n, [3n], shown, stuck(), () => {})).toEqual({
      kind: 'refused',
      reason: 'costs-more',
    })
    const err = refused()
    sendGrantCalls.mockRejectedValue(err)
    await expect(create(stuck())).rejects.toBe(err)
  })

  it('leaves the names of other grants alone', async () => {
    const { store } = await connectCodecs(client, MAIN)
    const other = { network: 'mainnet', escrowAppId: '1001', grantId: '11' } as const
    await saveGrantName(cred, other, { name: 'Other', nextKey: 2 }, store)
    sendGrantCalls.mockRejectedValue(refused())
    await expect(create()).rejects.toThrow()
    expect(await names()).toEqual([['11', 'Other', 2]])
  })

  // The number is read without a round. From a node that is behind it can be
  // that of the grant made a moment ago, whose name this one's would replace.
  it('waits for a number past every grant the account has', async () => {
    const { store } = await connectCodecs(client, MAIN)
    const first = { network: 'mainnet', escrowAppId: '1001', grantId: '12' } as const
    await saveGrantName(cred, first, { name: 'First', nextKey: 2 }, store)
    readOwnedGrantsAtFloor.mockResolvedValue({ grants: [ownedGrant({ id: 12n })], round: 9n })
    nextGrantId.mockResolvedValueOnce('12').mockResolvedValue('13')
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const making = create()
      await vi.waitFor(() => expect(nextGrantId).toHaveBeenCalledTimes(1))
      await vi.advanceTimersByTimeAsync(3_000)
      expect(await making).toMatchObject({ snapshot: { grant: { id: '13' } } })
    } finally {
      vi.useRealTimers()
    }
    expect((await names()).sort()).toEqual([
      ['12', 'First', 2],
      ['13', 'Nightly CI', 1],
    ])
  })
})

describe('adding to a grant', () => {
  const held = (over = {}) =>
    ownedGrant({
      id: 7n,
      ownerAddr: MAIN,
      keys: [grantKey(agentOf('7'))],
      algoBalance: 6n * MBR,
      ...over,
    })
  const pin = { network: 'mainnet', grantId: '7' } as const
  const topUp = () => runFundingAdding(1_000_000n, ANY, agentTopUpDeps({ ...base(), ...pin }))
  const holds = (...grants: ReturnType<typeof held>[]) =>
    readOwnedGrantsAtFloor.mockResolvedValue({ grants, round: 9n })

  it('sends the USDC and nothing else, whatever its deposit has room for', async () => {
    for (const algoBalance of [2n * MBR, 6n * MBR]) {
      sendGrantCalls.mockClear()
      holds(held({ algoBalance }))
      expect(await topUp()).toMatchObject({ kind: 'funded' })
      expect(sendGrantCalls.mock.calls[0][0]).toEqual([
        grantCalls.fund('7', { usdc: 1_000_000n, deposit: 0n }),
      ])
    }
    expect(readOwnedGrantsAtFloor).toHaveBeenCalledWith({
      owner: MAIN,
      network: 'mainnet',
      grantId: '7',
    })
    expect(sendGrantCalls.mock.calls[0][1]).not.toHaveProperty('note')
  })

  // Its keys may all be stopped while a new one is on its way.
  it('takes one with no key that works', async () => {
    holds(held({ keys: [] }))
    expect(await topUp()).toMatchObject({ kind: 'funded' })
  })

  it('never makes one, or pays into another', async () => {
    for (const grants of [[], [held({ status: 2 })], [held({ id: 8n })]]) {
      holds(...grants)
      await expect(topUp()).rejects.toEqual(new PinnedGrantError('switched-off'))
    }
    expect(sendGrantCalls).not.toHaveBeenCalled()
  })

  it('says so when another account has been loaded meanwhile', async () => {
    holds(held())
    const other = { ...client, status: async () => ({ publicKey: new Uint8Array(32).fill(9) }) }
    const deps = agentTopUpDeps({ ...base(), ...pin, client: other })
    await expect(deps.readSnapshot()).rejects.toBeInstanceOf(AccountChangedError)
  })

  it('refuses the row of another network', async () => {
    holds(held())
    const deps = agentTopUpDeps({ ...base(), network: 'testnet', grantId: '7' })
    await expect(deps.readSnapshot()).rejects.toEqual(new PinnedGrantError('network'))
  })
})
