import { describe, expect, it } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../funding/convert'
import { deriveEmergencyReserveMicroUsdc } from '../funding/spendable'
import { checkUsdcOut, maxTargetUsdc } from './allowance'

// No price seen yet: the reserve is its fixed floor.
const RESERVE = FIXED_MIN_USDC_RESERVE_MICROUSDC
const base = { algoUsdPrice: null, swapUsdc: 0n }

describe('checkUsdcOut', () => {
  it('lets the account spend down to its reserve, and not into it', () => {
    const mainUsdc = RESERVE + 250_000n
    expect(checkUsdcOut({ ...base, mainUsdc, usdcToCard: 250_000n })).toBe('ok')
    expect(checkUsdcOut({ ...base, mainUsdc, usdcToCard: 250_001n })).toBe('over-max')
  })

  it('counts the swap’s USDC against the same limit', () => {
    const mainUsdc = RESERVE + 250_000n
    expect(checkUsdcOut({ ...base, mainUsdc, swapUsdc: 150_000n, usdcToCard: 100_000n })).toBe('ok')
    expect(checkUsdcOut({ ...base, mainUsdc, swapUsdc: 150_000n, usdcToCard: 100_001n })).toBe(
      'over-max',
    )
  })

  it.each([
    ['not opted in', null],
    ['holding nothing', 0n],
    ['holding less than its reserve', RESERVE - 1n],
    ['holding exactly its reserve', RESERVE],
  ])('says the account has no USDC for a card when it is %s', (_name, mainUsdc) => {
    expect(checkUsdcOut({ ...base, mainUsdc, usdcToCard: 1n })).toBe('no-usdc')
  })

  // The swap alone takes everything spendable: nothing is left to give, and
  // "lower the amount" would be advice with no amount that works.
  it('says no USDC when the swap leaves nothing for the card', () => {
    const mainUsdc = RESERVE + 150_000n
    expect(checkUsdcOut({ ...base, mainUsdc, swapUsdc: 150_000n, usdcToCard: 1n })).toBe('no-usdc')
    expect(checkUsdcOut({ ...base, mainUsdc, swapUsdc: 150_001n, usdcToCard: 0n })).toBe('no-usdc')
    expect(checkUsdcOut({ ...base, mainUsdc, swapUsdc: 149_999n, usdcToCard: 1n })).toBe('ok')
  })

  it('allows a swap that takes exactly what the account can spend, with nothing sent', () => {
    const mainUsdc = RESERVE + 150_000n
    expect(checkUsdcOut({ ...base, mainUsdc, swapUsdc: 150_000n, usdcToCard: 0n })).toBe('ok')
  })

  // A reconnect that sends nothing must not be refused for an empty account.
  it('asks nothing of the account when nothing leaves it', () => {
    expect(checkUsdcOut({ ...base, mainUsdc: null, usdcToCard: 0n })).toBe('ok')
    expect(checkUsdcOut({ ...base, mainUsdc: 0n, usdcToCard: 0n })).toBe('ok')
  })

  it('holds back the larger reserve a higher ALGO price calls for', () => {
    const price = 2
    const reserve = deriveEmergencyReserveMicroUsdc(price)
    expect(reserve).toBeGreaterThan(RESERVE)
    const mainUsdc = reserve + 10n
    expect(checkUsdcOut({ mainUsdc, usdcToCard: 10n, swapUsdc: 0n, algoUsdPrice: price })).toBe(
      'ok',
    )
    expect(checkUsdcOut({ mainUsdc, usdcToCard: 11n, swapUsdc: 0n, algoUsdPrice: price })).toBe(
      'over-max',
    )
  })
})

describe('maxTargetUsdc', () => {
  it('is what the card holds plus what the account can spend', () => {
    expect(maxTargetUsdc({ ...base, mainUsdc: RESERVE + 250_000n, cardUsdc: 40_000n })).toBe(
      290_000n,
    )
  })

  it('takes the swap’s USDC off first', () => {
    expect(
      maxTargetUsdc({ ...base, mainUsdc: RESERVE + 250_000n, cardUsdc: 0n, swapUsdc: 150_000n }),
    ).toBe(100_000n)
  })

  it('is what the card already holds when the account has nothing to add', () => {
    expect(maxTargetUsdc({ ...base, mainUsdc: null, cardUsdc: 40_000n })).toBe(40_000n)
    expect(maxTargetUsdc({ ...base, mainUsdc: RESERVE, cardUsdc: 40_000n })).toBe(40_000n)
    expect(
      maxTargetUsdc({ ...base, mainUsdc: RESERVE + 10n, cardUsdc: 40_000n, swapUsdc: 11n }),
    ).toBe(40_000n)
  })

  // The two must agree, or the page would offer an amount Approve refuses.
  it('names exactly the target checkUsdcOut accepts', () => {
    const args = { ...base, mainUsdc: RESERVE + 250_000n, swapUsdc: 150_000n }
    const max = maxTargetUsdc({ ...args, cardUsdc: 40_000n })
    expect(checkUsdcOut({ ...args, usdcToCard: max - 40_000n })).toBe('ok')
    expect(checkUsdcOut({ ...args, usdcToCard: max - 40_000n + 1n })).toBe('over-max')
  })
})
