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
  readOverdueTickets: vi.fn(),
}))
vi.mock('./grant-owner', () => ({ readOwner: (args: unknown) => m.readOwner(args) }))
vi.mock('./app-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./app-store')>()),
  listConnected: (cred: string, codec: unknown) => m.listConnected(cred, codec),
}))
vi.mock('./connect-codecs', () => ({ connectCodecs: async () => ({ store: 'STORE' }) }))
vi.mock('./grant-tickets', () => ({
  readOverdueTickets: (args: unknown) => m.readOverdueTickets(args),
}))

import { ConnectStoreError } from './app-store'
import { AccountChangedError } from './fund'
import { grantRowOf, loadGrantRows } from './grant-rows'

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
})
