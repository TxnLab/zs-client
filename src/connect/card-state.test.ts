import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { cardFundable, classifyCard } from './card-state'
import type { AccountSnapshot } from './chain'

const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))

function card(over: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    address: CARD,
    balance: 481_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: 0n,
    escrowOptedIn: true,
    round: 9n,
    ...over,
  }
}

describe('classifyCard', () => {
  it('is empty for an account that holds nothing', () => {
    expect(classifyCard(card({ balance: 0n, minBalance: 100_000n, usdc: null }), MAIN)).toBe(
      'empty',
    )
  })

  it('is live for an account that holds anything at all', () => {
    expect(classifyCard(card({ balance: 1n }), MAIN)).toBe('live')
  })

  it('is killed when rekeyed to the user’s own account', () => {
    expect(classifyCard(card({ authAddress: MAIN }), MAIN)).toBe('killed')
  })

  it('is foreign when rekeyed anywhere else', () => {
    expect(classifyCard(card({ authAddress: OTHER }), MAIN)).toBe('foreign')
  })

  it('reads an auth address naming the card itself as no rekey', () => {
    expect(classifyCard(card({ authAddress: CARD }), MAIN)).toBe('live')
  })

  // The rekey is what decides, whatever the account holds.
  it('is never empty or live once rekeyed', () => {
    expect(classifyCard(card({ balance: 0n, authAddress: OTHER }), MAIN)).toBe('foreign')
    expect(classifyCard(card({ balance: 0n, authAddress: MAIN }), MAIN)).toBe('killed')
  })
})

describe('cardFundable', () => {
  it.each([
    ['empty', true],
    ['live', true],
    ['killed', false],
    ['foreign', false],
  ] as const)('%s → %s', (cardClass, fundable) => {
    expect(cardFundable(cardClass)).toBe(fundable)
  })
})
