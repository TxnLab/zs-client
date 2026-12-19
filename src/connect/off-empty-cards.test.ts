import { describe, expect, it, vi } from 'vitest'

import { noteCardRead, readOffEmptyCards, type OffEmptyCardStorage } from './off-empty-cards'
import type { RevokeRowState } from './revoke-plan'

const CARD_A = 'CARDA'
const CARD_B = 'CARDB'
const KEY = 'zs-connect-off-empty-cards:mainnet:MAIN'

function fakeStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial))
  const storage = {
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void items.set(key, value)),
  } satisfies OffEmptyCardStorage
  return { items, storage }
}
const cards = (storage: OffEmptyCardStorage | null, network = 'mainnet' as const, main = 'MAIN') =>
  [...readOffEmptyCards(network, main, storage)].sort()

describe('the cards this device last read as switched off and empty', () => {
  it('remembers nothing to begin with', () => {
    expect(cards(fakeStorage().storage)).toEqual([])
  })

  it('remembers a card read as off-empty, under the network and the account', () => {
    const { items, storage } = fakeStorage()
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    expect(cards(storage)).toEqual([CARD_A])
    // The key is the dead-code check's marker (scripts/check-connect-dce.mjs).
    expect([...items.keys()]).toEqual([KEY])
    expect([...readOffEmptyCards('testnet', 'MAIN', storage)]).toEqual([])
    expect([...readOffEmptyCards('mainnet', 'OTHER', storage)]).toEqual([])
  })

  // `hidden` is empty too, but not switched off: an approval can fund that
  // card again, and a row left out for it could have the user's money behind it.
  const others: RevokeRowState[] = [
    'hidden',
    'live',
    'foreign',
    'held',
    'finishing-ready',
    'finishing-waiting',
    'exposed',
    'off-leftover',
  ]
  it.each(others)('does not remember a card read as %s', (state) => {
    const { storage } = fakeStorage()
    noteCardRead('mainnet', 'MAIN', CARD_A, state, storage)
    expect(cards(storage)).toEqual([])
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it.each(others)('forgets a card read as %s, and only that card', (state) => {
    const { storage } = fakeStorage()
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty', storage)
    noteCardRead('mainnet', 'MAIN', CARD_A, state, storage)
    expect(cards(storage)).toEqual([CARD_B])
  })

  it('keeps the cards already there when another joins', () => {
    const { storage } = fakeStorage()
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty', storage)
    expect(cards(storage)).toEqual([CARD_A, CARD_B])
  })

  it('writes nothing when the read says what the list already says', () => {
    const { storage } = fakeStorage()
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    expect(storage.setItem).toHaveBeenCalledTimes(1)
  })

  it('goes by what is stored at the write, which another tab may have changed', () => {
    const { items, storage } = fakeStorage()
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    items.set(KEY, JSON.stringify([CARD_B]))
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    expect(cards(storage)).toEqual([CARD_A, CARD_B])
  })

  it.each([
    ['not JSON', 'CARDA CARDB'],
    ['an object', '{"CARDA":true}'],
    ['a string', '"CARDA"'],
    ['null', 'null'],
    ['an array holding something that is no address', '["CARDA",7]'],
  ])('reads %s as nothing remembered', (_what, raw) => {
    expect(cards(fakeStorage({ [KEY]: raw }).storage)).toEqual([])
  })

  it('starts the list again over a value it cannot read', () => {
    const { storage } = fakeStorage({ [KEY]: '["CARDB",7]' })
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', storage)
    expect(cards(storage)).toEqual([CARD_A])
  })

  it('remembers nothing without storage', () => {
    expect(() => noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', null)).not.toThrow()
    expect(cards(null)).toEqual([])
  })

  it('remembers nothing when storage refuses', () => {
    const refuses: OffEmptyCardStorage = {
      getItem: () => {
        throw new Error('refused')
      },
      setItem: () => {
        throw new Error('refused')
      },
    }
    expect(() => noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', refuses)).not.toThrow()
    expect(cards(refuses)).toEqual([])
    const readOnly: OffEmptyCardStorage = { getItem: () => null, setItem: refuses.setItem }
    expect(() => noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty', readOnly)).not.toThrow()
  })
})
