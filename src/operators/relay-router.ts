/**
 * Single-hop relay routing (SPEC §3f) now lives in `@txnlab/zerosignal/routing`;
 * this module keeps the client's import path and its `relayKey` spelling.
 *
 * Dormant by default: `privacy-config.ts`'s `isPrivacyEnabled()` gates whether
 * a hop is ever computed, so with privacy off `applyRelay(null, …)` is a no-op
 * and requests go direct.
 */

import { nodeRefString } from '@txnlab/zerosignal'

export {
  LATENCY_FLOOR_FRACTION,
  LATENCY_WEIGHT_BIAS_MS,
  applyRelay,
  randomRelaySeed,
  selectRelayHopWeighted,
  type LatencyOf,
  type RelayApplication,
  type RelayHop,
} from '@txnlab/zerosignal/routing'

/**
 * The (operator id, node id) key the relay exclusion sets and the routing
 * stores share. A relay is a single node (operator/node split — see
 * AGENTS.md), so its verdict, streak and exclusion never collapse onto its
 * operator's other nodes. It must be the SDK's `nodeRefString`, since
 * `selectRelayHopWeighted` reads exclusions in that spelling.
 */
export function relayKey(operatorId: number, nodeId: number): string {
  return nodeRefString({ op: operatorId, node: nodeId })
}
