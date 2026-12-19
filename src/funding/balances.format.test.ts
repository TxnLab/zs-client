import { describe, expect, it } from 'vitest'

import { formatAlgoSignificant, formatDepositShortfall, formatUsdcShortfall } from './balances'

const ALGO = 1_000_000n // microalgos per ALGO
const MIN = 3n * ALGO

describe('formatAlgoSignificant', () => {
  it('forces at least one decimal for whole and ≥0.1 amounts', () => {
    expect(formatAlgoSignificant(2n * ALGO)).toBe('2.0')
    expect(formatAlgoSignificant(2_500_000n)).toBe('2.5')
    expect(formatAlgoSignificant(0n)).toBe('0.0')
  })

  it('widens precision for amounts too small to show at one decimal', () => {
    expect(formatAlgoSignificant(50_000n)).toBe('0.05') // 0.05
    expect(formatAlgoSignificant(4_000n)).toBe('0.004') // 0.004
    expect(formatAlgoSignificant(1n)).toBe('0.000001') // one microalgo
  })

  it('does not widen a large amount just because its tail has leading zeros', () => {
    // 2.000001 — the fractional first-significant digit is deep, but the value
    // itself is well above 0.1, so one decimal is enough.
    expect(formatAlgoSignificant(2_000_001n)).toBe('2.0')
  })
})

describe('formatDepositShortfall', () => {
  it('forces one decimal and sums to the minimum for whole amounts', () => {
    const { received, remaining, minimum } = formatDepositShortfall(2n * ALGO, MIN)
    expect(received).toBe('2.0')
    expect(remaining).toBe('1.0')
    expect(minimum).toBe('3')
  })

  it('rounds the remaining UP so following it always clears the floor', () => {
    // Received 2.34 → true shortfall 0.66; at one shared decimal the remaining
    // rounds up to 0.7 and received drops to its complement 2.3, summing to 3.
    const { received, remaining } = formatDepositShortfall(2_340_000n, MIN)
    expect(remaining).toBe('0.7')
    expect(received).toBe('2.3')
  })

  it('widens both sides to reveal a sub-0.1 shortfall, still summing to 3', () => {
    // Received 2.95 → shortfall 0.05: one decimal would hide it as "0.1"/"2.9".
    const { received, remaining } = formatDepositShortfall(2_950_000n, MIN)
    expect(received).toBe('2.95')
    expect(remaining).toBe('0.05')
  })

  it('keeps a tiny received amount from collapsing to zero', () => {
    // Received 0.05 → the widened precision shows it faithfully rather than "0".
    const { received, remaining } = formatDepositShortfall(50_000n, MIN)
    expect(received).toBe('0.05')
    expect(remaining).toBe('2.95')
  })
})

describe('formatUsdcShortfall', () => {
  it('renders an exact-cent gap without inflating it', () => {
    expect(formatUsdcShortfall(30_000n)).toBe('$0.03') // $0.07 against the $0.10 reserve
    expect(formatUsdcShortfall(100_000n)).toBe('$0.10') // nothing landed at all
  })

  it('rounds UP so sending exactly what it asks for clears the reserve', () => {
    // The USDC side of formatDepositShortfall's guarantee. A swap leaves an
    // arbitrary µUSDC balance, so truncating (what formatUsdcAmount does) would
    // routinely ask for a cent less than it takes.
    expect(formatUsdcShortfall(34_999n)).toBe('$0.04')
    expect(formatUsdcShortfall(1n)).toBe('$0.01')
  })

  it('never asks for nothing', () => {
    // The exact-reserve boundary: the true gap is 0 but spendable is still 0, so
    // "add $0.00 to unlock paid models" would be an instruction you can't follow.
    expect(formatUsdcShortfall(0n)).toBe('$0.01')
  })
})
