// The seal gate (seal-gate.ts) for an image edit in a chat that used
// connectors. The picture being edited can show what a connector returned: the
// model wrote the prompt it was made from after reading it. So the edit goes
// only where the chat's text may go.
//
// A generation needs no gate: its body is the text the user typed.

import type { SealGateDeps, SealTarget } from './seal-gate.ts'
import { connectorSealGate } from './seal-gate.ts'
import {
  CONNECTOR_VERDICT_WAIT_MS,
  getGuardSwitches,
  TAINTED_PENDING_COPY,
  TAINTED_REFUSAL_COPY,
} from './guardrails.ts'
import { getCatalogSnapshot } from '../operators/catalog-snapshot.ts'
import { connectorVerdictForNode, type ConnectorVerdict } from '../operators/tee-attestation.ts'
import { recheckConnectorVerdict } from '../operators/tee-recheck.ts'
import { ZsServerError } from '../stream/error-catalog.ts'

export interface ImageEditGate {
  admitNode: (op: SealTarget, signal?: AbortSignal) => Promise<boolean>
  /** What to tell the user if the SDK found no node because this gate refused them; null if it refused none. */
  refusal: () => ZsServerError | null
}

export function connectorImageEditGate(now: () => number = Date.now): ImageEditGate {
  let until: number | undefined
  let refused = false
  // Our gap rather than a judgement: a node that would pass in a moment makes
  // the whole edit worth retrying.
  let pending = false
  // The SDK asks about a node again when it goes round a busy network. A key
  // judged once isn't probed again, nor refused for the deadline having passed.
  const reached = new Map<string, ConnectorVerdict>()
  // A key no verdict covers is checked now, as a text turn's is
  // (stream/pipeline.ts), instead of waiting for a cycle: a node with no TEE
  // would never get a verdict, and one whose check failed would keep the
  // failure. An edit can't be pinned, so the SDK asks about every node serving
  // the model, one after another, and they share one deadline.
  const verdict: SealGateDeps['verdict'] = async (target, signal) => {
    const key = `${target.operatorId}:${target.nodeId}:${target.recipient}`
    const known = reached.get(key)
    if (known !== undefined) return known
    until ??= now() + CONNECTOR_VERDICT_WAIT_MS
    const left = until - now()
    const rechecked =
      left > 0
        ? await recheckConnectorVerdict(
            { operatorId: target.operatorId, nodeId: target.nodeId },
            left,
            signal,
          )
        : undefined
    // About the key being sealed to, or nothing: the node may have rotated.
    if (rechecked?.recipient === target.recipient) {
      if (rechecked.verdict !== 'missing') reached.set(key, rechecked.verdict)
      return rechecked.verdict
    }
    return connectorVerdictForNode(getCatalogSnapshot(), target)
  }
  return {
    admitNode: connectorSealGate({
      required: () => getGuardSwitches().attestedOnly,
      verdict,
      onRefused: (v) => {
        refused = true
        pending ||= v === 'missing'
      },
    }),
    refusal: () => {
      if (!refused) return null
      return new ZsServerError(
        pending
          ? { code: 'connector_attestation_pending', message: TAINTED_PENDING_COPY }
          : { code: 'connector_attested_required', message: TAINTED_REFUSAL_COPY },
      )
    },
  }
}
