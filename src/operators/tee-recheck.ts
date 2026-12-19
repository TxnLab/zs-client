/**
 * A connector turn's re-check of one node's TEE evidence, for when the catalog
 * holds no verdict for the node's current key: after a reload, a key rotation,
 * or a cycle that didn't reach it. The registry publishes a new verdict only
 * once a cycle, a minute apart, so a turn that waited for one would refuse a
 * node about to qualify. It asks the registry to probe that node now instead,
 * the probe the SDK's own ephemeral self-heal makes, and judges the verdict that
 * probe reached against the key it brought.
 */

import type { Operator } from '@txnlab/zerosignal'

import type { CatalogRow } from './catalog.ts'
import { catalogRowOf } from './catalog-rows.ts'
import { discoveryRegistry, discoveryState } from './discovery.ts'
import { connectorVerdictForNode, type ConnectorVerdict } from './tee-attestation.ts'

export interface RecheckedVerdict {
  verdict: ConnectorVerdict
  /** The node as the re-check found it, for readers that judge its key. */
  row: CatalogRow
  /** The key the verdict is about. */
  recipient: string
}

/**
 * Re-probes the node within `timeoutMs`. Undefined when there is nothing new to
 * judge: the node isn't in the registry's snapshot, the probe didn't reach it,
 * or it brought no usable key. The registry hands a probe that failed, timed
 * out or was cancelled back as the node it was given, so only an answer the
 * probe got (it moves `reachableAsOf`) counts.
 */
export async function recheckConnectorVerdict(
  node: { operatorId: bigint; nodeId: bigint },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RecheckedVerdict | undefined> {
  const op = discoveryState().snapshot?.operators.find(
    (o) => BigInt(o.id) === node.operatorId && BigInt(o.nodeId) === node.nodeId,
  )
  if (op === undefined || signal?.aborted) return undefined
  const ctl = new AbortController()
  const abort = () => ctl.abort()
  const timer = setTimeout(abort, timeoutMs)
  signal?.addEventListener('abort', abort, { once: true })
  let fresh: Operator | null
  try {
    fresh = await discoveryRegistry.reprobeEphemeral(op, ctl.signal)
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
  if (fresh === null || fresh.reachableAsOf === op.reachableAsOf) return undefined
  const row = catalogRowOf(fresh, Date.now())
  const recipient = row.ephemeralRecipient
  if (recipient === undefined) return undefined
  return { verdict: connectorVerdictForNode([row], { ...node, recipient }), row, recipient }
}
