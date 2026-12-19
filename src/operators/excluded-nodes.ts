/**
 * The tab's proven-malicious nodes: one `NodeExclusionStore` from
 * `@txnlab/zerosignal/routing` per rail (`perRail`). Unlike every other routing signal it never
 * heals: the SDK marks a node here (through zs-stores.ts) only when its
 * settle-group check refuses the group that node built. Module-level (per
 * browser tab), never persisted — a fresh
 * session is the user's implicit choice to re-evaluate.
 */

import { NodeExclusionStore } from '@txnlab/zerosignal/routing'

import { perRail } from '../rail/rail.ts'

const stores = perRail(() => new NodeExclusionStore())

/** The store itself, for the SDK Client, so a node either one proves
 *  malicious is barred from both. */
export function nodeExclusionStore(): NodeExclusionStore {
  return stores.current()
}

/** Bar the node as a target and a relay for this tab's life. Only on proof of settle-group fraud. */
export function markNodeExcluded(operatorId: number, nodeId: number): void {
  stores.current().excludeNode({ op: operatorId, node: nodeId })
}

/** Whether the node was proven malicious; the consult side drops it outright. */
export function isNodeExcluded(operatorId: number, nodeId: number): boolean {
  return stores.current().nodeExcluded({ op: operatorId, node: nodeId })
}

/** Test-only reset; production state is per-tab and only cleared on reload. */
export function __resetExcludedNodesForTests(): void {
  for (const s of stores.all()) s.clear()
}
