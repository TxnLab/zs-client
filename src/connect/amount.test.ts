import { describe, expect, it } from 'vitest'

import {
  formatAlgoCeil,
  formatUsdCeil,
  formatUsdDown,
  formatUsdExact,
  parseUsdAmount,
} from './amount'

describe('formatUsdDown', () => {
  it.each([
    [3_211_755n, '3.21'],
    [1_000_000n, '1.00'],
    [1_009_999n, '1.00'],
    [999_999n, '0.999'],
    [500_000n, '0.50'],
    [123_456n, '0.123'],
    [104_000n, '0.104'],
    [10_000n, '0.01'],
    [10_599n, '0.0105'],
    [4_567n, '0.00456'],
    [1n, '0.000001'],
    [0n, '0.00'],
  ])('writes %i base units as %s, never rounding up', (units, text) => {
    expect(formatUsdDown(units)).toBe(text)
  })

  // A maximum written high would offer an amount Approve then refuses.
  it('never writes more than it was given', () => {
    for (const units of [1n, 9n, 99n, 999n, 9_999n, 99_999n, 999_999n, 1_999_999n, 12_345_678n]) {
      expect(parseUsdAmount(formatUsdDown(units))).toBeLessThanOrEqual(units)
    }
  })
})

describe('parseUsdAmount', () => {
  it.each([
    ['0.25', 250_000n],
    ['5', 5_000_000n],
    ['5.', 5_000_000n],
    ['5.5', 5_500_000n],
    ['.5', 500_000n],
    ['0', 0n],
    ['0.000001', 1n],
    ['$1.50', 1_500_000n],
    [' 2 ', 2_000_000n],
    ['9999999.999999', 9_999_999_999_999n],
    ['007', 7_000_000n],
  ])('reads %j as %s base units', (input, units) => {
    expect(parseUsdAmount(input)).toBe(units)
  })

  it.each([
    [''],
    ['.'],
    ['abc'],
    ['-1'],
    ['+1'],
    ['1e3'],
    ['1,000'],
    ['1.2.3'],
    ['0.0000001'],
    ['10000000'],
    ['$'],
    ['1 000'],
    ['0x10'],
  ])('reads %j as no amount', (input) => {
    expect(parseUsdAmount(input)).toBeNull()
  })
})

describe('formatUsdExact', () => {
  it.each([
    [250_000n, '0.25'],
    [5_000_000n, '5.00'],
    [1_500_000n, '1.50'],
    [123_456n, '0.123456'],
    [120_000n, '0.12'],
    [123_000n, '0.123'],
    [0n, '0.00'],
    [1n, '0.000001'],
    [1_000_000_000n, '1000.00'],
  ])('writes %s as %j', (units, text) => {
    expect(formatUsdExact(units)).toBe(text)
  })

  // What the field is pre-filled with must read back as the same amount.
  it('round-trips through the parser', () => {
    for (const units of [0n, 1n, 9_999n, 10_000n, 123_456n, 250_000n, 7_000_001n]) {
      expect(parseUsdAmount(formatUsdExact(units))).toBe(units)
    }
  })
})

describe('formatUsdCeil', () => {
  it.each([
    [0n, '0.00'],
    [1n, '0.01'],
    [10_000n, '0.01'],
    [10_001n, '0.02'],
    [152_255n, '0.16'],
    [150_000n, '0.15'],
    [999_999n, '1.00'],
    [12_340_000n, '12.34'],
  ])('rounds %s up to %j', (units, text) => {
    expect(formatUsdCeil(units)).toBe(text)
  })
})

describe('formatAlgoCeil', () => {
  it.each([
    [0n, '0.000'],
    [1n, '0.001'],
    [1_000n, '0.001'],
    [1_001n, '0.002'],
    [2_000n, '0.002'],
    [739_000n, '0.739'],
    [739_100n, '0.740'],
    [999_001n, '1.000'],
    [12_345_678n, '12.346'],
  ])('rounds %s µALGO up to %j', (micro, text) => {
    expect(formatAlgoCeil(micro)).toBe(text)
  })
})
