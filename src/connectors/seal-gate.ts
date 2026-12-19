// Whether connector content may be sealed to a node's key. The SDK asks before
// every seal (its Request.admitNode): about each candidate, and again about a node
// its ephemeral self-heal re-probed, whose new key no verdict covers yet. A
// turn resuming after a connector prompt asks too, before the next round
// reserves, so a key that changed during the pause ends the turn as a refusal.
//
// The gate is up while the round may carry connector content under Private
// connectors (attested nodes only), and once a review card told the user the
// content goes through an attested node: that claim must stay true for every
// key the content goes to. A key without a verdict yet (`missing`) is waited on
// briefly by the caller's verdict read, then refused: an unverified key must
// not receive it.
//
// A node with no usable key passes. Nothing can be sealed to it: the SDK's
// reserve fails for want of a key, its self-heal re-probes the node, and the
// gate is asked again about the key that brings, which is the one judged. The
// registry's carry drops a node's key and verdict together, so refusing here
// would turn away every node a cycle missed before the heal could reach it.

import type { TEEStatus } from '@txnlab/zerosignal'

import {
  connectorVerdictQualifies,
  teeBindingFor,
  teeConnectorVerdict,
  type ConnectorVerdict,
} from '../operators/tee-attestation.ts'

/** A node as the SDK hands it over: ids are numbers there. */
export interface SealTarget {
  id: number
  nodeId: number
  ephemeralRecipient?: string | undefined
  /** Unix seconds; the key is usable before it, as the SDK's `sealRecipientOf` reads it. */
  ephemeralExpiry?: number | undefined
  /** The registry's verdict, reached against `ephemeralRecipient`. */
  tee?: TEEStatus | undefined
}

export interface SealGateDeps {
  /** The round may carry connector content under a switch or claim that needs an attested node. */
  required: () => boolean
  /** The connector verdict for exactly this key. */
  verdict: (
    target: { operatorId: bigint; nodeId: bigint; recipient: string },
    signal?: AbortSignal,
  ) => Promise<ConnectorVerdict>
  /** A refusal, with the verdict it rested on: `missing` for a node with no key. */
  onRefused?: (verdict: ConnectorVerdict) => void
}

export function connectorSealGate(
  deps: SealGateDeps,
  now: () => number = Date.now,
): (op: SealTarget, signal?: AbortSignal) => Promise<boolean> {
  return async (op, signal) => {
    if (!deps.required()) return true
    const recipient = op.ephemeralRecipient
    // No usable key: see the header. Asked again about the one the heal brings.
    if (!recipient || now() >= (op.ephemeralExpiry ?? 0) * 1000) return true
    // The node the SDK hands over carries the verdict its own probe reached
    // against this very key, so it is judged on that first. A re-probed node
    // carries one for its new key before any catalog row does: the registry
    // publishes it only with the next cycle, which a turn would time out
    // waiting for.
    const own = teeBindingFor({
      operator: { id: BigInt(op.id), nodeId: BigInt(op.nodeId), baseUrl: '' },
      ...(op.tee !== undefined && { tee: op.tee }),
      ephemeralRecipient: recipient,
    })
    let verdict: ConnectorVerdict = own ? teeConnectorVerdict(own) : 'missing'
    // Our gap about this exact key (no verdict, or a check that couldn't run):
    // the caller's read may know more, from a re-check this turn made or a
    // catalog that caught up.
    if (verdict === 'missing') {
      verdict = await deps.verdict(
        { operatorId: BigInt(op.id), nodeId: BigInt(op.nodeId), recipient },
        signal,
      )
    }
    if (connectorVerdictQualifies(verdict)) return true
    deps.onRefused?.(verdict)
    return false
  }
}
