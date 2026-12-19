import { beforeEach, expect, it } from 'vitest'

import { __resetExcludedNodesForTests, isNodeExcluded, markNodeExcluded } from './excluded-nodes.ts'
import {
  LATENCY_MIN_SAMPLES,
  __resetLatencyForTests,
  recordRelayedRtt,
  relayLatencyForTarget,
} from './latency-store.ts'
import {
  RELAY_DOWNRANK_THRESHOLD,
  __resetRelayReputationForTests,
  recordRelayOutcome,
  relayDownranked,
} from './relay-reputation.ts'
import {
  __resetTargetBackoffForTests,
  recordTargetOutcome,
  targetBackedOff,
} from './target-backoff.ts'
import { zsRoutingStores } from './zs-stores.ts'

beforeEach(() => {
  __resetExcludedNodesForTests()
  __resetLatencyForTests()
  __resetRelayReputationForTests()
  __resetTargetBackoffForTests()
})

const relay = { op: 1, node: 0 }
const target = { op: 2, node: 3 }

// What the client's own paths record, the SDK's dispatch must read, and the
// other way round: one tab, one set of routing signals.
it('shares each routing signal between the client and the SDK', () => {
  const s = zsRoutingStores()

  for (let i = 0; i < LATENCY_MIN_SAMPLES; i++) recordRelayedRtt(1, 0, 2, 3, 120)
  expect(s.relayLatency.relayLatencyForTarget(relay, target)).toBeDefined()
  for (let i = 0; i < LATENCY_MIN_SAMPLES; i++) {
    s.relayLatency.recordRelayedRtt(relay, { op: 4, node: 0 }, 80)
  }
  expect(relayLatencyForTarget(1, 0, 4, 0)).toBeDefined()

  for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayOutcome(1, 0, false)
  expect(s.relayReputation.relayDownranked(relay)).toBe(true)
  for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) {
    s.relayReputation.recordRelayOutcome({ op: 5, node: 0 }, false)
  }
  expect(relayDownranked(5, 0)).toBe(true)

  recordTargetOutcome(2, 3, false)
  expect(s.targetBackoff.targetBackedOff(target)).toBe(true)
  s.targetBackoff.recordTargetOutcome({ op: 6, node: 0 }, false)
  expect(targetBackedOff(6, 0)).toBe(true)

  markNodeExcluded(2, 3)
  expect(s.nodeExclusions.nodeExcluded(target)).toBe(true)
  s.nodeExclusions.excludeNode({ op: 7, node: 0 })
  expect(isNodeExcluded(7, 0)).toBe(true)
})
