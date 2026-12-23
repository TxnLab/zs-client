/**
 * Upstream data-retention tiers — the vocabulary behind a model's `retention`
 * value on `/v1/zs/details` (proto `inject.Retention*`, SPEC.md § 3c).
 *
 * The question it answers is "is this prompt retained ANYWHERE once it leaves
 * this device", and the value carries the answer together with the evidence
 * behind it, which is the part a bare boolean could not.
 *
 * **The ordering is by EVIDENCE, not by privacy, and that trips people up.**
 * `upstream_confirmed` outranks `no_upstream` here while being the weaker
 * posture on the axis most people mean. Every tier below `tee_attested` except
 * `upstream_attested` describes the *destination* only: it says the upstream
 * will not keep the prompt, and says nothing about whether the node logged it
 * on the way past. `upstream_attested` is shown only for a node this browser
 * verified (below), so its node half is that verdict.
 * That half is an unconditional operator obligation which only a TEE turns into
 * evidence — so the UI pairs this with the TEE badge and never presents a tier
 * alone as "private".
 *
 * **And "the destination" is the endpoint that served the request, not every
 * party in the path.** `upstream_enforced` is a constraint the node sends and
 * never sees confirmed, scoped to whichever endpoint answers; where the upstream
 * is a broker, what sits in front of that endpoint reads the prompt too, under
 * settings the constraint does not set. So the gap this vocabulary leaves is at
 * BOTH ends — the node on one side, an intermediary on the other — and the copy
 * below must not close either by implication.
 *
 * **Absent is UNKNOWN, never "retains".** Most hosted passthroughs honestly have
 * no signal to give, so rendering absence as a warning would claim something the
 * wire did not — and would punish honesty, since an operator who says nothing
 * would look worse than one who says something unverifiable. The UI does render
 * a NEUTRAL chip for it (`RETENTION_UNSTATED`), which is a different thing: it
 * names the silence rather than reading anything into it. Nothing about it may
 * become a warning — no amber, no alarm glyph, no "unprotected".
 *
 * **Nothing here gates routing.** These are node-authored with no peer
 * corroboration, unlike `weights_digest` where competitors supply the evidence
 * (weights-trust.ts). Promoting on a self-authored claim rewards the boldest one
 * rather than the truest, and demoting on its absence penalizes every honest
 * passthrough. Display only.
 *
 * **Two tiers are not taken on the node's word: `tee_attested` and
 * `upstream_attested`.** Every other value here is an assertion whose copy says
 * it is an assertion, which is why they can be rendered verbatim. Those two
 * claim the opposite — that something was *checked* — while the node advertises
 * them from its configuration with nothing checking anything.
 * `effectiveRetentionTier` at the bottom of this file demotes `tee_attested` to
 * `no_upstream` unless `tee-attestation.ts` actually verified that node, and
 * renders `upstream_attested` as unknown unless that verdict also shows the
 * node appraised its upstream (SPEC § 3c). That is not a routing gate and does
 * not contradict the paragraph above: the demotion never promotes anyone, and
 * it penalizes only a claim of evidence that no evidence supports.
 */

/** Strongest evidence first. Order is meaningful — see the module doc. */
export const RETENTION_TIERS = [
  'tee_attested',
  'upstream_attested',
  'upstream_confirmed',
  'upstream_enforced',
  'no_upstream',
  'operator_declared',
] as const

export type RetentionTier = (typeof RETENTION_TIERS)[number]

/**
 * Whether a wire value is a tier this build knows.
 *
 * Parsing filters through this rather than accepting any non-empty string, and
 * the reason is not defensiveness: the field is node-authored, so an
 * unrecognized value is either a newer node or an operator's invention and a UI
 * cannot tell those apart. Passing it through verbatim would let a node mint its
 * own reassuring label. Dropping it degrades to "unknown", which is the honest
 * reading of both cases.
 */
export function isKnownRetention(v: unknown): v is RetentionTier {
  // `unknown`, not `string`, so this is the ONE gate at the parse site.
  // `Array.includes` already answers false for a number, a boolean, null, an
  // object or an array, so a `typeof v === 'string'` check in front of it is a
  // second mechanism that makes every non-string assertion pass whether or not
  // this function rejects them.
  return (RETENTION_TIERS as readonly string[]).includes(v as string)
}

export interface RetentionCopy {
  /** Short badge text. */
  label: string
  /**
   * One word for a badge too small for `label` — the EVIDENCE class, never the
   * destination, because that is the half a reader cannot infer from a glyph.
   * Distinct per tier so the ranking survives greyscale and a screen reader; a
   * badge that leaned on colour to separate two tiers would lose them both.
   */
  word: string
  /** One sentence a payer can act on. */
  detail: string
  /**
   * Whether a mechanism checks or forces the claim on every request, as opposed
   * to it being asserted. This is the axis a colour may express.
   *
   * NOT the same question as "is this private", and the two disagree: a local
   * runtime with no upstream at all is `false` here while a hosted provider the
   * node verifies per response is `true`. Anything that renders one axis alone
   * as a verdict will state the opposite of the truth for one of those two.
   */
  mechanismBacked: boolean
  /**
   * Whether the prompt reaches no third party at all. The other axis, and the
   * one a glyph should carry — `tee_attested` and `no_upstream` differ ONLY in
   * `mechanismBacked`, so a badge that showed destination alone would render
   * hardware attestation and an operator's promise identically.
   */
  staysLocal: boolean
}

/**
 * The second half of the badge, and the half the field does not cover.
 *
 * Every tier except the two attested ones describes the DESTINATION: it says
 * the upstream will not keep the prompt and says nothing about whether the node
 * logged it on the way past. Non-retention on the node is an unconditional operator
 * obligation with no evidence behind it, so a badge that showed only the tier
 * would be read as covering a claim nothing here checks.
 *
 * WHICH SENTENCE IS CHOSEN BY WHAT THIS BROWSER KNOWS ABOUT THE NODE, not by the
 * tier. Those are different questions, and keying on the tier got the answer
 * wrong in both directions. An attested node serving a hosted provider sits on
 * `upstream_confirmed`, so it was told "only a trusted execution environment
 * turns that into evidence" — while being a verified one. And a node that
 * advertises no TEE at all got the same conditional sentence as one whose
 * evidence merely has not been checked yet, though only the second might still
 * become attested. This browser has a verdict for every node it can route to;
 * a hypothetical is the one thing it never needs to offer.
 */
export type NodeSideEvidence =
  /** This browser verified the node's confidential-mode evidence. */
  | 'attested'
  /** It advertises a TEE, but no verdict backs that (unchecked, failed, an
   *  unrecognized build, or a check still in flight — the attestation badge
   *  beside the chip is what distinguishes those). */
  | 'tee_unverified'
  /** It advertises no TEE, so there is nothing to verify and never will be. */
  | 'no_tee'

export const RETENTION_NODE_SIDE_ATTESTED =
  'This node runs inside a trusted execution environment, verified by this browser, so it cannot log your prompt even if the operator wanted it to.'
export const RETENTION_NODE_SIDE_TEE_UNVERIFIED =
  'This node advertises a trusted execution environment, but this browser has not verified it — so whether it logs your prompt on the way past is still the operator’s commitment.'
// "Does not ADVERTISE", not "does not run in": the absence of a `tee` block is
// the only fact here, and it is strong evidence rather than proof. Erring toward
// understating trust is the safe direction, but the sentence should still be
// exactly true — this module's whole discipline is that copy never claims more
// than the wire supports, in either direction.
export const RETENTION_NODE_SIDE_NO_TEE =
  'This node does not advertise a trusted execution environment, so whether it logs your prompt on the way past is the operator’s commitment rather than something you can check.'

/**
 * What this browser knows about the node-side question, from the two facts it
 * actually has: whether the node advertises confidential mode at all, and whether
 * a verdict backs that.
 *
 * `teeAttested` first, and it is the DISPLAY verdict at every call site — the
 * caller's concern, but it matters to the reading: this sentence states a
 * standing claim, so it must not flip to "not verified" for the minute a node's
 * ephemeral key is rotating.
 */
export function nodeSideEvidence(advertisesTee: boolean, teeAttested: boolean): NodeSideEvidence {
  if (teeAttested) return 'attested'
  return advertisesTee ? 'tee_unverified' : 'no_tee'
}

/**
 * The node-side sentence to pair with a tier's `detail`.
 *
 * Exhaustive by construction rather than by a fall-through `else`: a nested
 * ternary would render the weakest sentence for a fourth evidence state added
 * later, which is the quiet direction of wrong — the panel would look finished
 * while describing a state it has no copy for.
 */
export function retentionNodeSide(evidence: NodeSideEvidence): string {
  switch (evidence) {
    case 'attested':
      return RETENTION_NODE_SIDE_ATTESTED
    case 'tee_unverified':
      return RETENTION_NODE_SIDE_TEE_UNVERIFIED
    case 'no_tee':
      return RETENTION_NODE_SIDE_NO_TEE
    default: {
      const never: never = evidence
      throw new Error(`unhandled node-side evidence: ${String(never)}`)
    }
  }
}

const COPY: Record<RetentionTier, RetentionCopy> = {
  tee_attested: {
    label: 'Not retained (attested)',
    word: 'attested',
    detail:
      'Runs on local weights inside a trusted execution environment. Your prompt never leaves the node to answer you, and the node cannot log it — that is attested by hardware, not promised.',
    mechanismBacked: true,
    staysLocal: true,
  },
  // Rendered only for a node this browser verified, so the copy may speak for
  // the node's half; the third party is named, since the node does not see it.
  // A node that checked the model's enclave gets UPSTREAM_ATTESTED_MODEL_COPY.
  upstream_attested: {
    // Not "Not retained": the model's enclave is the provider's to check, so
    // what the node established is the check, not the outcome.
    label: 'Upstream enclave checked',
    word: 'attested upstream',
    detail:
      'Your prompt leaves the node for a provider’s enclave, whose measured code the node checked before sending anything, over a connection pinned to that enclave. The model runs in a second enclave, which the provider checks under its own rules and the node does not.',
    mechanismBacked: true,
    staysLocal: false,
  },
  upstream_confirmed: {
    label: 'Not retained upstream (confirmed)',
    word: 'confirmed',
    detail:
      'The provider behind this node confirms zero data retention on every response, and the node refuses any response that does not. It does not tell you anything about the node itself.',
    mechanismBacked: true,
    staysLocal: false,
  },
  upstream_enforced: {
    label: 'Not retained upstream (enforced)',
    word: 'enforced',
    detail:
      'The node requires zero data retention on every request it sends, so a provider that would retain your prompt cannot serve it. Nothing confirms the requirement was honoured, and if that provider is a broker it says nothing about the broker itself. It does not tell you anything about the node itself.',
    mechanismBacked: true,
    staysLocal: false,
  },
  no_upstream: {
    label: 'No upstream provider',
    word: 'local only',
    detail:
      'Runs on local weights, so your prompt never leaves the node to answer you. Whether the node itself keeps it is the operator’s commitment rather than something you can check.',
    mechanismBacked: false,
    staysLocal: true,
  },
  operator_declared: {
    label: 'Not retained (operator’s word)',
    word: 'declared',
    detail:
      'The operator states they hold a zero-retention agreement with their provider. Nothing here verifies that — it is their assertion, shown as one.',
    mechanismBacked: false,
    staysLocal: false,
  },
}

/**
 * `upstream_attested` for a node that seals each prompt to the enclave running
 * the model, so no enclave is left that only the provider checked. Same tier
 * and word: the evidence is the same kind, and only the wording says which
 * enclave it is about.
 */
const UPSTREAM_ATTESTED_MODEL_COPY: RetentionCopy = {
  ...COPY.upstream_attested,
  label: 'Model enclave checked',
  detail:
    'Your prompt leaves the node encrypted to the enclave that runs the model, at a provider. The node checked that enclave’s measured code before sending anything. The provider’s gateway passes the prompt along but cannot read it.',
}

/**
 * Copy for a known tier, else null, never an extra row of `COPY`: that routes an unrecognised,
 * node-authored string to the fixed `RETENTION_UNSTATED` copy instead of a
 * label the node wrote for itself.
 *
 * `sealedToModelEnclaves` comes from this browser's verdict
 * (`teeSealedToModelEnclaves`), never from the node's tier. Leaving it out
 * gives the reading with an enclave the node did not check (SPEC § 3c).
 */
export function retentionCopy(
  v: string | undefined,
  sealedToModelEnclaves = false,
): RetentionCopy | null {
  if (!v || !isKnownRetention(v)) return null
  if (v === 'upstream_attested' && sealedToModelEnclaves) return UPSTREAM_ATTESTED_MODEL_COPY
  return COPY[v]
}

/**
 * The copy for "this operator stated nothing".
 *
 * **Deliberately NOT a `RetentionCopy`.** It carries neither display axis,
 * because it makes no claim on either. Giving it `staysLocal: false` would let it
 * through `retentionToneFor`, which derives its glyph from that field and would
 * award this an `EyeOff` — a positive claim about where the prompt goes, made
 * about an operator who said nothing about it. The type is the thing stopping
 * that, so keep the shapes apart.
 *
 * Rendered at all because an absent badge vanished while paging, which reads
 * as broken, and because silence is now a choice (a node may release its
 * OpenRouter privacy pin). The wording says missing is not "retains".
 */
export const RETENTION_UNSTATED = {
  label: 'Retention not stated',
  word: 'not stated',
  detail:
    'This operator reports no upstream retention guarantee. That is the honest state of most hosted providers — it does not mean your prompt is kept, only that nothing here can tell you either way.',
} as const

/**
 * The tier to actually render for one operator, given whether this browser
 * VERIFIED that node's confidential-mode evidence.
 *
 * **`tee_attested` claims EVIDENCE about the node itself** ("attested by
 * hardware, not promised"), and a node can put itself on it without anything
 * checking. The node derives it from
 * `tee.mode != "none"` alone — `stub` qualifies — so a dev fixture, or an
 * operator who typed a mode into a config file, earned the strongest chip on
 * the strength of a string they wrote. Every other tier's copy says out loud
 * that it is unverified; that one says the opposite of the truth.
 *
 * So it is DEMOTED unless a verdict backs it, and the demotion target is the
 * point: `no_upstream`, not the neutral chip. The two tiers are the same claim
 * split across the module's two axes — identical `staysLocal` (the prompt
 * reaches no third party), different `mechanismBacked` (whether anything
 * checked). Dropping to `no_upstream` therefore removes exactly the half we
 * cannot support and keeps the half the node is entitled to assert, with copy
 * that already says it is the operator's commitment rather than something a
 * payer can check. Falling to `unstated` would instead erase a claim the
 * operator did make, and would read as "they said nothing" about a node that
 * said quite a lot.
 *
 * Demoting while a check is still PENDING is deliberate and is the fail-closed
 * direction: the chip upgrades in place when the verdict lands. Showing the
 * strong tier first and retracting it is the one ordering a reader cannot
 * unsee.
 *
 * **`upstream_attested` claims a check too, and it goes to null instead.**
 * SPEC § 3c: it renders as unknown unless this browser's verdict for the node
 * passed and also shows the node appraised its upstream with no carve-out
 * (`upstreamAppraised`, from `teeUpstreamAppraised`). There is no lesser tier
 * that keeps a true half of it: the node forwards the prompt to a third party,
 * and without the check nothing says on what terms.
 *
 * Returns null for an absent or unrecognised value, exactly as `retentionCopy`
 * does — the caller renders `RETENTION_UNSTATED` for that.
 */
export function effectiveRetentionTier(
  advertised: string | undefined,
  teeAttested: boolean,
  upstreamAppraised: boolean,
): RetentionTier | null {
  if (!advertised || !isKnownRetention(advertised)) return null
  if (advertised === 'tee_attested' && !teeAttested) return 'no_upstream'
  if (advertised === 'upstream_attested' && !(teeAttested && upstreamAppraised)) return null
  return advertised
}
