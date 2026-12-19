/**
 * The tab's relay reputation: one `RelayReputationStore` per rail (`perRail`)
 * from `@txnlab/zerosignal/routing`, which mirrors the proxy's store and holds the
 * reasoning. Module-level (per browser tab), never persisted — a reload starts
 * clean, exactly like a proxy restart.
 *
 * "Was the target independently reachable" is the discovery source's memory of
 * the node's last probe (`recallReachable`), as Go's store reads its chain
 * source's, keyed by (operator id, node id). Never probed is false, which
 * credits the relay. `discovery.ts` hands the store each source it builds.
 */

import type { NodeRef } from '@txnlab/zerosignal'
import type { EphemeralStalenessSink } from '@txnlab/zerosignal/catalog'
import {
  type RelayAction,
  type RelayHop,
  RelayReputationStore,
  recordRelayHopAction,
} from '@txnlab/zerosignal/routing'

import { perRail } from '../rail/rail.ts'

let recallReachable: (target: NodeRef) => boolean = () => false

/** Where the store reads a target's last probe outcome; see the header. */
export function setTargetReachability(recall: (target: NodeRef) => boolean): void {
  recallReachable = recall
}

export {
  RELAY_DOWNRANK_THRESHOLD,
  RELAY_REPUTATION_COOLDOWN_MS,
  RELAY_TIMEOUT_COOLDOWN_MS,
  RELAY_TIMEOUT_DOWNRANK_THRESHOLD,
  isForwardTimeoutStatus,
} from '@txnlab/zs-proto/steering'

const stores = perRail(
  () =>
    new RelayReputationStore({
      // Late-bound so the tests' fake timers reach it.
      clock: () => Date.now(),
      targetReachable: (target) => recallReachable(target),
    }),
)

/** The store itself, for the SDK Client, so both charge one tab's relays. */
export function relayReputationStore(): RelayReputationStore {
  return stores.current()
}

/** See `RelayReputationStore.recordRelayOutcome`. */
export function recordRelayOutcome(relayId: number, relayNodeId: number, ok: boolean): void {
  stores.current().recordRelayOutcome({ op: relayId, node: relayNodeId }, ok)
}

/** See `RelayReputationStore.recordRelayUpstreamUnreachable`. */
export function recordRelayUpstreamUnreachable(
  relayId: number,
  relayNodeId: number,
  targetId: number,
  targetNodeId: number,
): void {
  stores
    .current()
    .recordRelayUpstreamUnreachable(
      { op: relayId, node: relayNodeId },
      { op: targetId, node: targetNodeId },
    )
}

/** See `RelayReputationStore.recordRelayForwardTimeout`. */
export function recordRelayForwardTimeout(
  relayId: number,
  relayNodeId: number,
  targetId: number,
  targetNodeId: number,
): void {
  stores
    .current()
    .recordRelayForwardTimeout(
      { op: relayId, node: relayNodeId },
      { op: targetId, node: targetNodeId },
    )
}

/** Records what a relayed forward earned its relay; see `relayHopAction`. */
export function recordRelayHop(hop: RelayHop, action: RelayAction): void {
  recordRelayHopAction(stores.current(), hop, action)
}

/** Where a verified ephemeral block's staleness lands; see `recordEphemeralStaleness`. */
export const ephemeralStalenessSink: EphemeralStalenessSink = {
  recordRelayStaleEphemeral: (relay) => stores.current().recordRelayStaleEphemeral(relay),
  recordRelayFreshEphemeral: (relay) => stores.current().recordRelayFreshEphemeral(relay),
}

/** See `RelayReputationStore.relayDownranked` — it ages evidence, so it is not a pure read. */
export function relayDownranked(relayId: number, relayNodeId: number): boolean {
  return stores.current().relayDownranked({ op: relayId, node: relayNodeId })
}

/** Test-only reset; production state is per-tab and only cleared on reload. */
export function __resetRelayReputationForTests(): void {
  for (const s of stores.all()) s.clear()
  recallReachable = () => false
}

/**
 * Test-only raw streak counts, without aging them, so a test can see that one
 * response charged the relay before any threshold is reached.
 */
export function __relayStreakCountsForTests(
  relayId: number,
  relayNodeId: number,
): { failures: number; timeouts: number; stale: number } {
  return stores.current().standing({ op: relayId, node: relayNodeId })
}
