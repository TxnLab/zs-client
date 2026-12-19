// The store's rules are tested in @txnlab/zerosignal. What is the client's own
// is where target reachability comes from — the recall discovery hands over
// (`setTargetReachability`), asked per node — so these pin that wiring.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { NodeRef } from '@txnlab/zerosignal'

import { __resetActiveOperatorBindingForTests, setRelayOperators } from './active-binding.ts'
import {
  RELAY_DOWNRANK_THRESHOLD,
  RELAY_TIMEOUT_DOWNRANK_THRESHOLD,
  __relayStreakCountsForTests,
  __resetRelayReputationForTests,
  recordRelayForwardTimeout,
  recordRelayOutcome,
  recordRelayUpstreamUnreachable,
  relayDownranked,
  setTargetReachability,
} from './relay-reputation.ts'

/** A recall that remembers exactly these (operator, node) pairs as reached. */
function reached(...nodes: Array<[number, number]>): (target: NodeRef) => boolean {
  const set = new Set(nodes.map(([op, node]) => `${op}:${node}`))
  return (t) => set.has(`${t.op}:${t.node}`)
}

describe('relay-reputation', () => {
  beforeEach(() => {
    __resetRelayReputationForTests()
    __resetActiveOperatorBindingForTests()
  })
  afterEach(() => {
    __resetRelayReputationForTests()
    __resetActiveOperatorBindingForTests()
  })

  it('charges relay_upstream_unreachable when the recall shows the target reachable', () => {
    setTargetReachability(reached([7, 0]))
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayUpstreamUnreachable(2, 0, 7, 0)
    expect(relayDownranked(2, 0)).toBe(true)
  })

  // The relay pool is empty while the privacy toggle is off, and the SDK
  // relays anyway; the verdict must not depend on it.
  it('reads the recall, not the relay pool, so it holds with privacy off', () => {
    setRelayOperators([])
    setTargetReachability(reached([7, 0]))
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayUpstreamUnreachable(2, 0, 7, 0)
    expect(relayDownranked(2, 0)).toBe(true)
  })

  it('credits it when the recall shows the target down or never probed', () => {
    setTargetReachability(reached([9, 0]))
    recordRelayOutcome(2, 0, false)
    recordRelayUpstreamUnreachable(2, 0, 7, 0)
    expect(__relayStreakCountsForTests(2, 0).failures).toBe(0)
    recordRelayOutcome(2, 0, false)
    recordRelayUpstreamUnreachable(2, 0, 8, 0)
    expect(__relayStreakCountsForTests(2, 0).failures).toBe(0)
  })

  // Before discovery has built a source there is nothing to corroborate a
  // target with, so the relay keeps the benefit of the doubt.
  it('credits the relay while no recall has been set', () => {
    recordRelayOutcome(2, 0, false)
    recordRelayUpstreamUnreachable(2, 0, 7, 0)
    expect(__relayStreakCountsForTests(2, 0).failures).toBe(0)
  })

  it('asks the recall about the target NODE, not its operator sibling', () => {
    const asked: NodeRef[] = []
    const recall = reached([7, 1])
    setTargetReachability((t) => {
      asked.push({ ...t })
      return recall(t)
    })
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayUpstreamUnreachable(2, 0, 7, 2)
    expect(relayDownranked(2, 0)).toBe(false)
    expect(asked).toContainEqual({ op: 7, node: 2 })
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayUpstreamUnreachable(2, 0, 7, 1)
    expect(relayDownranked(2, 0)).toBe(true)
  })

  // A rebuilt discovery hands over its own source's recall; the store must
  // read the latest, or a rebuild leaves it answering from a stopped source.
  it('reads the most recently set recall', () => {
    setTargetReachability(reached())
    setTargetReachability(reached([7, 0]))
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayUpstreamUnreachable(2, 0, 7, 0)
    expect(relayDownranked(2, 0)).toBe(true)
  })

  it('charges a forward timeout only when the recall corroborates the target', () => {
    setTargetReachability(reached([7, 0]))
    recordRelayForwardTimeout(2, 0, 8, 0)
    expect(__relayStreakCountsForTests(2, 0).timeouts).toBe(0)
    for (let i = 0; i < RELAY_TIMEOUT_DOWNRANK_THRESHOLD; i++) recordRelayForwardTimeout(2, 0, 7, 0)
    expect(relayDownranked(2, 0)).toBe(true)
  })

  it('__resetRelayReputationForTests clears all streaks and the recall', () => {
    for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayOutcome(2, 0, false)
    setTargetReachability(reached([7, 0]))
    __resetRelayReputationForTests()
    expect(relayDownranked(2, 0)).toBe(false)
    recordRelayOutcome(2, 0, false)
    recordRelayUpstreamUnreachable(2, 0, 7, 0)
    expect(__relayStreakCountsForTests(2, 0).failures).toBe(0)
  })
})
