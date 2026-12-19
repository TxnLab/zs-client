/**
 * Relay decision orchestration — composes the pure relay router
 * (`relay-router.ts`) with the two pieces of ambient state it needs: the
 * privacy knob (`privacy-config.ts`) and the module-level relay operator pool
 * (`active-binding.ts`). The pipeline's pre-flight privacy check and the
 * model-detail drill-in call `resolveRelayDecision(target)` to learn, in one
 * tri-state answer, whether to send direct, relay through a chosen hop, or
 * hard-fail. The SDK picks the hops its own requests ride.
 *
 * The tri-state matters: a `null` hop is ambiguous on its own (privacy-off ⇒
 * send direct vs. privacy-on-but-no-relay ⇒ MUST hard-fail). Collapsing those
 * two cases would silently route direct under privacy mode and leak the client
 * IP — the exact failure the relay exists to prevent. Mirror of the proxy's
 * `relayHopFor` (`nil, nil` = direct; `nil, ErrNoRelay` = hard-fail).
 */

import { verboseLogsEnabled } from '../lib/verbose-logs.ts'
import { ZsServerError } from '../stream/error-catalog.ts'
import { getRelayOperators } from './active-binding.ts'
import { isPrivacyEnabled } from './privacy-config.ts'
import { relayLatencyForTarget } from './latency-store.ts'
import { relayDownranked } from './relay-reputation.ts'
import {
  randomRelaySeed,
  selectRelayHopWeighted,
  type LatencyOf,
  type RelayHop,
} from './relay-router.ts'

export type RelayDecision =
  // Privacy off — send direct to the target, exactly as before.
  | { mode: 'direct' }
  // Privacy on — route the sealed request through this relay hop.
  | { mode: 'relay'; hop: RelayHop }
  // Privacy on but no eligible relay (or the target isn't in the pool yet).
  // The caller MUST hard-fail (surface `no_relay_available`), never route
  // direct.
  | { mode: 'no-relay' }

/**
 * The destination of a relayed request: the specific NODE the request is sealed
 * and reserved against, addressed by its (operator id, node id) pair. The relay
 * forwards to THIS node — passing only the operator id and letting the decision
 * pick the operator's first node would route the sealed body to the wrong node
 * (a different ephemeral key ⇒ it can't unseal) whenever the bound node isn't
 * the operator's lowest node id (e.g. an image-tool-capable sibling).
 */
export interface RelayTarget {
  operatorId: number
  nodeId: number
}

/**
 * Decide how to route a request to `target` (the bound NODE). `seed` defaults to
 * a fresh crypto-random per call, which IS the per-request relay rotation; pass
 * an explicit seed only in tests. `excluded` drops relay NODE keys
 * (`relayKey(id, node_id)`) a caller has already found unreachable.
 */
export function resolveRelayDecision(
  target: RelayTarget,
  seed?: number,
  excluded?: ReadonlySet<string>,
): RelayDecision {
  // Early-out before touching the RNG or the pool, so the privacy-off path is a
  // cheap no-op. The `[zs/relay]` traces below fire only under privacy mode and
  // only with verbose logs opted in (`verboseLogsEnabled()`): a cold start drags
  // many picks behind one chat, which buried the real signal.
  if (!isPrivacyEnabled()) return { mode: 'direct' }
  const all = getRelayOperators()
  // Resolve the EXACT bound node, not the operator's first catalog row — the
  // relay stamps hop.targetNodeId from this, and the body is sealed to this
  // node's key.
  const targetRow = all.find((o) => o.id === target.operatorId && o.node_id === target.nodeId)
  if (targetRow === undefined) {
    if (verboseLogsEnabled()) {
      console.debug(
        `[zs/relay] op${target.operatorId}/${target.nodeId} not in relay pool yet → hard-fail`,
      )
    }
    return { mode: 'no-relay' }
  }
  // A relay whose forward-failure streak crossed the threshold
  // (relay-reputation.ts) drops to the fallback tier, as Go's relayHopFor does
  // (sel[i].Reachable=false on RelayDownranked): a non-compliant fork answers
  // its own probe but black-holes forwards. Read per pick so a fresh downrank
  // takes effect at once. The target itself is dropped by selectRelay
  // regardless, so projecting its reachability is harmless.
  const pool = all.map((op) =>
    op.reachable && relayDownranked(op.id, op.node_id) ? { ...op, reachable: false } : op,
  )
  const usedSeed = seed ?? randomRelaySeed()
  // Bias the rotation toward relays that are fast FOR THIS target (the full
  // browser→relay→target path when we've measured it, else the relay endpoint),
  // while still spreading across them (anti-profiling). Unknown/cold relays keep
  // getting sampled, and an all-cold pool degrades to the plain seed rotation.
  const latencyOf: LatencyOf = (relay) =>
    relayLatencyForTarget(relay.op, relay.node, target.operatorId, target.nodeId)
  const hop = selectRelayHopWeighted(pool, targetRow, usedSeed, latencyOf, excluded)
  if (hop === null) {
    if (verboseLogsEnabled()) {
      console.debug(
        `[zs/relay] no eligible relay for op${target.operatorId}/${target.nodeId} → hard-fail (excluded ${excluded?.size ?? 0})`,
      )
    }
    return { mode: 'no-relay' }
  }
  if (verboseLogsEnabled()) {
    console.debug(
      `[zs/relay] route op${target.operatorId}/${target.nodeId} via relay op${hop.relayId}/${hop.relayNodeId} (${hop.baseUrl}) — client IP hidden`,
    )
  }
  return { mode: 'relay', hop }
}

/**
 * Reduce the relay decision for an inference target to a `hop` value — or
 * **hard-fail** with
 * `no_relay_available` when privacy is on but no relay is eligible. Returns
 * `null` for the direct path (privacy off). This is the dispatch-site
 * convenience that enforces the "never route direct under privacy" invariant
 * in one place. `target` may be `undefined` (a test/dev caller without a
 * resolved operator binding); under privacy that is itself a hard-fail, with
 * privacy off it is direct.
 */
export function relayHopForInferenceOrThrow(target: RelayTarget | undefined): RelayHop | null {
  if (!isPrivacyEnabled()) return null
  const decision: RelayDecision =
    target === undefined ? { mode: 'no-relay' } : resolveRelayDecision(target)
  if (decision.mode === 'no-relay') {
    throw new ZsServerError({
      code: 'no_relay_available',
      message: 'privacy mode is on but no eligible relay operator was found for the target',
      status: 503,
    })
  }
  return decision.mode === 'relay' ? decision.hop : null
}
