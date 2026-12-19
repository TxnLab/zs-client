import { describe, expect, it } from 'vitest'

import { boundedMapSet } from './bounded-map.ts'

describe('boundedMapSet', () => {
  it('caps the map size, evicting the oldest entries', () => {
    const m = new Map<string, number>()
    for (let i = 0; i < 100; i++) boundedMapSet(m, `k${i}`, i, 10)
    expect(m.size).toBe(10)
    expect(m.has('k99')).toBe(true) // newest survives
    expect(m.has('k89')).toBe(false) // evicted
  })

  it('re-setting a key moves it to newest so a bulk re-set keeps live entries', () => {
    const m = new Map<string, number>()
    for (let i = 0; i < 10; i++) boundedMapSet(m, `k${i}`, i, 10)
    // k0 is the oldest. Re-setting it moves it to newest; the next insert then
    // evicts the NEW oldest (k1), not the just-refreshed k0 — the property that
    // stops a bulk re-set from evicting an entry it just refreshed.
    boundedMapSet(m, 'k0', 999, 10)
    boundedMapSet(m, 'k10', 10, 10)
    expect(m.has('k0')).toBe(true)
    expect(m.get('k0')).toBe(999)
    expect(m.has('k1')).toBe(false)
    expect(m.size).toBe(10)
  })

  it('treats max <= 0 as unbounded', () => {
    const m = new Map<string, number>()
    for (let i = 0; i < 50; i++) boundedMapSet(m, `k${i}`, i, 0)
    expect(m.size).toBe(50)
  })
})
