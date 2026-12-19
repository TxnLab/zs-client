/**
 * Weights-consensus demerit — the routing consequence for an operator whose
 * advertised weights digest disagrees with the operators it competes against.
 * Mirror of the proxy's `proto/go/zs/weights_trust.go`.
 *
 * The fraud it targets: advertise a frontier model, charge the frontier price
 * every honest operator charges for it, and serve something small and cheap.
 * Nothing in the protocol charged for that before this. The weights chain
 * (SPEC.md § 3c) made the claim *legible* — trust tier, registry corroboration,
 * and the node's own runtime contradicting a pinned digest — but a legible claim
 * with no consequence is a claim nobody pays for getting wrong.
 *
 * **Only peer evidence counts.** The comparison is an operator's own advertised
 * `weights_digest` against what its PEERS advertise for the same model id.
 * Nothing self-reported *about* that digest is trusted: the trust tier and the
 * registry verdict are node-authored strings, so a liar sets them to whatever
 * reads best, and preferring a node that claims `node_supervised` + `matched`
 * would hand the boldest liar the best placement. A peer's digest is different
 * in kind — it comes from a party with no stake in this operator's story.
 *
 * That also decides the DIRECTION: this can only ever demote. An operator gains
 * nothing here by publishing a digest, so there is no placement to farm with a
 * false one, and an operator publishing nothing is untouched — which is what
 * every hosted-passthrough operator legitimately is (grok / gpt / claude have no
 * local weights file to hash, so no digest, ever).
 *
 * **What it does not catch.** Copying the real digest off the model's public
 * registry page. That is free, needs no code, and defeats a registry
 * cross-check by construction since claim and corroboration then come from the
 * same page. The one thing it does not defeat is the operator's own serving
 * runtime: the node's `reconcileWithRuntime` advertises the runtime's digest
 * over a contradicting declaration, so a copier running an honest runtime
 * publishes the SMALL model's digest on the hot list and lands here as the
 * minority. A copier who runs no integrity-reporting runtime, or patches
 * theirs, still walks through — that gap belongs to a behavioral-consensus
 * layer, not to this file.
 *
 * So the honest claim here is narrow: it converts "publish nothing and pay
 * nothing" into "publish a claim your peers can contradict", and makes being
 * contradicted cost placement.
 *
 * The vote itself is `@txnlab/zs-proto/steering`'s, golden-vectored against
 * Go's. What stays app-side is its input: the details envelopes THIS process
 * managed to probe, a set that differs between client and proxy by
 * reachability, probe rotation, and cache age, so the two can't be held to the
 * same verdict. It sits with the other vantage-specific signals
 * (latency-store, relay-reputation, target-backoff).
 */

import {
  contradictsWeightsConsensus as sharedContradicts,
  weightsConsensus as sharedConsensus,
} from '@txnlab/zs-proto/steering'

import type { ActiveOperatorBinding } from './active-binding.ts'
import type { CatalogRow } from './catalog.ts'
import { catalogRowKey, idToNumber } from './selection-adapter.ts'

// WEIGHTS_CONSENSUS_MIN_OWNERS is how many DISTINCT operator owners must
// advertise the same digest before it is treated as the reference for a model.
//
// Owners, never nodes: one owner running five nodes that all echo the same
// config is one opinion, and counting it as five would let a single operator
// manufacture a consensus against an honest peer. Distinctness is what costs
// money — each additional owner is another operator-registration escrow — so
// the sybil price of faking agreement scales with this number.
//
// Two is the floor at which disagreement is even attributable: with one
// publisher on each side there is no minority, just two claims.
export { WEIGHTS_CONSENSUS_MIN_OWNERS } from '@txnlab/zs-proto/steering'

/**
 * The digest the largest number of distinct operator owners advertise for
 * `modelId` across `rows`, or `undefined` when no digest holds a decisive
 * plurality — fewer than `WEIGHTS_CONSENSUS_MIN_OWNERS` owners behind the
 * leader, or a tie for the lead.
 *
 * A tie yielding nothing is the load-bearing case: two camps of equal standing
 * mean we do not know which is right, so nobody is demoted. Legitimate
 * divergence (a requantized local copy, a repo that re-uploaded the artifact) is
 * common enough that "the pack disagrees" must never by itself pick a villain.
 *
 * Deliberately a DIFFERENT vote from `consensusDigestForModel` in
 * `@txnlab/zerosignal/routing`, which requires unanimity. That one answers "may we
 * pool these two spellings as one model?", where any disagreement must abort —
 * merging models we can't prove identical is a correctness bug. This one answers
 * "which of these disagreeing operators is the outlier?", which unanimity can
 * never answer, because the question only exists once they disagree.
 *
 * Digests are compared case-insensitively, folding ASCII only. Every producer
 * emits lowercase hex, so the fold only guards an operator hand-writing a
 * pinned digest in caps, which would otherwise read as contradicting the very
 * digest it agrees with. Unicode folding would differ from Go's, letting a
 * crafted digest split the two sides' verdicts.
 *
 * Rows whose node carries no owner address supply no evidence (distinctness
 * can't be established) but are still judged by the result.
 */
export function weightsConsensus(rows: CatalogRow[], modelId: string): string | undefined {
  return sharedConsensus(
    rows.map((row) => ({
      owner: row.operator.ownerAddr,
      digest: row.modelInfos.get(modelId)?.weightsDigest,
    })),
  )
}

/**
 * Whether `row` advertises a digest for `modelId` that disagrees with an
 * established `consensus`. Publishing NO digest is never a contradiction — see
 * the module header on why silence stays free.
 */
export function contradictsWeightsConsensus(
  row: CatalogRow | undefined,
  modelId: string,
  consensus: string | undefined,
): boolean {
  return (
    row !== undefined && sharedContradicts(row.modelInfos.get(modelId)?.weightsDigest, consensus)
  )
}

/**
 * A predicate for whether a candidate binding's advertised weights digest
 * contradicts the peer consensus for its own model id. It is the `contradicted`
 * input to the SDK's `orderCandidates`, which demotes such a candidate behind
 * the clean ones.
 *
 * Demoted, never dropped: a contradiction is "this operator serves different
 * bytes than its peers", which a legitimate requant produces honestly, and a
 * model only one node serves must stay reachable. The hard exclusion
 * (`excluded-nodes.ts`) is reserved for a node contradicting its own SIGNATURE;
 * a weights claim carries none, so it cannot reach that bar.
 *
 * Each binding is judged under ITS OWN `modelId`, since the pool may span
 * equivalent spellings, and the vote runs over the whole catalog rather than the
 * candidate list: a peer held out of this request by price, staging, or the
 * caller's favourites still says something true about which bytes the model is,
 * and narrowing the vote to the eligible slice would let a small slice hand the
 * lead to a liar. Each model's vote is taken once per predicate.
 */
export function contradictedWeightsCheck(
  byNode: Map<string, CatalogRow>,
  rows: CatalogRow[],
): (b: ActiveOperatorBinding) => boolean {
  const consensusByModel = new Map<string, string | undefined>()
  const consensusFor = (modelId: string): string | undefined => {
    if (!consensusByModel.has(modelId))
      consensusByModel.set(modelId, weightsConsensus(rows, modelId))
    return consensusByModel.get(modelId)
  }
  return (b) =>
    contradictsWeightsConsensus(
      byNode.get(catalogRowKey(idToNumber(b.operatorId), idToNumber(b.nodeId))),
      b.modelId,
      consensusFor(b.modelId),
    )
}
