// The per-tab wrappers over the SDK's routing stores. The stores' rules are
// tested in @txnlab/zerosignal; these pin what the wrappers add.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetLatencyForTests, recordDirectRtt, targetLatencyStat } from './latency-store.ts'
import {
  RELAY_DOWNRANK_THRESHOLD,
  RELAY_REPUTATION_COOLDOWN_MS,
  __resetRelayReputationForTests,
  recordRelayOutcome,
  relayDownranked,
} from './relay-reputation.ts'
import {
  TARGET_BACKOFF_BASE_MS,
  __resetTargetBackoffForTests,
  recordTargetOutcome,
  targetBackedOff,
  targetBackoffRemainingMs,
} from './target-backoff.ts'

// Each store must read the clock late (`() => Date.now()`), not capture
// `Date.now` at module load: a captured reference is the real clock from before
// vitest installs its fake timers, and every time-based test of the wiring would
// quietly run on wall time.
describe('routing stores read the faked clock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })
  afterEach(() => {
    vi.useRealTimers()
    __resetLatencyForTests()
    __resetRelayReputationForTests()
    __resetTargetBackoffForTests()
  })

  it('target backoff', () => {
    recordTargetOutcome(2, 0, false)
    expect(targetBackedOff(2, 0)).toBe(true)
    vi.setSystemTime(1_000_000 + TARGET_BACKOFF_BASE_MS)
    expect(targetBackedOff(2, 0)).toBe(false)
  })

  it('latency', () => {
    recordDirectRtt(9, 0, 50)
    expect(targetLatencyStat(9, 0)?.at).toBe(1_000_000)
  })

  it('relay reputation', () => {
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayOutcome(2, 0, false)
    vi.setSystemTime(1_000_000 + RELAY_REPUTATION_COOLDOWN_MS)
    expect(relayDownranked(2, 0)).toBe(false)
  })
})

// A caller's floor outlasts the store's own first window only if the wrapper
// hands it on; dropped there, the remaining time collapses to the base window.
it('target backoff passes floorMs through to the store', () => {
  const floorMs = 5 * 60_000
  recordTargetOutcome(2, 0, false, 0)
  expect(targetBackoffRemainingMs(2, 0, TARGET_BACKOFF_BASE_MS)).toBe(0)
  expect(targetBackoffRemainingMs(2, 0, TARGET_BACKOFF_BASE_MS, floorMs)).toBe(
    floorMs - TARGET_BACKOFF_BASE_MS,
  )
  __resetTargetBackoffForTests()
})
