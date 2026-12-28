import algosdk from 'algosdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { VaultRequestError } from '../auth/session-client'
import { ownedGrant } from '../test/grants'
import type { AppRow } from './app-rows'
import type { ConnectApp, ConnectGrant } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import { AccountChangedError } from './fund'
import type { OwnedGrant } from './grant-read'
import type { RevokeRowState } from './revoke-plan'

const key = (n: number) => new Uint8Array(32).fill(n)
const SOURCE = algosdk.encodeAddress(key(200))
const CARD_A = algosdk.encodeAddress(key(1))
const CARD_B = algosdk.encodeAddress(key(3))
const CARD_C = algosdk.encodeAddress(key(5))

const m = vi.hoisted(() => ({
  apps: [] as ConnectApp[],
  rows: new Map<string, RevokeRowState | Error>(),
  readRow: vi.fn(),
  records: [] as ConnectGrant[],
  names: [] as unknown[],
  owned: [] as OwnedGrant[],
  readOwner: vi.fn(),
  listConnected: vi.fn(),
  auxiliaryStoreCodec: vi.fn(async (_c: unknown, _source: string) => ({ name: 'aux' })),
  connectCodecs: vi.fn(async (_c: unknown, _main: string) => ({ store: { name: 'store' } })),
  rail: 'algorand' as 'algorand' | 'solana',
  railAskedFor: [] as unknown[],
  settingNetwork: 'mainnet' as 'mainnet' | 'testnet',
}))

vi.mock('../algorand/algod', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../algorand/algod')>()),
  resolveAlgodConfig: () => ({ network: m.settingNetwork, endpoint: '', token: '' }),
}))

vi.mock('../rail/rail', () => ({
  getRail: (credentialId: unknown) => {
    m.railAskedFor.push(credentialId)
    return m.rail
  },
}))

vi.mock('./app-store', () => ({
  listConnected: (cred: string, codec: unknown) => m.listConnected(cred, codec),
}))
vi.mock('./agent-names', () => ({ listGrantNames: async () => m.names }))
vi.mock('./grant-owner', () => ({ readOwner: (args: unknown) => m.readOwner(args) }))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))
vi.mock('./connect-codecs', () => ({
  connectCodecs: (c: unknown, main: string) => m.connectCodecs(c, main),
  auxiliaryStoreCodec: (c: unknown, source: string) => m.auxiliaryStoreCodec(c, source),
}))
vi.mock('./app-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./app-rows')>()),
  readAppRow: (args: { cardAddress: string }) => m.readRow(args),
}))

const { checkConnectMoveGate } = await import('./move-gate')

function app(origin: string, cardAddress: string, over: Partial<ConnectApp> = {}): ConnectApp {
  return {
    id: cardAddress,
    network: 'mainnet',
    origin,
    rail: 'algorand',
    generation: 0,
    cardAddress,
    addedAt: 1,
    seenAt: 1,
    ...over,
  }
}

// Derives the card each record names, except the one at `mismatchCard`, and
// throws `keysError` for the one at `failCard`.
function client(
  over: {
    aux?: Uint8Array | null
    primary?: Uint8Array | null
    mismatchCard?: string
    failCard?: string
    keysError?: unknown
  } = {},
) {
  return {
    derive: vi.fn(async (_info: string, _slot?: string) => 'AGE-SECRET-KEY-1'),
    status: vi.fn(async () => ({
      publicKey: over.primary === undefined ? key(200) : over.primary,
      auxiliaryPublicKey: over.aux === undefined ? key(200) : over.aux,
    })),
    connectKeys: vi.fn(async (origin: string, _g: number, _slot?: string) => {
      const record = m.apps.find((a) => a.origin === origin)!
      if (record.cardAddress === over.failCard) throw over.keysError
      const card =
        record.cardAddress === over.mismatchCard
          ? key(99)
          : algosdk.decodeAddress(record.cardAddress).publicKey
      return { card, tombstone: key(2) }
    }),
  }
}

function row(state: RevokeRowState): AppRow {
  return {
    state,
    usdc: 0n,
    openTickets: 0n,
    backNow: { usdc: 0n, algo: 0n },
    backLater: 0n,
    // As appRowOf has it: of the states that hold a move, only a foreign card
    // gives nothing back.
    foreign: state === 'foreign',
    usdcStuck: false,
    kill: null,
  }
}

const gate = (c = client(), slot: 'primary' | 'auxiliary' = 'primary') =>
  checkConnectMoveGate({
    client: c,
    mainAddress: SOURCE,
    credentialId: 'credA',
    network: 'mainnet',
    slot,
  })

beforeEach(() => {
  vi.clearAllMocks()
  m.rail = 'algorand'
  m.railAskedFor.length = 0
  m.settingNetwork = 'mainnet'
  m.apps = []
  m.rows.clear()
  m.records = []
  m.names = []
  m.owned = []
  m.readOwner.mockReset().mockImplementation(async () => ({ grants: m.owned }))
  m.listConnected.mockReset().mockImplementation(async () => ({ cards: m.apps, grants: m.records }))
  m.readRow.mockImplementation(async ({ cardAddress }: { cardAddress: string }) => {
    const value = m.rows.get(cardAddress)
    if (value instanceof Error) throw value
    return row(value ?? 'hidden')
  })
})

describe('checkConnectMoveGate: which rows hold a move', () => {
  it('is clear for no records at all', async () => {
    expect(await gate()).toEqual({ kind: 'clear' })
  })

  it.each<[RevokeRowState, boolean]>([
    ['live', true],
    ['foreign', true],
    ['held', true],
    ['finishing-ready', true],
    ['finishing-waiting', true],
    ['exposed', true],
    ['off-leftover', false],
    ['off-empty', false],
    ['hidden', false],
  ])('a %s row holds the move: %s', async (state, blocks) => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, state)
    const result = await gate()
    expect(result.kind).toBe(blocks ? 'blocked' : 'clear')
  })

  it('leaves out a row this account cannot derive, and never reads it', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'live')
    expect(await gate(client({ mismatchCard: CARD_A }))).toEqual({ kind: 'clear' })
    expect(m.readRow).not.toHaveBeenCalled()
  })

  // The worker's own refusal says the card is not this account's.
  it('leaves out a row whose keys the worker refused to derive, and never reads it', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'live')
    const refused = new VaultRequestError('invalid-connect-request', 'this origin may not connect')
    expect(await gate(client({ failCard: CARD_A, keysError: refused }))).toEqual({ kind: 'clear' })
    expect(m.readRow).not.toHaveBeenCalled()
  })

  it('leaves out a row on another network, and never reads it', async () => {
    m.apps = [app('https://a.example', CARD_A, { network: 'testnet' })]
    m.rows.set(CARD_A, 'live')
    expect(await gate()).toEqual({ kind: 'clear' })
    expect(m.readRow).not.toHaveBeenCalled()
  })

  it('reads each row as the account being moved from, on the network asked for', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    await gate()
    expect(m.readRow).toHaveBeenCalledWith({
      cardAddress: CARD_A,
      tombstoneAddress: algosdk.encodeAddress(key(2)),
      mainAddress: SOURCE,
      network: 'mainnet',
    })
  })

  // The algod setting's network when the caller names none; the caller's when
  // it does, whatever the setting says.
  it.each([
    ['the setting’s network when none is named', undefined, 'testnet'],
    ['the network named, over the setting’s', 'mainnet', 'mainnet'],
  ] as const)('reads the rows on %s', async (_name, network, read) => {
    m.settingNetwork = 'testnet'
    m.apps = [
      app('https://a.example', CARD_A, { network: 'mainnet' }),
      app('https://b.example', CARD_B, { network: 'testnet' }),
    ]
    await checkConnectMoveGate({
      client: client(),
      mainAddress: SOURCE,
      credentialId: 'credA',
      network,
      slot: 'primary',
    })
    expect(m.readRow).toHaveBeenCalledTimes(1)
    expect(m.readRow).toHaveBeenCalledWith(
      expect.objectContaining({
        cardAddress: read === 'mainnet' ? CARD_A : CARD_B,
        network: read,
      }),
    )
  })

  it('names every app holding the move, and only those', async () => {
    m.apps = [
      app('https://a.example', CARD_A),
      app('https://b.example', CARD_B),
      app('https://c.example', CARD_C),
    ]
    m.rows.set(CARD_A, 'live').set(CARD_B, 'off-empty').set(CARD_C, 'finishing-waiting')
    const result = await gate()
    expect(result).toEqual({
      kind: 'blocked',
      message:
        'Before you move, switch off a.example and c.example and get back what is in them. Your new account won’t be able to.',
      action: 'Open App accounts',
    })
  })

  // Nothing comes back from a card under a key ZeroSignal did not issue.
  it('says to get back only what can come back', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'foreign')
    expect(await gate()).toMatchObject({
      message: 'Before you move, switch off a.example. Your new account won’t be able to.',
    })
    m.apps = [app('https://a.example', CARD_A), app('https://b.example', CARD_B)]
    m.rows.set(CARD_A, 'foreign').set(CARD_B, 'foreign')
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off a.example and b.example. Your new account won’t be able to.',
    })
    m.rows.set(CARD_B, 'live')
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off a.example and b.example, and get back what is in b.example. Your new account won’t be able to.',
    })
    m.apps = [
      app('https://a.example', CARD_A),
      app('https://b.example', CARD_B),
      app('https://c.example', CARD_C),
    ]
    m.rows.set(CARD_C, 'held')
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off a.example, b.example and c.example, and get back what is in b.example and c.example. Your new account won’t be able to.',
    })
  })

  it('words one app in the singular, and three with commas', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'live')
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off a.example and get back what is in it. Your new account won’t be able to.',
    })
    m.apps = [
      app('https://a.example', CARD_A),
      app('https://b.example', CARD_B),
      app('https://c.example', CARD_C),
    ]
    m.rows.set(CARD_B, 'held').set(CARD_C, 'exposed')
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off a.example, b.example and c.example and get back what is in them. Your new account won’t be able to.',
    })
  })
})

describe('checkConnectMoveGate: the grants the account owns', () => {
  const record = (over: Partial<ConnectGrant> = {}): ConnectGrant => ({
    id: 'mainnet:g:3628061142:7',
    network: 'mainnet',
    origin: 'https://a.example',
    escrowAppId: '3628061142',
    grantId: '7',
    addedAt: 1,
    seenAt: 1,
    ...over,
  })

  it('reads them for the account being moved from, on the network asked for', async () => {
    expect(await gate()).toEqual({ kind: 'clear' })
    expect(m.readOwner).toHaveBeenCalledExactlyOnceWith({
      network: 'mainnet',
      mainAddress: SOURCE,
    })
  })

  // Even one switched off with nothing left but its deposit: only its owner
  // can take that out.
  it.each([
    ['one that works', {}],
    ['one switched off', { status: 2, usdcBalance: 0n }],
  ])('any holds the move: %s', async (_name, over) => {
    m.owned = [ownedGrant(over)]
    m.records = [record()]
    expect(await gate()).toEqual({
      kind: 'blocked',
      message:
        'Before you move, switch off a.example and get back what is in it. Your new account won’t be able to.',
      action: 'Open App accounts',
    })
  })

  // A record of the same number on another network, or in another escrow, is
  // some other grant's.
  it.each([
    ['no record', []],
    ['another grant’s', [record({ grantId: '8' })]],
    ['another network’s', [record({ network: 'testnet' })]],
    ['another escrow’s', [record({ escrowAppId: '1' })]],
  ])('says a grant’s number when this device has %s', async (_name, records) => {
    m.owned = [ownedGrant()]
    m.records = records
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off grant 7 and get back what is in it. Your new account won’t be able to.',
    })
  })

  it('says the user’s own name for a grant of theirs, or its number without one', async () => {
    const named = (over = {}) => ({
      network: 'mainnet',
      escrowAppId: '3628061142',
      grantId: '7',
      name: 'Nightly CI',
      ...over,
    })
    m.owned = [ownedGrant(), ownedGrant({ id: 8n }), ownedGrant({ id: 9n })]
    m.names = [
      named(),
      named({ grantId: '8', name: '' }),
      named({ grantId: '9', network: 'testnet' }),
    ]
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off “Nightly CI”, grant 8 and grant 9 and get back what is in them. Your new account won’t be able to.',
    })
    // App accounts lists it by the site.
    m.owned = [ownedGrant()]
    m.records = [record()]
    expect(await gate()).toMatchObject({ message: expect.stringContaining('off a.example and') })
  })

  it('names a site once that has a grant and an old account', async () => {
    m.owned = [ownedGrant()]
    m.records = [record()]
    m.apps = [app('https://a.example', CARD_A), app('https://b.example', CARD_B)]
    m.rows.set(CARD_A, 'live').set(CARD_B, 'live')
    expect(await gate()).toMatchObject({
      message:
        'Before you move, switch off a.example and b.example and get back what is in them. Your new account won’t be able to.',
    })
  })

  it('holds the move, with a retry, when they cannot be read', async () => {
    m.readOwner.mockRejectedValue(new Error('algod down'))
    expect(await gate()).toMatchObject({ kind: 'unreadable', retryable: true })
  })

  it('opens the device’s list with the aux codec at /migrate', async () => {
    m.owned = [ownedGrant()]
    m.records = [record()]
    expect(await gate(client({ primary: null }), 'auxiliary')).toMatchObject({
      kind: 'blocked',
      message: expect.stringContaining('switch off a.example'),
      action: null,
    })
    expect(m.connectCodecs).not.toHaveBeenCalled()
  })
})

describe('checkConnectMoveGate: what cannot be read', () => {
  it('holds the move, with a retry, when a row cannot be read', async () => {
    m.apps = [app('https://a.example', CARD_A), app('https://b.example', CARD_B)]
    m.rows.set(CARD_A, 'off-empty').set(CARD_B, new Error('algod down'))
    expect(await gate()).toEqual({
      kind: 'unreadable',
      message:
        'Couldn’t check this account’s apps and grants, so the move can’t start yet. Try again.',
      retryable: true,
    })
  })

  it('names the apps known to hold the move even beside a row it could not read', async () => {
    m.apps = [app('https://a.example', CARD_A), app('https://b.example', CARD_B)]
    m.rows.set(CARD_A, 'live').set(CARD_B, new Error('algod down'))
    expect(await gate()).toMatchObject({
      kind: 'blocked',
      message:
        'Before you move, switch off a.example and get back what is in it. Your new account won’t be able to.',
    })
  })

  // A failure that is not the worker's refusal leaves the card unknown: it
  // may be this account's, holding money.
  it.each([
    ['the worker failed', new VaultRequestError('internal', 'boom')],
    ['the session key is gone', new VaultRequestError('no-session-key', 'locked')],
    ['the message was lost', new Error('worker port closed')],
  ])('holds the move, with a retry, when %s deriving a card’s keys', async (_n, error) => {
    m.apps = [app('https://a.example', CARD_A), app('https://b.example', CARD_B)]
    m.rows.set(CARD_A, 'off-empty').set(CARD_B, 'live')
    expect(await gate(client({ failCard: CARD_B, keysError: error }))).toEqual({
      kind: 'unreadable',
      message:
        'Couldn’t check this account’s apps and grants, so the move can’t start yet. Try again.',
      retryable: true,
    })
    expect(m.readRow).toHaveBeenCalledTimes(1)
  })

  it('says the node is on another network', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, new ConnectWrongNetworkError('mainnet'))
    expect(await gate()).toEqual({
      kind: 'unreadable',
      message:
        'Your Algorand node setting points at another network. Change it in Settings, then try again.',
      retryable: true,
    })
  })

  it('holds the move when the device list cannot be read', async () => {
    m.listConnected.mockRejectedValue(new Error('idb'))
    expect(await gate()).toMatchObject({ kind: 'unreadable', retryable: true })
  })

  it('holds the move, without a retry, when the signed-in account changed', async () => {
    expect(await gate(client({ primary: key(201) }))).toEqual({
      kind: 'unreadable',
      message: 'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      retryable: false,
    })
  })

  it('holds the move when there is no session to check', async () => {
    const result = await checkConnectMoveGate({
      client: null,
      mainAddress: SOURCE,
      credentialId: 'credA',
      network: 'mainnet',
      slot: 'primary',
    })
    expect(result).toMatchObject({ kind: 'unreadable', retryable: true })
  })
})

// App accounts shows only a note for a passkey that pays on Solana, so
// sending the user there would be a dead end.
describe('checkConnectMoveGate for a passkey that now pays on Solana', () => {
  it('says to switch the passkey back to Algorand first, and offers no App accounts button', async () => {
    m.rail = 'solana'
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'live')
    expect(await gate()).toEqual({
      kind: 'blocked',
      message:
        'Before you move, switch off a.example and get back what is in it. Your new account won’t be able to. Switch this passkey back to paying on Algorand in Settings → Account first, then do it in Settings → App accounts.',
      action: null,
    })
    expect(m.railAskedFor).toContain('credA')
  })

  it('says so from /migrate too', async () => {
    m.rail = 'solana'
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'live')
    expect(await gate(client({ primary: null }), 'auxiliary')).toMatchObject({
      message:
        'Before you move, switch off a.example and get back what is in it. Your new account won’t be able to. Sign back in to this account, switch it back to paying on Algorand in Settings → Account, then do it in Settings → App accounts.',
      action: null,
    })
  })

  it('is clear all the same when nothing holds the move', async () => {
    m.rail = 'solana'
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'off-empty')
    expect(await gate()).toEqual({ kind: 'clear' })
  })
})

describe('checkConnectMoveGate from /migrate (the auxiliary slot)', () => {
  it('reads the list with the aux codec and derives each card with the aux slot', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'off-empty')
    const c = client({ primary: null })
    expect(await gate(c, 'auxiliary')).toEqual({ kind: 'clear' })
    expect(m.auxiliaryStoreCodec).toHaveBeenCalledWith(expect.anything(), SOURCE)
    expect(m.connectCodecs).not.toHaveBeenCalled()
    expect(c.connectKeys).toHaveBeenCalledWith('https://a.example', 0, 'auxiliary')
  })

  it('tells the user to sign back in to switch the apps off, and offers no button', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'live')
    expect(await gate(client({ primary: null }), 'auxiliary')).toEqual({
      kind: 'blocked',
      message:
        'Before you move, switch off a.example and get back what is in it. Your new account won’t be able to. Sign back in to this account, open Settings → App accounts, and do it there.',
      action: null,
    })
  })

  it('refuses, reading no row, when the aux key is not the account being moved from', async () => {
    m.apps = [app('https://a.example', CARD_A)]
    m.rows.set(CARD_A, 'off-empty')
    expect(await gate(client({ aux: key(201), primary: null }), 'auxiliary')).toEqual({
      kind: 'unreadable',
      message: 'The account you’re moving from is no longer loaded. Start again.',
      retryable: false,
    })
    expect(m.readRow).not.toHaveBeenCalled()
  })

  it('refuses when the aux codec finds another account loaded', async () => {
    m.auxiliaryStoreCodec.mockRejectedValueOnce(new AccountChangedError())
    expect(await gate(client({ primary: null }), 'auxiliary')).toMatchObject({
      kind: 'unreadable',
      retryable: false,
    })
  })
})
