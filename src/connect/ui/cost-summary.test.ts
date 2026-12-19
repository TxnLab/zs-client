import { describe, expect, it } from 'vitest'

import { swapCeilingUsdc, type FundingPrice } from '../fund'
import type { FundLeg } from '../fund-plan'
import { SWAP_FEE_ALLOWANCE_MICROALGOS, costSummary, keptAfterSwap } from './cost-summary'

// Only the fields the headline reads; the rest of a price plays no part.
function price(p: {
  usdcToCard?: bigint
  algoFromMain?: bigint
  payCard?: bigint
  swapUsdc?: bigint
  swapAlgo?: bigint
  algoChange?: bigint
}): FundingPrice {
  const legs: FundLeg[] = p.payCard !== undefined ? [{ kind: 'pay-card', amount: p.payCard }] : []
  return {
    plan: {
      legs,
      transactions: legs.length,
      fee: 0n,
      algoFromMain: p.algoFromMain ?? 0n,
      usdcFromMain: p.usdcToCard ?? 0n,
    },
    swapAlgo: p.swapAlgo ?? 0n,
    swapUsdc: p.swapUsdc ?? 0n,
    swapAlgoBought: 0n,
    usdcFromMain: (p.usdcToCard ?? 0n) + (p.swapUsdc ?? 0n),
    algoChange: p.algoChange ?? 0n,
    maxTargetUsdc: 0n,
    refusal: null,
  }
}

describe('costSummary, with no conversion', () => {
  it('gives the USDC and the setup deposit, and the deposit in dollars', () => {
    expect(
      costSummary(
        price({ usdcToCard: 1_000_000n, algoFromMain: 739_100n, payCard: 737_000n }),
        0.16,
      ),
    ).toEqual({ total: '$1.00 and 0.740 ALGO', note: '0.740 ALGO is about $0.12' })
  })

  it('rounds the ALGO up, never quoting the cost low', () => {
    expect(costSummary(price({ algoFromMain: 739_001n, payCard: 1n }), null).total).toBe(
      '0.740 ALGO',
    )
  })

  it('calls ALGO that sets nothing up network fees, and a fraction of a cent under $0.01', () => {
    expect(costSummary(price({ usdcToCard: 600_000n, algoFromMain: 2_000n }), 0.16)).toEqual({
      total: '$0.60 and 0.002 ALGO',
      note: '0.002 ALGO in network fees, under $0.01',
    })
  })

  // A group of the card's own legs carries main's fee on a zero payment to
  // the card: that pays for nothing, so it is fees, not a setup.
  it('calls a zero payment to the card network fees, not a setup', () => {
    expect(costSummary(price({ algoFromMain: 2_000n, payCard: 0n }), 0.16).note).toBe(
      '0.002 ALGO in network fees, under $0.01',
    )
  })

  it('gives a fee of exactly a cent as about $0.01, not under it', () => {
    expect(costSummary(price({ algoFromMain: 1_000_000n }), 0.01).note).toBe(
      '1.000 ALGO in network fees, about $0.01',
    )
  })

  it('gives fees worth a cent or more in dollars', () => {
    expect(costSummary(price({ algoFromMain: 100_000n }), 0.16).note).toBe(
      '0.100 ALGO in network fees, about $0.02',
    )
  })

  it('says no dollar figure when there is no price for ALGO', () => {
    expect(costSummary(price({ algoFromMain: 739_100n, payCard: 737_000n }), null).note).toBeNull()
    expect(costSummary(price({ algoFromMain: 2_000n }), null).note).toBe(
      '0.002 ALGO in network fees',
    )
  })

  it('gives the USDC alone, with no note, when no ALGO leaves', () => {
    expect(costSummary(price({ usdcToCard: 10_000n }), 0.16)).toEqual({
      total: '$0.01',
      note: null,
    })
  })
})

describe('costSummary, with a conversion', () => {
  // "At most" is approve()'s ceiling, not the estimate: a swap may cost up to
  // 5% more than shown and still be accepted.
  it('totals the USDC to the app and the dearest swap the approval accepts', () => {
    const p = price({
      usdcToCard: 1_000_000n,
      algoFromMain: 739_100n,
      swapUsdc: 240_000n,
      swapAlgo: 1_439_100n,
    })
    expect(swapCeilingUsdc(240_000n)).toBe(252_000n)
    expect(costSummary(p, 0.16)).toEqual({
      total: '$1.26',
      note: 'Includes about $0.24 converted to ALGO',
    })
  })

  it('rounds the USDC ceiling up to the cent', () => {
    // 1,000,000 + 1.05 × 100,001 = 1,105,001: a hair over $1.10.
    expect(
      costSummary(price({ usdcToCard: 1_000_000n, swapUsdc: 100_001n, swapAlgo: 1_000_000n }), null)
        .total,
    ).toBe('$1.11')
  })

  // The swap is held only to its unpadded amount, and may slip 1% under it;
  // its own fees come out of the account's ALGO too. 739,100 + 10,000 −
  // 99% of 539,100 (533,709) = 215,391.
  it('adds the most ALGO the account can end without, from the least the swap can buy', () => {
    expect(
      costSummary(
        price({
          usdcToCard: 250_000n,
          algoFromMain: 739_100n,
          swapUsdc: 111_055n,
          swapAlgo: 539_100n,
          // The estimate, which the headline must not use: 0.184 ALGO.
          algoChange: -183_827n,
        }),
        null,
      ).total,
    ).toBe('$0.37 and 0.216 ALGO')
  })

  it('allows the router its 1% slippage and the swap its fees', () => {
    expect(SWAP_FEE_ALLOWANCE_MICROALGOS).toBe(10_000n)
    // 1,000,000 + 10,000 − 990,000.
    expect(
      costSummary(price({ algoFromMain: 1_000_000n, swapUsdc: 1n, swapAlgo: 1_000_000n }), null)
        .total,
    ).toBe('$0.01 and 0.020 ALGO')
  })

  // 99% of 1,000,001 is 990,000.99: the least the swap delivers rounds down,
  // or the ceiling would come out a microALGO low.
  it('rounds the least the swap delivers down', () => {
    expect(
      costSummary(price({ algoFromMain: 980_001n, swapUsdc: 1n, swapAlgo: 1_000_001n }), null)
        .total,
    ).toBe('$0.01 and 0.001 ALGO')
  })

  it('adds ALGO from the first microALGO the account may end without, and not before', () => {
    // 99% of 760,000 is 752,400: exactly the group's ALGO and the fees.
    const at = (algoFromMain: bigint) =>
      costSummary(
        price({ usdcToCard: 250_000n, algoFromMain, swapUsdc: 111_055n, swapAlgo: 760_000n }),
        null,
      ).total
    expect(at(742_400n)).toBe('$0.37')
    expect(at(742_401n)).toBe('$0.37 and 0.001 ALGO')
  })
})

describe('keptAfterSwap', () => {
  it('says what of the conversion stays in the account', () => {
    expect(keptAfterSwap(price({ swapUsdc: 1n, algoChange: 740_000n }))).toBe(
      'about 0.74 ALGO of what is converted stays in your account',
    )
  })

  it('says nothing without a swap, or when the account ends with less ALGO', () => {
    expect(keptAfterSwap(price({ algoChange: 740_000n }))).toBeNull()
    expect(keptAfterSwap(price({ swapUsdc: 1n, algoChange: 0n }))).toBeNull()
    expect(keptAfterSwap(price({ swapUsdc: 1n, algoChange: -1n }))).toBeNull()
  })
})
