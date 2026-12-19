/**
 * The tab's observed network latency: one `RelayLatencyStore` from
 * `@txnlab/zerosignal/routing` per rail (`perRail`), fed by successful reserve and details round
 * trips. Module-level (per browser tab), never persisted; it warms back up
 * within about one probe cycle after a reload.
 */

import { defaults } from '@txnlab/zerosignal'
import { RelayLatencyStore, type LatencyStat } from '@txnlab/zerosignal/routing'

import { perRail } from '../rail/rail.ts'

export {
  LATENCY_EWMA_ALPHA,
  LATENCY_MIN_SAMPLES,
  LATENCY_STALE_MS,
  type LatencyStat,
} from '@txnlab/zerosignal/routing'

const stores = perRail(
  () =>
    new RelayLatencyStore({
      clock: () => Date.now(),
      maxEntries: defaults.discovery.latencyStateMax,
    }),
)

/** The store itself, for the SDK Client, so both route on one tab's samples. */
export function relayLatencyStore(): RelayLatencyStore {
  return stores.current()
}

/** A relayed round trip through `(relayId, relayNodeId)` to `(targetId, targetNodeId)`. */
export function recordRelayedRtt(
  relayId: number,
  relayNodeId: number,
  targetId: number,
  targetNodeId: number,
  ms: number,
  now?: number,
): void {
  stores
    .current()
    .recordRelayedRtt(
      { op: relayId, node: relayNodeId },
      { op: targetId, node: targetNodeId },
      ms,
      now,
    )
}

/** A direct (privacy-off) round trip to `(targetId, targetNodeId)`. */
export function recordDirectRtt(
  targetId: number,
  targetNodeId: number,
  ms: number,
  now?: number,
): void {
  stores.current().recordDirectRtt({ op: targetId, node: targetNodeId }, ms, now)
}

/** See `RelayLatencyStore.relayLatencyForTarget`. */
export function relayLatencyForTarget(
  relayId: number,
  relayNodeId: number,
  targetId: number,
  targetNodeId: number,
  now?: number,
): number | undefined {
  return stores
    .current()
    .relayLatencyForTarget(
      { op: relayId, node: relayNodeId },
      { op: targetId, node: targetNodeId },
      now,
    )
}

/** See `RelayLatencyStore.targetLatency`. */
export function targetLatencyStat(
  targetId: number,
  targetNodeId: number,
  now?: number,
): LatencyStat | undefined {
  return stores.current().targetLatency({ op: targetId, node: targetNodeId }, now)
}

/** Test-only reset; production state is per-tab and only cleared on reload. */
export function __resetLatencyForTests(): void {
  for (const s of stores.all()) s.clear()
}
