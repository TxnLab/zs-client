// The latest catalog rows, mirrored for code outside React. A leaf module, so
// the routing stores can read a node's probe verdict without importing the
// dispatch path.

import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details.ts'
import type { CatalogRow } from './catalog.ts'

let catalogSnapshot: CatalogRow[] = []
const listeners = new Set<() => void>()

/** Mirror the latest catalog rows for the non-React dispatch path. Always the
 *  full set (one row per node), so failover can reach any peer. */
export function setCatalogSnapshot(rows: CatalogRow[]): void {
  if (rows === catalogSnapshot) return
  catalogSnapshot = rows
  for (const l of [...listeners]) l()
}

export function getCatalogSnapshot(): CatalogRow[] {
  return catalogSnapshot
}

function rowOf(operatorId: bigint, nodeId: bigint): CatalogRow | undefined {
  return catalogSnapshot.find((r) => r.operator.id === operatorId && r.operator.nodeId === nodeId)
}

/** One model as the node last advertised it, or null when the catalog has no
 *  such node or the node lists no such model. */
export function nodeModelInfo(operatorId: bigint, nodeId: bigint, model: string): ModelInfo | null {
  return rowOf(operatorId, nodeId)?.modelInfos.get(model) ?? null
}

/** The built-in tools the node last advertised; none when the catalog has no
 *  such node. */
export function nodeBuiltinTools(operatorId: bigint, nodeId: bigint): ZsBuiltinToolEntry[] {
  return rowOf(operatorId, nodeId)?.builtinTools ?? []
}

/** Calls fn after each change to the mirrored rows. */
export function subscribeCatalogSnapshot(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
