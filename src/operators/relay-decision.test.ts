import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Operator as SelectionOperator } from '@txnlab/zs-proto/selection'
import { PROTO_VERSION } from '@txnlab/zs-proto/wire'

import { ZsServerError } from '../stream/error-catalog.ts'
import { __resetActiveOperatorBindingForTests, setRelayOperators } from './active-binding.ts'
import {
  RELAY_DOWNRANK_THRESHOLD,
  __resetRelayReputationForTests,
  recordRelayOutcome,
} from './relay-reputation.ts'
import {
  relayHopForInferenceOrThrow,
  resolveRelayDecision,
  type RelayDecision,
} from './relay-decision.ts'
import { LATENCY_FLOOR_FRACTION, relayKey } from './relay-router.ts'
import { __resetLatencyForTests, recordRelayedRtt } from './latency-store.ts'

// Terse wrappers: most tests address an operator's lone node 0, so they pass a
// bare operator id and these adapt it to the (operatorId, nodeId) RelayTarget.
// The multi-node block below calls the real APIs directly.
const decide = (id: number, seed?: number, extra?: ReadonlySet<string>): RelayDecision =>
  resolveRelayDecision({ operatorId: id, nodeId: 0 }, seed, extra)
const hopOrThrow = (id: number | undefined) =>
  relayHopForInferenceOrThrow(id === undefined ? undefined : { operatorId: id, nodeId: 0 })

function downrank(relayId: number, nodeId = 0): void {
  for (let i = 0; i < RELAY_DOWNRANK_THRESHOLD; i++) recordRelayOutcome(relayId, nodeId, false)
}

function op(overrides: Partial<SelectionOperator> = {}): SelectionOperator {
  return {
    id: 1,
    node_id: 0,
    owner_addr: 'OWNER-1',
    base_url: 'https://op1.example',
    proto_version: PROTO_VERSION,
    reachable: true,
    tee_attested: false,
    models: [],
    model_capacities: {},
    builtin_tools: [],
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  __resetActiveOperatorBindingForTests()
  __resetRelayReputationForTests()
  __resetLatencyForTests()
})

// Integration: latency recorded in the store must actually steer
// resolveRelayDecision's relay pick (not just the SDK's weighted pick), and the
// floor must still keep the slow relay in rotation.
describe('resolveRelayDecision — latency weighting (end to end)', () => {
  it('biases toward the lower-latency relay while the floor keeps the slow one in rotation', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://r2.example' }),
      op({ id: 3, owner_addr: 'OWNER-3', base_url: 'https://r3.example' }),
    ])
    // Relay 2 is fast to target 1, relay 3 is far slower (pair latencies).
    recordRelayedRtt(2, 0, 1, 0, 40)
    recordRelayedRtt(3, 0, 1, 0, 4000)

    const counts = new Map<number, number>()
    const SWEEP = 400
    for (let i = 0; i < SWEEP; i++) {
      const seed = Math.floor((i / SWEEP) * 0x1_0000_0000)
      const d = decide(1, seed)
      if (d.mode === 'relay') counts.set(d.hop.relayId, (counts.get(d.hop.relayId) ?? 0) + 1)
    }
    const fast = counts.get(2) ?? 0
    const slow = counts.get(3) ?? 0
    // End-to-end bias: the fast relay clearly dominates (a no-latency control
    // would be ~50/50) …
    expect(fast).toBeGreaterThan(slow * 2)
    // … but the uniform-mixing floor keeps the slow relay in rotation (≥ ~FLOOR/n),
    // so no single relay profiles the whole session.
    expect(slow).toBeGreaterThanOrEqual(Math.floor((LATENCY_FLOOR_FRACTION / 2) * SWEEP) - 1)
  })
})

describe('resolveRelayDecision', () => {
  it('returns direct when privacy is off (default)', () => {
    setRelayOperators([op({ id: 1 }), op({ id: 2, owner_addr: 'OWNER-2' })])
    expect(decide(1, 0)).toEqual({ mode: 'direct' })
  })

  it('returns a relay hop when privacy is on and an eligible relay exists', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay.example' }),
    ])
    expect(decide(1, 0)).toEqual({
      mode: 'relay',
      hop: {
        baseUrl: 'https://relay.example',
        targetId: 1,
        targetNodeId: 0,
        relayId: 2,
        relayNodeId: 0,
        relayProtoVersion: PROTO_VERSION,
      },
    })
  })

  it('returns no-relay when privacy is on but no eligible relay exists', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    // Only the target is in the pool — no peer to relay through.
    setRelayOperators([op({ id: 1, owner_addr: 'OWNER-1' })])
    expect(decide(1, 0)).toEqual({ mode: 'no-relay' })
  })

  it('returns no-relay when the target is not in the pool', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([op({ id: 2, owner_addr: 'OWNER-2' })])
    expect(decide(99, 0)).toEqual({ mode: 'no-relay' })
  })

  it('skips an excluded relay and picks a different one', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example' }),
      op({ id: 3, owner_addr: 'OWNER-3', base_url: 'https://relay3.example' }),
    ])
    // Seed 0 picks the lowest-id relay (2) when nothing is excluded.
    expect(decide(1, 0)).toMatchObject({ mode: 'relay', hop: { relayId: 2 } })
    expect(decide(1, 0, new Set([relayKey(2, 0)]))).toMatchObject({
      mode: 'relay',
      hop: { relayId: 3 },
    })
  })

  // An exclusion is a relay this turn already found down, so it is never
  // relaxed to keep the privacy path open, unlike a downrank.
  it('hard-fails rather than fall back to an excluded relay', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example' }),
    ])
    expect(decide(1, 0, new Set([relayKey(2, 0)]))).toEqual({ mode: 'no-relay' })
  })
})

// Finding B: the relay must forward to the BOUND node, addressed by
// (operatorId, nodeId) — not the operator's first catalog row.
describe('resolveRelayDecision targets the bound node (operator/node split)', () => {
  it('stamps targetNodeId from the bound node, not the operator’s first node', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    // Operator 1 has two nodes; 1/2 is the bound (e.g. image-tool-capable) node.
    setRelayOperators([
      op({ id: 1, node_id: 1, owner_addr: 'OWNER-1', base_url: 'https://t1.example' }),
      op({ id: 1, node_id: 2, owner_addr: 'OWNER-1', base_url: 'https://t2.example' }),
      op({ id: 2, node_id: 0, owner_addr: 'OWNER-2', base_url: 'https://relay.example' }),
    ])
    const decision = resolveRelayDecision({ operatorId: 1, nodeId: 2 }, 0)
    expect(decision.mode).toBe('relay')
    // The relay is told to forward to node 1/2 (the bound node), NOT 1/1.
    expect(decision.mode === 'relay' && decision.hop.targetId).toBe(1)
    expect(decision.mode === 'relay' && decision.hop.targetNodeId).toBe(2)
  })

  it('hard-fails when the bound node is absent even though a sibling node is present', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, node_id: 1, owner_addr: 'OWNER-1', base_url: 'https://t1.example' }),
      op({ id: 2, node_id: 0, owner_addr: 'OWNER-2', base_url: 'https://relay.example' }),
    ])
    // Node 1/2 isn't in the pool — must not silently retarget the sibling 1/1.
    expect(resolveRelayDecision({ operatorId: 1, nodeId: 2 }, 0)).toEqual({ mode: 'no-relay' })
  })
})

describe('resolveRelayDecision soft-downrank (6c/7)', () => {
  it('deprioritizes a downranked relay in favor of a healthy peer', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example' }),
      op({ id: 3, owner_addr: 'OWNER-3', base_url: 'https://relay3.example' }),
    ])
    // Seed 0 would pick the lowest-id reachable relay (2). Downranking 2 drops
    // it to selectRelay's fallback tier, so the healthy peer 3 wins instead.
    downrank(2)
    const decision = decide(1, 0)
    expect(decision.mode).toBe('relay')
    expect(decision.mode === 'relay' && decision.hop.relayId).toBe(3)
  })

  it('still picks a downranked relay when it is the only candidate (soft, never hard-exclude — cold-start preserved)', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example' }),
    ])
    downrank(2) // the only eligible relay
    // The downrank only demotes it to the fallback tier; selectRelay falls back
    // to that tier when no preferred relay exists, so the privacy path holds.
    const decision = decide(1, 0)
    expect(decision.mode).toBe('relay')
    expect(decision.mode === 'relay' && decision.hop.relayId).toBe(2)
  })

  it('a reset (success) returns a downranked relay to the preferred tier', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example' }),
      op({ id: 3, owner_addr: 'OWNER-3', base_url: 'https://relay3.example' }),
    ])
    downrank(2)
    recordRelayOutcome(2, 0, true) // a single success clears the streak
    // Both 2 and 3 are preferred again; seed 0 picks the lowest id (2).
    const decision = decide(1, 0)
    expect(decision.mode === 'relay' && decision.hop.relayId).toBe(2)
  })
})

describe('resolveRelayDecision target reachability', () => {
  it('prefers a relay that is reachable as a target over one that is not', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example', reachable: false }),
      op({ id: 3, owner_addr: 'OWNER-3', base_url: 'https://relay3.example', reachable: true }),
    ])
    expect(decide(1, 0)).toMatchObject({ mode: 'relay', hop: { relayId: 3 } })
  })

  it('still relays through an unreachable peer when it is the only one', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay2.example', reachable: false }),
    ])
    expect(decide(1, 0)).toMatchObject({ mode: 'relay', hop: { relayId: 2 } })
  })
})

describe('relayHopForInferenceOrThrow', () => {
  it('returns null (direct) when privacy is off', () => {
    setRelayOperators([op({ id: 1 }), op({ id: 2, owner_addr: 'OWNER-2' })])
    expect(hopOrThrow(1)).toBeNull()
    // Direct even with an unknown / undefined target when privacy is off.
    expect(hopOrThrow(undefined)).toBeNull()
  })

  it('returns the relay hop when privacy is on and a relay exists', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([
      op({ id: 1, owner_addr: 'OWNER-1', base_url: 'https://target.example' }),
      op({ id: 2, owner_addr: 'OWNER-2', base_url: 'https://relay.example' }),
    ])
    expect(hopOrThrow(1)).toEqual({
      baseUrl: 'https://relay.example',
      targetId: 1,
      targetNodeId: 0,
      relayId: 2,
      relayNodeId: 0,
      relayProtoVersion: PROTO_VERSION,
    })
  })

  it('hard-fails with no_relay_available when privacy is on and no relay exists', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([op({ id: 1, owner_addr: 'OWNER-1' })])
    const err = (() => {
      try {
        hopOrThrow(1)
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(ZsServerError)
    expect((err as ZsServerError).code).toBe('no_relay_available')
    expect((err as ZsServerError).status).toBe(503)
  })

  it('hard-fails when privacy is on and the target id is undefined', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', 'true')
    setRelayOperators([op({ id: 2, owner_addr: 'OWNER-2' })])
    expect(() => hopOrThrow(undefined)).toThrow(ZsServerError)
  })
})
