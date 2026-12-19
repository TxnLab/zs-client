/**
 * The tab's per-target-node exponential backoff: one `TargetBackoffStore`
 * from `@txnlab/zerosignal/routing` per rail (`perRail`). Module-level (per browser tab), never
 * persisted — a reload starts clean, exactly like a proxy restart.
 *
 * Record a failure only for weather the node is answerable for
 * (`DispatchFailure.strike` in state/conversation/dispatch-failure.ts, the
 * proxy's rule); a clean completion clears it. `resolveDispatchCandidates` demotes a backed-off node to the
 * tail, never dropping it.
 */

import { TargetBackoffStore } from '@txnlab/zerosignal/routing'

import { perRail } from '../rail/rail.ts'

export { TARGET_BACKOFF_BASE_MS, TARGET_BACKOFF_CAP_MS } from '@txnlab/zs-proto/steering'

const stores = perRail(() => new TargetBackoffStore(() => Date.now()))

/** The store itself, for the SDK Client, so both back off the same nodes. */
export function targetBackoffStore(): TargetBackoffStore {
  return stores.current()
}

/** See `TargetBackoffStore.recordTargetOutcome`. */
export function recordTargetOutcome(
  operatorId: number,
  nodeId: number,
  ok: boolean,
  now?: number,
): void {
  stores.current().recordTargetOutcome({ op: operatorId, node: nodeId }, ok, now)
}

/**
 * See `TargetBackoffStore.targetBackoffRemainingMs`.
 */
export function targetBackoffRemainingMs(
  operatorId: number,
  nodeId: number,
  now?: number,
  floorMs?: number,
): number {
  return stores.current().targetBackoffRemainingMs({ op: operatorId, node: nodeId }, now, floorMs)
}

/** See `TargetBackoffStore.targetBackedOff`. */
export function targetBackedOff(operatorId: number, nodeId: number, now?: number): boolean {
  return stores.current().targetBackedOff({ op: operatorId, node: nodeId }, now)
}

/** Test-only reset; production state is per-tab and only cleared on reload. */
export function __resetTargetBackoffForTests(): void {
  for (const s of stores.all()) s.clear()
}
