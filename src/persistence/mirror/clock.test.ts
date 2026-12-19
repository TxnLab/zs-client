import { describe, expect, it } from 'vitest'

import { HLC_ZERO, compareStamps, formatStamp, observe, parseStamp, tick } from './clock'

const DEV_A = 'aaaa1111'
const DEV_B = 'bbbb2222'

describe('mirror/clock — encoding', () => {
  it('round-trips through format and parse', () => {
    const stamp = formatStamp({ ms: 1_755_000_000_000, counter: 3 }, DEV_A)
    expect(parseStamp(stamp)).toEqual({ ms: 1_755_000_000_000, counter: 3, deviceId: DEV_A })
  })

  it('orders lexicographically by (ms, counter) so a plain string compare is the total order', () => {
    const older = formatStamp({ ms: 999, counter: 999_999 }, DEV_B)
    const newer = formatStamp({ ms: 1000, counter: 0 }, DEV_A)
    // The fixed-width padding is what makes this hold: unpadded, "999" would
    // sort above "1000" and every merge keyed on it would be wrong.
    expect(compareStamps(older, newer)).toBeLessThan(0)
    expect([newer, older].sort()).toEqual([older, newer])
  })

  it('breaks an exact (ms, counter) tie by deviceId, identically on any device', () => {
    const a = formatStamp({ ms: 5, counter: 1 }, DEV_A)
    const b = formatStamp({ ms: 5, counter: 1 }, DEV_B)
    expect(compareStamps(a, b)).toBeLessThan(0)
  })

  it('rejects malformed stamps rather than coercing them', () => {
    expect(parseStamp('nope')).toBeNull()
    expect(parseStamp('123.456')).toBeNull()
    expect(parseStamp('12.000001.dev')).toBeNull() // ms not fixed-width
    expect(parseStamp(`${'0'.repeat(15)}.000001.`)).toBeNull() // empty deviceId
  })
})

describe('mirror/clock — monotonicity', () => {
  it('advances with the wall clock', () => {
    const first = tick(HLC_ZERO, 1000)
    expect(first).toEqual({ ms: 1000, counter: 0 })
    expect(tick(first, 1001)).toEqual({ ms: 1001, counter: 0 })
  })

  it('advances the counter when the wall clock has not moved', () => {
    const a = tick(HLC_ZERO, 1000)
    const b = tick(a, 1000)
    expect(b).toEqual({ ms: 1000, counter: 1 })
    expect(compareStamps(formatStamp(b, DEV_A), formatStamp(a, DEV_A))).toBeGreaterThan(0)
  })

  it('never regresses when the wall clock steps backwards', () => {
    // NTP correction, a resumed VM, a user fixing their timezone. Without
    // this guard, records written after the step would compare as older than
    // records written before it, and a device could fail to publish over its
    // own earlier copy.
    const before = tick(HLC_ZERO, 5000)
    const after = tick(before, 1000)
    expect(after.ms).toBe(5000)
    expect(compareStamps(formatStamp(after, DEV_A), formatStamp(before, DEV_A))).toBeGreaterThan(0)
  })

  it('borrows a millisecond rather than rolling the counter over', () => {
    const saturated = { ms: 42, counter: 999_999 }
    expect(tick(saturated, 42)).toEqual({ ms: 43, counter: 0 })
  })
})

describe('mirror/clock — observing peers', () => {
  it("carries a peer's newer time forward so a slow clock is not swallowed", () => {
    // The failure this prevents: device B's clock is minutes behind A's. If B
    // minted from its own wall clock alone, every stamp it produced would sit
    // below A's and B's edits would be permanently invisible rather than
    // merely losing a race.
    const slow = tick(HLC_ZERO, 1000)
    const fromFastPeer = formatStamp({ ms: 9_000_000, counter: 0 }, DEV_A)

    const observed = observe(slow, fromFastPeer)
    const next = tick(observed, 1001)

    expect(compareStamps(formatStamp(next, DEV_B), fromFastPeer)).toBeGreaterThan(0)
  })

  it('folds a peer’s higher counter within the SAME millisecond', () => {
    // Not a hypothetical: `runPushPass` mints from one cursor in a tight
    // loop, so a compaction re-persisting forty turns inside one millisecond
    // runs the counter to 39. A peer sitting at the same `ms` with a higher
    // counter must move our clock, or our next stamp lands *below* theirs and
    // the split republish that is required to dominate its parents is
    // stamped underneath them.
    const peer = formatStamp({ ms: 1000, counter: 5 }, DEV_A)

    const observed = observe({ ms: 1000, counter: 0 }, peer)
    expect(observed).toEqual({ ms: 1000, counter: 5 })

    const next = tick(observed, 1000)
    expect(compareStamps(formatStamp(next, DEV_B), peer)).toBeGreaterThan(0)
  })

  it('ignores a peer’s LOWER counter within the same millisecond', () => {
    expect(observe({ ms: 1000, counter: 7 }, formatStamp({ ms: 1000, counter: 2 }, DEV_A))).toEqual(
      {
        ms: 1000,
        counter: 7,
      },
    )
  })

  it('ignores an older peer stamp', () => {
    const state = tick(HLC_ZERO, 5000)
    expect(observe(state, formatStamp({ ms: 10, counter: 0 }, DEV_A))).toEqual(state)
  })

  it('ignores an unparseable peer stamp instead of throwing', () => {
    const state = tick(HLC_ZERO, 5000)
    expect(observe(state, 'garbage')).toEqual(state)
  })
})
