import { describe, expect, it } from 'vitest'

import { decideLowBalance } from './low-balance'

describe('decideLowBalance', () => {
  const estimate = 1_000_000n // $1.00 worst-case per turn

  it('gates below 1× the estimate', () => {
    expect(decideLowBalance({ spendable: 999_999n, estimatedMaxSpend: estimate })).toBe('gate')
    expect(decideLowBalance({ spendable: 0n, estimatedMaxSpend: estimate })).toBe('gate')
  })

  it('warns in the [1×, 5×) band', () => {
    expect(decideLowBalance({ spendable: estimate, estimatedMaxSpend: estimate })).toBe('warn')
    expect(decideLowBalance({ spendable: 4_999_999n, estimatedMaxSpend: estimate })).toBe('warn')
  })

  it('is ok at or above 5×', () => {
    expect(decideLowBalance({ spendable: 5_000_000n, estimatedMaxSpend: estimate })).toBe('ok')
    expect(decideLowBalance({ spendable: 10_000_000n, estimatedMaxSpend: estimate })).toBe('ok')
  })

  it('boundary: exactly 1× warns (not gates)', () => {
    expect(decideLowBalance({ spendable: estimate, estimatedMaxSpend: estimate })).toBe('warn')
  })

  it('boundary: exactly 5× is ok (not warn), one below is warn', () => {
    expect(decideLowBalance({ spendable: 5n * estimate, estimatedMaxSpend: estimate })).toBe('ok')
    expect(decideLowBalance({ spendable: 5n * estimate - 1n, estimatedMaxSpend: estimate })).toBe(
      'warn',
    )
  })

  it('no usable estimate → ok (nothing to gate against)', () => {
    expect(decideLowBalance({ spendable: 0n, estimatedMaxSpend: 0n })).toBe('ok')
    expect(decideLowBalance({ spendable: 5n, estimatedMaxSpend: -1n })).toBe('ok')
  })
})
