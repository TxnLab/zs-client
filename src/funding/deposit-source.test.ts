import { describe, expect, it } from 'vitest'

import { resolveDepositSource, SUCCESS_NOTE } from './deposit-source'

describe('resolveDepositSource', () => {
  it('reads the card path off the lane alone', () => {
    expect(resolveDepositSource({ lane: 'card', sawConverting: false })).toBe('card')
    // A card purchase can deliver ALGO and therefore DOES convert, so the
    // latch is routinely true for it. The lane still wins: it is the more
    // specific fact, and it's the one the user recognises.
    expect(resolveDepositSource({ lane: 'card', sawConverting: true })).toBe('card')
  })

  it('separates an ALGO send from a direct USDC send inside the crypto lane', () => {
    expect(resolveDepositSource({ lane: 'crypto', sawConverting: true })).toBe('algo')
    expect(resolveDepositSource({ lane: 'crypto', sawConverting: false })).toBe('usdc')
  })

  it('defaults to usdc when no lane was entered and no swap was seen', () => {
    // Funds arrived while the user sat on the picker. Claiming a conversion
    // that didn't happen is the failure mode this whole module exists to stop.
    expect(resolveDepositSource({ lane: null, sawConverting: false })).toBe('usdc')
  })

  it('accounts for ALGO still stuck unconverted when USDC lands', () => {
    // The user rescued a stalled deposit by sending USDC. Two facts to carry:
    // the USDC is spendable, and the ALGO is still there, unconverted.
    expect(resolveDepositSource({ lane: 'crypto', sawConverting: false, algoPending: true })).toBe(
      'usdc-algo-pending',
    )
    // An observed conversion still wins — if a sweep completed, that's what
    // happened, whatever the availability state says now.
    expect(resolveDepositSource({ lane: 'crypto', sawConverting: true, algoPending: true })).toBe(
      'algo',
    )
    // The card lane is still resolved by lane alone.
    expect(resolveDepositSource({ lane: 'card', sawConverting: false, algoPending: true })).toBe(
      'card',
    )
  })

  it('tells the pending-ALGO note what it must and must not say', () => {
    const note = SUCCESS_NOTE['usdc-algo-pending']
    // Must NOT claim a swap: this case used to render the `algo` note, which
    // was simply false and hid that the ALGO was still unconverted.
    expect(note).not.toMatch(/swapped/)
    expect(note).toMatch(/safe/)
    expect(note).toMatch(/keep trying/)
  })

  it('never claims a conversion on the one path that converts nothing', () => {
    // A direct USDC send is the only arrival with no ALGO leg at all — every
    // other path (plain ALGO, card) really does convert, so this is the single
    // case whose copy must not describe one. Reached from the crypto lane or
    // from no lane at all.
    for (const lane of ['crypto', null] as const) {
      const note = SUCCESS_NOTE[resolveDepositSource({ lane, sawConverting: false })]
      expect(note).not.toMatch(/swapped/)
      expect(note).toContain('no conversion needed')
    }
  })
})
