import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  cards: [] as { origin: string; network: string; cardAddress: string }[],
  usdc: {} as Record<string, bigint | null>,
  listConnected: vi.fn(),
  readAccount: vi.fn(),
  connectCodecs: vi.fn(),
}))
vi.mock('./app-store', () => ({
  listConnected: (cred: string, codec: unknown) => m.listConnected(cred, codec),
}))
vi.mock('./chain', () => ({
  readAccount: (address: string, ids: unknown) => m.readAccount(address, ids),
}))
vi.mock('./connect-codecs', () => ({
  connectCodecs: (client: unknown, main: string) => m.connectCodecs(client, main),
}))
vi.mock('../algorand/escrow', () => ({ resolveUsdcAssetId: async () => 31566704n }))
vi.mock('../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 3628061142n }))

import { readOldAccountUsdc } from './old-account'

const ORIGIN = 'https://a.example'
const card = (cardAddress: string, over = {}) => ({
  origin: ORIGIN,
  network: 'mainnet',
  cardAddress,
  ...over,
})
const read = (credentialId: string | null = 'cred') =>
  readOldAccountUsdc({
    client: {} as never,
    credentialId,
    mainAddress: 'MAIN',
    network: 'mainnet',
    origin: ORIGIN,
  })

beforeEach(() => {
  vi.clearAllMocks()
  m.cards = []
  m.usdc = {}
  m.connectCodecs.mockReset().mockResolvedValue({ store: 'STORE' })
  m.listConnected.mockReset().mockImplementation(async () => ({ cards: m.cards, grants: [] }))
  m.readAccount.mockReset().mockImplementation(async (address: string) => ({
    usdc: m.usdc[address] ?? null,
  }))
})

describe('readOldAccountUsdc', () => {
  it('adds up what the site’s own accounts hold on this network', async () => {
    m.cards = [
      card('ONE'),
      card('TWO'),
      card('CLOSED'),
      card('OTHER-SITE', { origin: 'https://b.example' }),
      card('OTHER-NETWORK', { network: 'testnet' }),
    ]
    m.usdc = { ONE: 200_000n, TWO: 50_000n, 'OTHER-SITE': 1n, 'OTHER-NETWORK': 1n }
    expect(await read()).toBe(250_000n)
    expect(m.connectCodecs).toHaveBeenCalledWith({}, 'MAIN')
    expect(m.listConnected).toHaveBeenCalledWith('cred', 'STORE')
    expect(m.readAccount.mock.calls.map(([address]) => address)).toEqual(['ONE', 'TWO', 'CLOSED'])
  })

  it('is nothing with no record, or no credential to open the list with', async () => {
    expect(await read()).toBe(0n)
    m.cards = [card('ONE')]
    m.usdc = { ONE: 1n }
    expect(await read(null)).toBe(0n)
    expect(m.readAccount).not.toHaveBeenCalled()
  })

  // Only ever a mention: it must not stop an approval.
  it.each([
    ['the account can’t be read', () => m.readAccount.mockRejectedValue(new Error('offline'))],
    ['the list can’t be read', () => m.listConnected.mockRejectedValue(new Error('idb'))],
    ['the session is another account’s', () => m.connectCodecs.mockRejectedValue(new Error('x'))],
  ])('is nothing when %s', async (_name, fail) => {
    m.cards = [card('ONE')]
    m.usdc = { ONE: 1n }
    fail()
    expect(await read()).toBe(0n)
  })
})
