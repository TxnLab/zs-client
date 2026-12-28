import { DEPOSIT_OPT_IN_MBR } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { VaultRequestError } from '../auth/session-client'
import type { ConnectApp } from './app-store'
import { classifyCard } from './card-state'
import type { CardSnapshot, TombstoneReadContext, TombstoneSnapshot } from './chain'
import { AccountChangedError } from './fund'
import { raiseRevokeFloor, resetRevokeFloorForTests, ReadBehindError } from './revoke-floor'
import { revokeAlgoShortfall, planKill, type RevokeSnapshot } from './revoke-plan'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(200))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(201))
const key = (n: number) => new Uint8Array(32).fill(n)
const CARD = algosdk.encodeAddress(key(1))
const TOMBSTONE = algosdk.encodeAddress(key(2))
const MIN_FEE = 1_000n
const POOL = 130_000n
const SET_UP_MBR = 100_000n + 100_000n + DEPOSIT_OPT_IN_MBR
const TOMBSTONE_MBR = 15_700n
const ESCROW = 3628061142n

const readCheckedParams = vi.fn(
  async (_network: string): Promise<{ minFee?: bigint; firstValid?: bigint }> => ({
    minFee: MIN_FEE,
  }),
)
const readAccount = vi.fn(async (_address: string, _ids: unknown): Promise<CardSnapshot> => {
  throw new Error('unset')
})
type TombstoneRead = { revoked: boolean[]; mbr: bigint; round: bigint }
const readTombstones = vi.fn(
  async (_addresses: readonly string[], _ctx: TombstoneReadContext): Promise<TombstoneRead> => {
    throw new Error('unset')
  },
)
const listCards = vi.fn(async (_cred: string, _codec: unknown): Promise<ConnectApp[]> => [])
const connectCodecs = vi.fn(async (_client: unknown, _main: string) => ({
  store: { name: 'store' },
  note: {},
}))
const auxiliaryStoreCodec = vi.fn(async (_client: unknown, _source: string) => ({ name: 'aux' }))

vi.mock('./chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chain')>()),
  readCheckedParams: (n: string) => readCheckedParams(n),
  readAccount: (a: string, ids: unknown) => readAccount(a, ids),
  readTombstones: (a: readonly string[], ctx: TombstoneReadContext) => readTombstones(a, ctx),
}))
vi.mock('./app-store', () => ({
  listConnected: async (c: string, codec: unknown) => ({
    cards: await listCards(c, codec),
    grants: [{ network: 'mainnet', origin: 'https://grant.example', grantId: '7' }],
  }),
}))
vi.mock('./connect-codecs', () => ({
  connectCodecs: (client: unknown, main: string) => connectCodecs(client, main),
  auxiliaryStoreCodec: (client: unknown, source: string) => auxiliaryStoreCodec(client, source),
}))
vi.mock('../algorand/escrow', () => ({ resolveUsdcAssetId: async () => 31566704n }))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => ESCROW }))

const { appRowOf, loadAppEntries, readAppRow } = await import('./app-rows')

const MAIN_ACCOUNT: CardSnapshot = {
  address: MAIN,
  balance: 2_000_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 5_000_000n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: null,
}

// A card an app was set up with: opted into USDC and the escrow, a pool.
const LIVE: CardSnapshot = {
  address: CARD,
  balance: 500_000n,
  minBalance: SET_UP_MBR,
  authAddress: null,
  usdc: 2_500_000n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: POOL, openTickets: 0n },
}
const EMPTY: CardSnapshot = {
  ...LIVE,
  balance: 0n,
  minBalance: 0n,
  usdc: null,
  escrowOptedIn: false,
  escrowLocal: null,
}

const tombstone = (revoked: boolean, round = 10n): TombstoneSnapshot => ({
  address: TOMBSTONE,
  revoked,
  round,
})
const UNSET = tombstone(false)
const REVOKED = tombstone(true)

function snap(
  card: CardSnapshot,
  t: TombstoneSnapshot = UNSET,
  main: CardSnapshot = MAIN_ACCOUNT,
  tombstoneMbr: bigint = TOMBSTONE_MBR,
): RevokeSnapshot {
  return {
    network: 'mainnet',
    main,
    card,
    cardClass: classifyCard(card, MAIN),
    tombstone: t,
    tombstoneMbr,
    minFee: MIN_FEE,
  }
}

const tickets = (card: CardSnapshot, n: bigint): CardSnapshot => ({
  ...card,
  escrowLocal: { algoBalance: POOL, openTickets: n },
})
const held = (card: CardSnapshot): CardSnapshot => ({ ...card, authAddress: MAIN })

// Everything the set-up card holds comes back once its escrow and USDC close.
const ALL_ALGO = LIVE.balance + POOL

describe('appRowOf: the state', () => {
  it.each<[string, CardSnapshot, TombstoneSnapshot, string]>([
    ['live, not revoked', LIVE, UNSET, 'live'],
    ['empty, not revoked', EMPTY, UNSET, 'hidden'],
    ['foreign, not revoked', { ...LIVE, authAddress: OTHER }, UNSET, 'foreign'],
    ['held, revoked, idle', held(LIVE), REVOKED, 'finishing-ready'],
    ['held, revoked, ticket open, USDC on it', tickets(held(LIVE), 1n), REVOKED, 'finishing-ready'],
    [
      'held, revoked, ticket open, no USDC',
      tickets({ ...held(LIVE), usdc: 0n }, 1n),
      REVOKED,
      'finishing-waiting',
    ],
    ['empty, revoked', EMPTY, REVOKED, 'off-empty'],
    ['foreign, revoked', { ...LIVE, authAddress: OTHER }, REVOKED, 'off-leftover'],
  ])('%s → %s', (_name, card, m, state) => {
    expect(appRowOf(snap(card, m)).state).toBe(state)
  })

  // An earlier build showed this as "Switched off": the tombstone is the record, and
  // without it a reconnect would hand the app the same card again.
  it('reads a card rekeyed to main whose tombstone is not written as held, not switched off', () => {
    expect(appRowOf(snap(held(LIVE), UNSET)).state).toBe('held')
  })

  it('reads a revoked card back under its own key, with something in it, as exposed', () => {
    expect(appRowOf(snap(LIVE, REVOKED)).state).toBe('exposed')
    expect(appRowOf(snap({ ...LIVE, authAddress: CARD }, REVOKED)).state).toBe('exposed')
  })

  it('reads a revoked, held card with nothing that can move as off-leftover', () => {
    // Opted into something else, and holding no more than it locks.
    const stuck: CardSnapshot = {
      ...held(LIVE),
      balance: 200_000n,
      minBalance: 200_000n,
      usdc: null,
      escrowLocal: null,
    }
    const row = appRowOf(snap(stuck, REVOKED))
    expect(row.state).toBe('off-leftover')
    expect(row.foreign).toBe(false)
    expect(row.usdcStuck).toBe(false)
  })
})

describe('appRowOf: what comes back', () => {
  it('for a live card, what a switch-off would sweep: all the USDC and all the ALGO', () => {
    const row = appRowOf(snap(LIVE))
    expect(row.usdc).toBe(2_500_000n)
    expect(row.backNow).toEqual({ usdc: 2_500_000n, algo: ALL_ALGO })
    expect(row.backLater).toBe(0n)
    expect(row.openTickets).toBe(0n)
  })

  it('for a live card with a ticket open, the USDC now and the ALGO later', () => {
    const row = appRowOf(snap(tickets(LIVE, 2n)))
    expect(row.openTickets).toBe(2n)
    expect(row.backNow).toEqual({ usdc: 2_500_000n, algo: 0n })
    expect(row.backLater).toBe(ALL_ALGO)
  })

  it('for a row waiting on a ticket, the ALGO still to come', () => {
    const row = appRowOf(snap(tickets({ ...held(LIVE), usdc: 0n }, 1n), REVOKED))
    expect(row.backNow).toEqual({ usdc: 0n, algo: 0n })
    expect(row.backLater).toBe(ALL_ALGO)
  })

  it('for a held card, what a sweep brings now', () => {
    const row = appRowOf(snap(held(LIVE), REVOKED))
    expect(row.backNow).toEqual({ usdc: 2_500_000n, algo: ALL_ALGO })
    expect(row.backLater).toBe(0n)
  })

  it('for a foreign card, nothing', () => {
    const row = appRowOf(snap({ ...LIVE, authAddress: OTHER }))
    expect(row.foreign).toBe(true)
    expect(row.backNow).toEqual({ usdc: 0n, algo: 0n })
    expect(row.backLater).toBe(0n)
  })

  it('flags USDC the user’s account cannot receive, and plans nothing back', () => {
    const row = appRowOf(snap(LIVE, UNSET, { ...MAIN_ACCOUNT, usdc: null }))
    expect(row.usdcStuck).toBe(true)
    expect(row.backNow).toEqual({ usdc: 0n, algo: 0n })
    // Revoked and held, it can then move nothing: off, and why.
    const after = appRowOf(snap(held(LIVE), REVOKED, { ...MAIN_ACCOUNT, usdc: null }))
    expect(after.state).toBe('off-leftover')
    expect(after.usdcStuck).toBe(true)
  })
})

describe('appRowOf: the switch-off', () => {
  // What runRevoke checks before it signs anything, from the same plan.
  const killCost = (s: RevokeSnapshot) =>
    planKill(s, { cardLeg: true }).algoFromMain + 6n * MIN_FEE + s.main.minBalance

  it('is affordable at exactly enough, and one µALGO short below it', () => {
    const exact = killCost(snap(LIVE))
    expect(appRowOf(snap(LIVE, UNSET, { ...MAIN_ACCOUNT, balance: exact })).kill).toEqual({
      shortfall: 0n,
      record: TOMBSTONE_MBR,
    })
    expect(appRowOf(snap(LIVE, UNSET, { ...MAIN_ACCOUNT, balance: exact - 1n })).kill).toEqual({
      shortfall: 1n,
      record: TOMBSTONE_MBR,
    })
  })

  it('reports the shortfall revokeAlgoShortfall gives, for a foreign and a held card too', () => {
    const poor = { ...MAIN_ACCOUNT, balance: 480_000n }
    for (const card of [LIVE, { ...LIVE, authAddress: OTHER }, held(LIVE)]) {
      const s = snap(card, UNSET, poor)
      const expected = revokeAlgoShortfall(s.main, planKill(s, { cardLeg: true }), MIN_FEE)
      expect(expected).toBeGreaterThan(0n)
      expect(appRowOf(s).kill).toEqual({ shortfall: expected, record: TOMBSTONE_MBR })
    }
  })

  it('has nothing to send once the chain has the switch-off', () => {
    expect(appRowOf(snap(held(LIVE), REVOKED)).kill).toBeNull()
  })

  it('still has the card’s rekey to send for an exposed row, which pays no record', () => {
    expect(appRowOf(snap(LIVE, REVOKED)).kill).toEqual({ shortfall: 0n, record: 0n })
  })

  // What the dialog says the record costs: what the kill will pay the escrow,
  // as the contract reported it.
  it('says the record costs the MBR the contract reports', () => {
    for (const mbr of [TOMBSTONE_MBR, 23_456n]) {
      expect(appRowOf(snap(LIVE, UNSET, MAIN_ACCOUNT, mbr)).kill?.record).toBe(mbr)
    }
  })

  it('throws on a tombstone MBR read as nothing while the record is still to write', () => {
    expect(() => appRowOf(snap(LIVE, UNSET, MAIN_ACCOUNT, 0n))).toThrow(/MBR/)
    expect(appRowOf(snap(LIVE, REVOKED, MAIN_ACCOUNT, 0n)).kill).toEqual({
      shortfall: 0n,
      record: 0n,
    })
  })
})

function app(origin: string, over: Partial<ConnectApp> = {}): ConnectApp {
  return {
    id: origin,
    network: 'mainnet',
    origin,
    rail: 'algorand',
    generation: 0,
    cardAddress: CARD,
    addedAt: 1,
    seenAt: 1,
    ...over,
  }
}

function clientFor(
  keys: (origin: string, generation: number) => { card: Uint8Array; tombstone: Uint8Array },
  statuses: Array<Uint8Array | null> = [],
  aux: Array<Uint8Array | null> = [],
) {
  const status = vi.fn(async () => ({
    publicKey: statuses.length > 0 ? statuses.shift()! : key(200),
    auxiliaryPublicKey: aux.length > 0 ? aux.shift()! : key(200),
  }))
  return {
    derive: vi.fn(async (_info: string, _slot?: string) => 'AGE-SECRET-KEY-1'),
    status,
    connectKeys: vi.fn(async (o: string, g: number, _slot?: string) => keys(o, g)),
  }
}

describe('loadAppEntries', () => {
  beforeEach(() => vi.clearAllMocks())

  const args = (client: ReturnType<typeof clientFor>) => ({
    client,
    mainAddress: MAIN,
    credentialId: 'cred',
    network: 'mainnet' as const,
  })

  it('keeps only the records of the network asked for', async () => {
    listCards.mockResolvedValue([
      app('https://a.example'),
      app('https://b.example', { network: 'testnet' }),
    ])
    const entries = await loadAppEntries(
      args(clientFor(() => ({ card: key(1), tombstone: key(2) }))),
    )
    expect(entries.map((e) => e.app.origin)).toEqual(['https://a.example'])
    expect(entries[0].tombstoneAddress).toBe(algosdk.encodeAddress(key(2)))
    expect(listCards).toHaveBeenCalledWith('cred', { name: 'store' })
  })

  it('flags a card that does not derive as the record says, and keeps the row', async () => {
    listCards.mockResolvedValue([app('https://a.example')])
    const entries = await loadAppEntries(
      args(clientFor(() => ({ card: key(9), tombstone: key(2) }))),
    )
    expect(entries).toHaveLength(1)
    expect(entries[0].mismatch).toBe(true)
    expect(entries[0].unread).toBe(false)
  })

  it('does not flag a card that derives as recorded', async () => {
    listCards.mockResolvedValue([app('https://a.example')])
    const entries = await loadAppEntries(
      args(clientFor(() => ({ card: key(1), tombstone: key(2) }))),
    )
    expect(entries[0].mismatch).toBe(false)
  })

  it('flags only the record whose derive the worker refused, and still resolves', async () => {
    listCards.mockResolvedValue([app('https://a.example'), app('https://b.example')])
    const client = clientFor(() => ({ card: key(1), tombstone: key(2) }))
    client.connectKeys.mockImplementation(async (o: string) => {
      if (o === 'https://a.example') {
        throw new VaultRequestError('invalid-connect-request', 'this origin may not connect')
      }
      return { card: key(1), tombstone: key(2) }
    })
    const entries = await loadAppEntries(args(client))
    expect(entries.map((e) => [e.app.origin, e.mismatch, e.unread])).toEqual([
      ['https://a.example', true, false],
      ['https://b.example', false, false],
    ])
    expect(entries[0].tombstoneAddress).toBe('')
  })

  // Only the worker's refusal says the card is not this account's. Anything
  // else leaves it unknown, and it may hold money.
  it.each([
    ['an internal worker error', new VaultRequestError('internal', 'boom')],
    ['no session key', new VaultRequestError('no-session-key', 'locked')],
    ['a transport failure', new Error('worker port closed')],
  ])('marks the keys unread, not mismatched, for %s', async (_n, error) => {
    listCards.mockResolvedValue([app('https://a.example'), app('https://b.example')])
    const client = clientFor(() => ({ card: key(1), tombstone: key(2) }))
    client.connectKeys.mockImplementation(async (o: string) => {
      if (o === 'https://a.example') throw error
      return { card: key(1), tombstone: key(2) }
    })
    const entries = await loadAppEntries(args(client))
    expect(entries.map((e) => [e.app.origin, e.mismatch, e.unread])).toEqual([
      ['https://a.example', false, true],
      ['https://b.example', false, false],
    ])
    expect(entries[0].tombstoneAddress).toBe('')
  })

  it('still throws AccountChangedError when every derive was refused and the account changed', async () => {
    listCards.mockResolvedValue([app('https://a.example'), app('https://b.example')])
    const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [key(201)])
    client.connectKeys.mockRejectedValue(new Error('no account'))
    await expect(loadAppEntries(args(client))).rejects.toBeInstanceOf(AccountChangedError)

    const none = clientFor(() => ({ card: key(1), tombstone: key(2) }), [null])
    none.connectKeys.mockRejectedValue(new Error('no session'))
    await expect(loadAppEntries(args(none))).rejects.toBeInstanceOf(AccountChangedError)
  })

  it('throws when the account changed after the keys were read', async () => {
    listCards.mockResolvedValue([app('https://a.example')])
    const client = clientFor(() => ({ card: key(9), tombstone: key(2) }), [key(201)])
    await expect(loadAppEntries(args(client))).rejects.toBeInstanceOf(AccountChangedError)
    expect(client.connectKeys).toHaveBeenCalled()
  })

  it('throws when no account is loaded after the keys were read', async () => {
    listCards.mockResolvedValue([])
    const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [null])
    await expect(loadAppEntries(args(client))).rejects.toBeInstanceOf(AccountChangedError)
  })

  it('sorts by origin', async () => {
    listCards.mockResolvedValue([
      app('https://c.example'),
      app('https://a.example'),
      app('https://b.example'),
    ])
    const entries = await loadAppEntries(
      args(clientFor(() => ({ card: key(1), tombstone: key(2) }))),
    )
    expect(entries.map((e) => e.app.origin)).toEqual([
      'https://a.example',
      'https://b.example',
      'https://c.example',
    ])
  })

  it('reads the primary account’s list with the primary codec and keys', async () => {
    listCards.mockResolvedValue([app('https://a.example')])
    const client = clientFor(() => ({ card: key(1), tombstone: key(2) }))
    await loadAppEntries(args(client))
    expect(connectCodecs).toHaveBeenCalledWith(client, MAIN)
    expect(auxiliaryStoreCodec).not.toHaveBeenCalled()
    expect(client.connectKeys.mock.calls[0]).toEqual(['https://a.example', 0])
  })

  describe('from the auxiliary slot', () => {
    const auxArgs = (client: ReturnType<typeof clientFor>) => ({
      ...args(client),
      slot: 'auxiliary' as const,
    })

    it('opens the list with the auxiliary codec and derives every card with the aux slot', async () => {
      listCards.mockResolvedValue([app('https://a.example'), app('https://b.example')])
      // The primary slot is empty during a move.
      const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [null, null, null])
      const entries = await loadAppEntries(auxArgs(client))
      expect(connectCodecs).not.toHaveBeenCalled()
      expect(auxiliaryStoreCodec).toHaveBeenCalledWith(expect.anything(), MAIN)
      expect(listCards).toHaveBeenCalledWith('cred', { name: 'aux' })
      expect(client.connectKeys.mock.calls.map((c) => c[2])).toEqual(['auxiliary', 'auxiliary'])
      expect(entries.map((e) => e.mismatch)).toEqual([false, false])
    })

    it('hands the codec a derive and a status bound to the aux slot', async () => {
      listCards.mockResolvedValue([])
      const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [null, null])
      await loadAppEntries(auxArgs(client))
      const bound = auxiliaryStoreCodec.mock.calls[0][0] as {
        derive(info: string): Promise<string>
        status(): Promise<{ auxiliaryPublicKey: Uint8Array | null }>
      }
      await bound.derive('dek.connect')
      expect(client.derive).toHaveBeenCalledWith('dek.connect', 'auxiliary')
      expect((await bound.status()).auxiliaryPublicKey).toEqual(key(200))
    })

    it('refuses when the aux key is not the source account after the keys were read', async () => {
      listCards.mockResolvedValue([app('https://a.example')])
      const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [], [key(201)])
      await expect(loadAppEntries(auxArgs(client))).rejects.toBeInstanceOf(AccountChangedError)
    })

    it('refuses when the aux slot is empty after the keys were read', async () => {
      listCards.mockResolvedValue([])
      const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [], [null])
      await expect(loadAppEntries(auxArgs(client))).rejects.toBeInstanceOf(AccountChangedError)
    })

    it('ignores the primary slot: another account signed in there does not matter', async () => {
      listCards.mockResolvedValue([app('https://a.example')])
      const client = clientFor(() => ({ card: key(1), tombstone: key(2) }), [key(201), key(201)])
      const entries = await loadAppEntries(auxArgs(client))
      expect(entries).toHaveLength(1)
    })
  })
})

describe('readAppRow', () => {
  const pause = vi.fn(async (_ms: number) => {})
  const PARAMS = { minFee: MIN_FEE, firstValid: 1_000n }
  const args = {
    cardAddress: CARD,
    tombstoneAddress: TOMBSTONE,
    mainAddress: MAIN,
    network: 'mainnet' as const,
    pause,
  }
  const answer = (revoked: boolean, round = 10n, mbr = TOMBSTONE_MBR): TombstoneRead => ({
    revoked: [revoked],
    mbr,
    round,
  })
  function serve(card: CardSnapshot, revoked = false, main = MAIN_ACCOUNT) {
    readAccount.mockImplementation(async (address) => (address === MAIN ? main : card))
    readTombstones.mockResolvedValue(answer(revoked))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetRevokeFloorForTests()
    readCheckedParams.mockResolvedValue(PARAMS)
  })
  afterEach(() => {
    localStorage.clear()
    resetRevokeFloorForTests()
  })

  it('reads a live card', async () => {
    serve(LIVE)
    const row = await readAppRow(args)
    expect(row.state).toBe('live')
    expect(row.usdc).toBe(2_500_000n)
    expect(row.kill?.record).toBe(TOMBSTONE_MBR)
  })

  // Three distinct addresses, so a read aimed at the wrong one cannot pass.
  it('reads main and the card at their addresses, and the tombstone from the build’s escrow', async () => {
    serve(LIVE)
    await readAppRow(args)
    expect(new Set([CARD, TOMBSTONE, MAIN]).size).toBe(3)
    expect(readAccount.mock.calls.map((c) => c[0]).sort()).toEqual([CARD, MAIN].sort())
    expect(readTombstones).toHaveBeenCalledTimes(1)
    const [addresses, ctx] = readTombstones.mock.calls[0]
    expect(addresses).toEqual([TOMBSTONE])
    expect(ctx).toEqual({
      escrowAppId: ESCROW,
      params: PARAMS,
    })
  })

  it('plans the record at the MBR the read reported', async () => {
    serve(LIVE)
    readTombstones.mockResolvedValue(answer(false, 10n, 23_456n))
    expect((await readAppRow(args)).kill?.record).toBe(23_456n)
  })

  it('reads a revoked, held, idle card as one to get the rest back from', async () => {
    serve(held(LIVE), true)
    expect((await readAppRow(args)).state).toBe('finishing-ready')
  })

  it('throws on an algod serving another network without reading anything', async () => {
    readCheckedParams.mockRejectedValue(new Error('this algod does not serve mainnet'))
    await expect(readAppRow(args)).rejects.toThrow('does not serve')
    expect(readAccount).not.toHaveBeenCalled()
    expect(readTombstones).not.toHaveBeenCalled()
  })

  it('throws on an algod that reports no minimum fee', async () => {
    readCheckedParams.mockResolvedValue({})
    await expect(readAppRow(args)).rejects.toThrow('no minimum fee')
    expect(readAccount).not.toHaveBeenCalled()
    expect(readTombstones).not.toHaveBeenCalled()
  })

  it('throws when the tombstone read fails though the card read succeeded, without reading again', async () => {
    serve(EMPTY)
    readTombstones.mockRejectedValue(new Error('tombstone unreadable'))
    await expect(readAppRow(args)).rejects.toThrow('tombstone unreadable')
    expect(readTombstones).toHaveBeenCalledTimes(1)
    expect(pause).not.toHaveBeenCalled()
  })

  // An unread tombstone is not an absent one: a batch with no answer for it
  // must not read as "not revoked".
  it('throws when the tombstone read gives no answer', async () => {
    serve(LIVE)
    readTombstones.mockResolvedValue({ revoked: [], mbr: TOMBSTONE_MBR, round: 10n })
    await expect(readAppRow(args)).rejects.toThrow('no answer')
  })

  it('throws when the card read fails', async () => {
    readAccount.mockRejectedValue(new Error('card unreadable'))
    readTombstones.mockResolvedValue(answer(false))
    await expect(readAppRow(args)).rejects.toThrow('card unreadable')
  })

  // A revoke raised the floor to round 50: a node still at 49 shows the
  // tombstone unwritten, and the row must not flip back to live from it.
  it('reads again until every account is at or past the floor a revoke raised', async () => {
    raiseRevokeFloor('mainnet', MAIN, 50n)
    let call = 0
    readAccount.mockImplementation(async (address) => {
      const round = call < 2 ? 49n : 50n
      call++
      return address === MAIN ? { ...MAIN_ACCOUNT, round } : { ...held(LIVE), round }
    })
    readTombstones.mockResolvedValueOnce(answer(false, 49n)).mockResolvedValue(answer(true, 50n))
    const row = await readAppRow(args)
    expect(row.state).toBe('finishing-ready')
    expect(pause).toHaveBeenCalledTimes(1)
    expect(readTombstones).toHaveBeenCalledTimes(2)
  })

  // The simulate's round counts as much as the accounts': a node behind the
  // floor answers "no tombstone" for one written a moment ago.
  it('reads again when only the tombstone’s simulate is behind the floor', async () => {
    raiseRevokeFloor('mainnet', MAIN, 50n)
    readAccount.mockImplementation(async (address) =>
      address === MAIN ? { ...MAIN_ACCOUNT, round: 50n } : { ...held(LIVE), round: 50n },
    )
    readTombstones.mockResolvedValueOnce(answer(false, 49n)).mockResolvedValue(answer(true, 50n))
    const row = await readAppRow(args)
    expect(row.state).toBe('finishing-ready')
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('reads again when only one account is behind the floor', async () => {
    raiseRevokeFloor('mainnet', MAIN, 50n)
    let call = 0
    readAccount.mockImplementation(async (address) => {
      if (address === MAIN) return { ...MAIN_ACCOUNT, round: 50n }
      return { ...held(LIVE), round: call++ === 0 ? 49n : 50n }
    })
    readTombstones.mockResolvedValue(answer(true, 50n))
    await readAppRow(args)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('takes a read exactly at the floor', async () => {
    raiseRevokeFloor('mainnet', MAIN, 10n)
    serve(LIVE)
    await readAppRow(args)
    expect(pause).not.toHaveBeenCalled()
  })

  it('gives up with ReadBehindError when no read reaches the floor', async () => {
    raiseRevokeFloor('mainnet', MAIN, 11n)
    serve(LIVE)
    await expect(readAppRow(args)).rejects.toBeInstanceOf(ReadBehindError)
  })

  it('keeps the floor per account: another account’s floor does not hold this one back', async () => {
    raiseRevokeFloor('mainnet', OTHER, 99n)
    raiseRevokeFloor('testnet', MAIN, 99n)
    serve(LIVE)
    expect((await readAppRow(args)).state).toBe('live')
    expect(pause).not.toHaveBeenCalled()
  })
})
