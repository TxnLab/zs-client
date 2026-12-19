/**
 * Full on-chain `OperatorRecord` reader — the analytics-surface counterpart
 * to `./operators.ts`'s narrow chat-path adapter. Both modules talk to the
 * same `BoxMap<uint64, OperatorRecord>` via the generated client's typed
 * box accessors; this one returns the entire decoded struct (reliability
 * counters, latency, revenue ring, etc.) for surfaces that need the
 * derivation inputs in `src/operators/analytics.ts`.
 *
 * Uncached by design — the narrow adapter caches per (appId, operatorId)
 * for the chat path's stale-key invariants; this reader stays uncached so
 * the analytics page can decide its own freshness policy via TanStack
 * Query's `staleTime` / `invalidateQueries`. A future consolidation onto
 * one cache is plausible but out of scope.
 */

import { getAlgorandClient } from './algod.ts'
import { getBoxMapBulk } from './box-map-bulk.ts'
import { resolveEscrowAppId } from './escrow-app-id.ts'
import {
  ZeroSignalEscrowClient,
  type NodeRecord,
  type OperatorRecord,
} from '@txnlab/zerosignal/escrow-client'

/** Re-export of the generated `OperatorRecord` under a name distinct from
 *  the narrow chat-path `OperatorRecord` in `./operators.ts`. */
export type OperatorContractRecord = OperatorRecord

/** Re-export of the generated per-node `NodeRecord` (the full struct: status,
 *  signing key, base URL, and the same reliability/latency/revenue/token
 *  metric set the operator box rolls up). */
export type NodeContractRecord = NodeRecord

export interface OperatorContractEntry {
  id: bigint
  record: OperatorContractRecord
}

export interface NodeContractEntry {
  operatorId: bigint
  nodeId: bigint
  record: NodeContractRecord
}

function getEscrowClient(): ZeroSignalEscrowClient {
  return new ZeroSignalEscrowClient({
    algorand: getAlgorandClient(),
    appId: resolveEscrowAppId(),
  })
}

// Loose match for algod's "box not found" condition. Mirrors the check in
// `./operators.ts` — `getApplicationBoxByName` surfaces a missing box as
// a thrown Error whose message embeds the upstream 404 and/or the literal
// phrase "box not found", and either is enough to distinguish a
// legitimately-missing operator from a transport failure.
function isBoxNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const msg = err.message.toLowerCase()
  return msg.includes('404') || msg.includes('box not found')
}

/**
 * Enumerate every currently-registered operator with the full
 * `OperatorRecord` struct attached. Returns id-ascending so the rendered
 * card order matches the chain's allocation order.
 */
export async function listOperatorContractRecords(): Promise<OperatorContractEntry[]> {
  const map = await getBoxMapBulk('operators')
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, record]) => ({ id, record }))
}

/**
 * Fetch a single operator's full record. Returns `null` when the box is
 * legitimately missing (operator unregistered or never registered);
 * propagates transport / decode errors.
 */
export async function getOperatorContractRecord(
  operatorId: bigint,
): Promise<OperatorContractRecord | null> {
  try {
    const rec = await getEscrowClient().state.box.operators.value(operatorId)
    return rec ?? null
  } catch (err) {
    if (isBoxNotFound(err)) return null
    throw err
  }
}

/**
 * Enumerate every registered node box with its full `NodeRecord` struct
 * attached, across all operators. `getBoxMapBulk('nodes')` decodes each box
 * name against the `NodeKey` struct, so the map key arrives already decoded as
 * `{ operatorId, nodeId }` — no raw-byte parsing here. Returned
 * (operatorId, nodeId)-ascending so a card's
 * node rows render in the chain's allocation order.
 *
 * Uncached, like `listOperatorContractRecords` — the analytics page owns its
 * own freshness policy via TanStack Query.
 */
export async function listNodeContractRecords(): Promise<NodeContractEntry[]> {
  const map = await getBoxMapBulk('nodes')
  return [...map.entries()]
    .map(([{ operatorId, nodeId }, record]) => ({ operatorId, nodeId, record }))
    .sort((a, b) =>
      a.operatorId !== b.operatorId
        ? a.operatorId < b.operatorId
          ? -1
          : 1
        : a.nodeId < b.nodeId
          ? -1
          : a.nodeId > b.nodeId
            ? 1
            : 0,
    )
}
