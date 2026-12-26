import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { VaultRequestError } from '../auth/session-client'
import { grantKey, ownedGrant, testAddress, type OwnedGrantOverrides } from '../test/grants'
import type { OwnedGrant } from './grant-read'

const MAIN = testAddress(1)
const main = { address: MAIN, balance: 5_000_000n, minBalance: 471_000n, usdc: 1_000_000n }
// The deposit of four tickets, and the grant's and its one key's boxes.
const ALL_ALGO = 461_200n + 83_700n + 61_300n

const m = vi.hoisted(() => ({
  owned: [] as unknown[],
  records: { cards: [] as unknown[], grants: [] as unknown[] },
  readOwner: vi.fn(),
  listConnected: vi.fn(),
  listGrantNames: vi.fn(),
  saveGrantName: vi.fn(),
  grantNamesChanged: vi.fn(),
  readOverdueTickets: vi.fn(),
}))
vi.mock('./agent-names', () => ({
  listGrantNames: (cred: string, codec: unknown) => m.listGrantNames(cred, codec),
  saveGrantName: (...args: unknown[]) => m.saveGrantName(...args),
  grantNamesChanged: () => m.grantNamesChanged(),
}))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 1001n }))
vi.mock('./grant-owner', () => ({ readOwner: (args: unknown) => m.readOwner(args) }))
vi.mock('./app-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./app-store')>()),
  listConnected: (cred: string, codec: unknown) => m.listConnected(cred, codec),
}))
vi.mock('./connect-codecs', () => ({ connectCodecs: async () => ({ store: 'STORE' }) }))
vi.mock('./grant-tickets', () => ({
  readOverdueTickets: (args: unknown) => m.readOverdueTickets(args),
}))

import { resetAgentAddressesForTests } from './agent-keys'
import { MAX_GRANT_KEYS } from './agent-plan'
import { ConnectStoreError } from './app-store'
import { AccountChangedError } from './fund'
import { grantServes } from './grant-read'
import { agentGrantOf, grantRowOf, loadGrantRows } from './grant-rows'

const rowOf = (over: OwnedGrantOverrides = {}, account = {}, overdue?: OwnedGrantTicket[]) =>
  grantRowOf(
    {
      main: { ...main, ...account },
      grant: ownedGrant(over),
      ticketMbr: 115_300n,
      minFee: 1_000n,
    },
    'https://a.example',
    overdue,
  )

describe('grantRowOf', () => {
  it('reads one that works', () => {
    expect(rowOf()).toEqual({
      grantId: '7',
      origin: 'https://a.example',
      state: 'on',
      usdc: 250_000n,
      openTickets: 0n,
      overdue: [],
      operators: [3n, 9n],
      backNow: { usdc: 250_000n, algo: ALL_ALGO },
      backLater: 0n,
      usdcStuck: false,
      shortfall: 0n,
    })
  })

  const expired = grantKey(testAddress(55), { expiresAt: 1n })
  it.each([
    ['its key revoked', { keys: [grantKey(testAddress(55), { status: 2 })] }, 'stopped'],
    ['its key expired', { keys: [expired] }, 'stopped'],
    ['itself expired', { expiresAt: 1n }, 'stopped'],
    ['no key', { keys: [] }, 'stopped'],
    ['one key of two that works', { keys: [expired, grantKey(testAddress(56))] }, 'on'],
    ['itself revoked', { status: 2 }, 'ready'],
    [
      'itself revoked, with only an open request’s deposit left',
      { status: 2, openTickets: 1n, usdcBalance: 0n, algoBalance: 115_300n },
      'waiting',
    ],
  ])('with %s, it is: %s', (_name, over, state) => {
    expect(rowOf(over as OwnedGrantOverrides).state).toBe(state)
  })

  // Expiry is judged at the clock it is given, in seconds.
  it('turns from on to stopped in the second it expires', () => {
    const s = {
      main,
      grant: ownedGrant({ expiresAt: 1_000n }),
      ticketMbr: 115_300n,
      minFee: 1_000n,
    }
    expect(grantRowOf(s, null, [], 999_999).state).toBe('on')
    expect(grantRowOf(s, null, [], 1_001_000).state).toBe('stopped')
  })

  // A run ends the overdue ones first, so only the others hold anything back.
  it.each([
    [1n, 0, 345_900n],
    [2n, 0, 230_600n],
    [2n, 1, 345_900n],
    [1n, 1, ALL_ALGO],
    // The two reads are apart, and the second can show one more.
    [1n, 2, ALL_ALGO],
  ])(
    'with %d open, %d of them overdue: what comes back now, and what waits',
    (open, late, algo) => {
      const overdue = Array.from({ length: late }, () => ({}) as OwnedGrantTicket)
      expect(rowOf({ openTickets: open }, {}, overdue)).toMatchObject({
        openTickets: open,
        overdue,
        backNow: { usdc: 250_000n, algo },
        backLater: ALL_ALGO - algo,
      })
    },
  )

  it('flags USDC the account can’t hold, and never an account without any to come', () => {
    expect(rowOf({}, { usdc: null }).usdcStuck).toBe(true)
    expect(rowOf({ usdcBalance: 0n }, { usdc: null }).usdcStuck).toBe(false)
    expect(rowOf().usdcStuck).toBe(false)
  })

  it('says how much ALGO the switch-off is short of', () => {
    // Four transactions, and the close's payment back.
    const { shortfall } = rowOf({}, { balance: 471_000n })
    expect(shortfall).toBeGreaterThan(0n)
    expect(rowOf({}, { balance: 471_000n + shortfall }).shortfall).toBe(0n)
    expect(rowOf({}, { balance: 471_000n + shortfall - 1n }).shortfall).toBe(1n)
    // With a request open the first group is the revoke alone.
    expect(rowOf({ openTickets: 1n }, { balance: 471_000n }).shortfall).toBe(1_000n)
  })
})

// The site's key on grant n: the fill says which site and which grant.
const siteKey = (site: number, grantId: string) =>
  new Uint8Array(32).fill(site * 20 + Number(grantId))
// The key the user's own agent number i has on grant n.
const agentKeyOf = (grantId: string, i: number) => {
  const key = new Uint8Array(32).fill(90)
  key[0] = Number(grantId)
  key[1] = i
  return key
}
const agentOf = (id: bigint, i: number) => algosdk.encodeAddress(agentKeyOf(id.toString(), i))
const SITES: Record<string, number> = {
  'https://a.example': 1,
  'https://b.example': 2,
  'https://old.example': 3,
}
const client = {
  derive: vi.fn(async () => 'AGE-SECRET-KEY-1'),
  status: vi.fn(async (): Promise<{ publicKey: Uint8Array | null }> => ({
    publicKey: algosdk.decodeAddress(MAIN).publicKey,
  })),
  connectGrantKeys: vi.fn(async (origin: string, ids: string[]) => ({
    keys: ids.map((id) => siteKey(SITES[origin], id)),
    lease: new Uint8Array(32),
  })),
  connectAgentKeys: vi.fn(async (grantId: string, from: number, count: number) =>
    Array.from({ length: count }, (_, i) => agentKeyOf(grantId, from + i)),
  ),
}
const grantOf = (origin: string | null, id: bigint, over: OwnedGrantOverrides = {}): OwnedGrant =>
  ownedGrant({
    id,
    keys: [
      grantKey(
        origin === null
          ? testAddress(250)
          : algosdk.encodeAddress(siteKey(SITES[origin], id.toString())),
      ),
    ],
    ...over,
  })
const record = (origin: string, network = 'mainnet') => ({ origin, network })
const load = () =>
  loadGrantRows({ client, mainAddress: MAIN, credentialId: 'cred', network: 'mainnet' })

describe('loadGrantRows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.owned = []
    m.records = { cards: [], grants: [] }
    m.readOwner.mockReset().mockImplementation(async () => ({
      main,
      grants: m.owned,
      ticketMbr: 115_300n,
      minFee: 1_000n,
    }))
    m.listConnected.mockReset().mockImplementation(async () => m.records)
    m.readOverdueTickets.mockReset().mockResolvedValue([])
    m.listGrantNames.mockReset().mockResolvedValue([])
    m.saveGrantName.mockReset().mockResolvedValue({})
    resetAgentAddressesForTests()
    client.status
      .mockReset()
      .mockResolvedValue({ publicKey: algosdk.decodeAddress(MAIN).publicKey })
  })

  it('reads the device’s list only when the account owns a grant', async () => {
    expect(await load()).toEqual([])
    expect(m.readOwner).toHaveBeenCalledWith({ network: 'mainnet', mainAddress: MAIN })
    expect(m.listConnected).not.toHaveBeenCalled()
    expect(client.connectGrantKeys).not.toHaveBeenCalled()
  })

  // The key says which site, so a grant another device made for a site this
  // one knows is named too, and a record of a site is never taken for its
  // grant's number.
  it('names each grant by the site whose key is on it, the named ones first', async () => {
    m.owned = [
      grantOf(null, 2n),
      grantOf('https://b.example', 5n),
      grantOf(null, 6n),
      grantOf('https://a.example', 8n),
    ]
    m.records.grants = [record('https://b.example'), record('https://a.example')]
    const rows = await load()
    expect(rows.map((r) => [r.grantId, r.origin])).toEqual([
      ['8', 'https://a.example'],
      ['5', 'https://b.example'],
      ['2', null],
      ['6', null],
    ])
    expect(m.listConnected).toHaveBeenCalledWith('cred', 'STORE')
  })

  it('knows a site from an old account’s record, and asks for each site once', async () => {
    m.owned = [grantOf('https://old.example', 5n)]
    m.records = {
      cards: [record('https://old.example'), record('https://old.example')],
      grants: [record('https://old.example')],
    }
    expect((await load())[0].origin).toBe('https://old.example')
    expect(client.connectGrantKeys).toHaveBeenCalledExactlyOnceWith('https://old.example', ['5'])
    m.records.grants = []
    expect((await load())[0].origin).toBe('https://old.example')
  })

  it('lists the ones it can’t name by number, not by spelling', async () => {
    m.owned = [grantOf(null, 10n), grantOf(null, 9n)]
    expect((await load()).map((r) => r.grantId)).toEqual(['9', '10'])
  })

  it('takes no name from another network’s record', async () => {
    m.owned = [grantOf('https://a.example', 5n)]
    m.records.grants = [record('https://a.example', 'testnet')]
    expect((await load())[0].origin).toBeNull()
    expect(client.connectGrantKeys).not.toHaveBeenCalled()
  })

  it('keeps the other names when the worker refuses one site', async () => {
    m.owned = [grantOf('https://a.example', 5n), grantOf('https://b.example', 6n)]
    m.records.grants = [record('https://a.example'), record('https://b.example')]
    client.connectGrantKeys.mockRejectedValueOnce(
      new VaultRequestError('invalid-connect-request', 'this origin may not connect'),
    )
    expect((await load()).map((r) => r.origin)).toEqual(['https://b.example', null])
  })

  // Its grants are on chain. Without a row for one, the user could not switch
  // an app off from a browser whose storage is broken.
  it('lists the grants by number when the device’s list can’t be opened', async () => {
    m.owned = [grantOf('https://a.example', 5n)]
    m.listConnected.mockRejectedValue(new ConnectStoreError('the app list is blocked'))
    expect(await load()).toEqual([
      expect.objectContaining({ grantId: '5', origin: null, recordsUnread: true }),
    ])
    m.listConnected.mockRejectedValue(new Error('boom'))
    await expect(load()).rejects.toThrow('boom')
  })

  // Any other failure says nothing about whose grant it is.
  it('throws when the worker fails', async () => {
    m.owned = [grantOf('https://a.example', 5n)]
    m.records.grants = [record('https://a.example')]
    client.connectGrantKeys.mockRejectedValueOnce(new VaultRequestError('internal', 'boom'))
    await expect(load()).rejects.toThrow('boom')
  })

  it.each([
    ['another account’s', algosdk.decodeAddress(testAddress(2)).publicKey],
    ['cleared', null],
  ])('throws when the session is %s once the keys are read', async (_name, publicKey) => {
    m.owned = [grantOf('https://a.example', 5n)]
    m.records.grants = [record('https://a.example')]
    client.status.mockResolvedValue({ publicKey })
    await expect(load()).rejects.toBeInstanceOf(AccountChangedError)
  })

  it('looks for overdue requests only where one is open, and lists the row without them', async () => {
    m.owned = [
      grantOf('https://a.example', 5n, { openTickets: 1n }),
      grantOf('https://b.example', 6n, { openTickets: 1n }),
      grantOf(null, 7n),
    ]
    m.records.grants = [record('https://a.example'), record('https://b.example')]
    const ticket = { id: 'x' } as OwnedGrantTicket
    m.readOverdueTickets.mockImplementation(async ({ grantId }: { grantId: string }) => {
      if (grantId === '6') throw new Error('offline')
      return [ticket]
    })
    expect((await load()).map((r) => [r.grantId, r.overdue])).toEqual([
      ['5', [ticket]],
      ['6', []],
      ['7', []],
    ])
    expect(m.readOverdueTickets.mock.calls.map(([a]) => a)).toEqual([
      { owner: MAIN, grantId: '5' },
      { owner: MAIN, grantId: '6' },
    ])
  })

  describe('a grant of the user’s own', () => {
    const own = (id: bigint, ...keys: number[]) =>
      ownedGrant({ id, keys: keys.map((i) => grantKey(agentOf(id, i))) })
    const named = (grantId: string, name: string, over = {}) => ({
      network: 'mainnet',
      escrowAppId: '1001',
      grantId,
      name,
      nextKey: 1,
      ...over,
    })
    const agents = async () => (await load()).map((r) => [r.grantId, r.origin, r.agent?.name])

    it('is known by its keys, named by this device, and listed after the sites’', async () => {
      m.owned = [
        own(4n, 0),
        own(5n, 0),
        grantOf(null, 6n),
        own(7n, 0, 1),
        grantOf('https://a.example', 8n),
      ]
      m.records.grants = [record('https://a.example')]
      m.listGrantNames.mockResolvedValue([named('5', 'Nightly CI'), named('7', 'Deploys')])
      expect(await agents()).toEqual([
        ['8', 'https://a.example', undefined],
        ['6', null, undefined],
        ['7', null, 'Deploys'],
        ['5', null, 'Nightly CI'],
        // Made on another device, without sync.
        ['4', null, ''],
      ])
      expect(m.listGrantNames).toHaveBeenCalledWith('cred', 'STORE')
    })

    // The number may have gone to a grant made with another tool since.
    it('is not one for having a name here alone, unless it has no key at all', async () => {
      m.owned = [
        grantOf(null, 6n),
        ownedGrant({ id: 7n, keys: [] }),
        ownedGrant({ id: 8n, keys: [] }),
      ]
      m.listGrantNames.mockResolvedValue([named('6', 'Old'), named('7', 'Mine')])
      expect(await agents()).toEqual([
        ['6', null, undefined],
        ['8', null, undefined],
        ['7', null, 'Mine'],
      ])
    })

    // The tab that made it closed, or never learned that it had been made. Left
    // pending, its name would reach none of the user's other devices.
    it('has a pending name kept once its grant is there, and no other', async () => {
      const made = named('5', 'Made', { pending: true })
      m.owned = [own(5n, 0), grantOf(null, 6n), ownedGrant({ id: 7n, keys: [] }), own(8n, 0)]
      m.listGrantNames.mockResolvedValue([
        made,
        named('6', 'Another tool’s', { pending: true }),
        named('7', 'No keys', { pending: true }),
        named('8', 'Known'),
      ])
      await load()
      expect(m.saveGrantName.mock.calls).toEqual([['cred', made, {}, 'STORE']])
      expect(m.grantNamesChanged).toHaveBeenCalledTimes(1)
      m.saveGrantName.mockRejectedValue(new ConnectStoreError('blocked'))
      expect((await agents()).map(([, , name]) => name)).toContain('Made')
      expect(m.grantNamesChanged).toHaveBeenCalledTimes(1)
    })

    it.each([{ network: 'testnet' }, { escrowAppId: '1002' }])(
      'takes no name from %o',
      async (over) => {
        m.owned = [own(5n, 0)]
        m.listGrantNames.mockResolvedValue([named('5', 'Elsewhere', over)])
        expect(await agents()).toEqual([['5', null, '']])
      },
    )

    it('keeps its row, and its switch-off, when the names can’t be read', async () => {
      m.owned = [own(5n, 0)]
      m.listGrantNames.mockRejectedValue(new ConnectStoreError('blocked'))
      expect(await agents()).toEqual([['5', null, '']])
      m.listGrantNames.mockRejectedValue(new Error('boom'))
      await expect(load()).rejects.toThrow('boom')
    })
  })
})

describe('agentGrantOf', () => {
  const MBR = 115_300n
  const NOW = 1_000_000
  const at = (i: number, over = {}) => grantKey(agentOf(7n, i), over)
  const numbers = (...ns: number[]) => new Map(ns.map((i) => [agentOf(7n, i), i]))
  const agentOfGrant = (
    over: OwnedGrantOverrides,
    known: Map<string, number>,
    record: { name: string; nextKey: number } | null = null,
  ) => agentGrantOf(ownedGrant(over), known, record, MBR, NOW)

  it('lists its keys in the order they were made, another tool’s last', () => {
    const other = grantKey(testAddress(60), { totalSpent: 5n })
    const { keys } = agentOfGrant(
      { keys: [at(10), other, at(2, { status: 2 }), at(3, { expiresAt: 1_000n })] },
      numbers(10, 2, 3),
    )
    expect(keys.map((k) => [k.index, k.state])).toEqual([
      [2, 'revoked'],
      [3, 'expired'],
      [10, 'works'],
      [null, 'works'],
    ])
    expect(keys[3]).toMatchObject({ agent: testAddress(60), spent: 5n })
  })

  it('tells one that has spent all it may from one that works', () => {
    const limited = (totalSpent: bigint, over = {}) =>
      agentOfGrant({ keys: [at(0, { totalSpent, totalLimit: 5n, ...over })] }, numbers(0)).keys[0]
        .state
    expect(limited(4n)).toBe('works')
    expect(limited(5n)).toBe('spent')
    expect(limited(5n, { expiresAt: 1_000n })).toBe('expired')
    expect(limited(5n, { status: 2 })).toBe('revoked')
    // Stopped is for good, and there is nothing left to stop.
    expect(limited(5n, { status: 2, expiresAt: 1_000n })).toBe('revoked')
  })

  // The row's state is judged by the SDK's rule, and a secret said to work
  // under a grant said to have ended would contradict it.
  it('says a key and a grant end in the second the contract does', () => {
    for (const expiresAt of [999n, 1_000n, 1_001n]) {
      const key = agentOfGrant({ keys: [at(0, { expiresAt })] }, numbers(0)).keys[0]
      const grant = ownedGrant({ keys: [at(0, { expiresAt })] })
      expect(key.state === 'works').toBe(grantServes(grant, agentOf(7n, 0), NOW))
      const whole = ownedGrant({ expiresAt, keys: [at(0)] })
      expect(agentOfGrant({ expiresAt, keys: [at(0)] }, numbers(0)).expired).toBe(
        !grantServes(whole, agentOf(7n, 0), NOW),
      )
    }
  })

  it('reads its limits, the requests at once, and what is free of its deposit', () => {
    const grant = {
      expiresAt: 9_999n,
      dailyLimit: 5n,
      algoBalance: 6n * MBR,
      openTickets: 2n,
      keys: [at(0, { maxOpenTickets: 3n })],
    }
    expect(agentOfGrant(grant, numbers())).toMatchObject({
      expiresAt: 9_999n,
      dailyLimit: 5n,
      slots: 3n,
      deposit: 6n * MBR,
      freeDeposit: 4n * MBR,
      ticketMbr: MBR,
    })
  })

  it('numbers its next secret past every one there was, and stops when it is full', () => {
    expect(agentOfGrant({ keys: [at(1)] }, numbers(1)).nextKey).toBe(2)
    expect(agentOfGrant({ keys: [at(1)] }, numbers(1), { name: '', nextKey: 4 }).nextKey).toBe(4)
    const full = Array.from({ length: MAX_GRANT_KEYS }, (_, i) => at(i))
    expect(agentOfGrant({ keys: full }, numbers()).nextKey).toBeNull()
  })
})
