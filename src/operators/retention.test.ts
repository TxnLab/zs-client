import { describe, expect, it } from 'vitest'
import {
  effectiveRetentionTier,
  isKnownRetention,
  RETENTION_NODE_SIDE_ATTESTED,
  RETENTION_NODE_SIDE_NO_TEE,
  RETENTION_NODE_SIDE_TEE_UNVERIFIED,
  nodeSideEvidence,
  RETENTION_TIERS,
  RETENTION_UNSTATED,
  retentionCopy,
  retentionNodeSide,
  type RetentionTier,
} from './retention.ts'

describe('retention tiers', () => {
  // The wire strings are the contract with proto/go/inject/retention.go. Pinned
  // literally rather than derived from RETENTION_TIERS, because a test that
  // reads the same array it is checking cannot notice the array changing.
  it('are exactly the tiers the protocol defines, in evidence order', () => {
    expect(RETENTION_TIERS).toEqual([
      'tee_attested',
      'upstream_attested',
      'upstream_confirmed',
      'upstream_enforced',
      'no_upstream',
      'operator_declared',
    ])
  })

  it('accepts every defined tier and rejects anything else', () => {
    for (const t of RETENTION_TIERS) expect(isKnownRetention(t)).toBe(true)
    for (const v of [
      '',
      'retained',
      'TEE_ATTESTED',
      'fully_private',
      'zdr',
      // Values that CONTAIN a real tier. Every fixture above shares no substring
      // with a real one, so all the negatives pass under a containment check as
      // readily as an equality one — and a node advertising
      // `tee_attested — and we mean it` would then land verbatim on ModelInfo.
      'tee_attested — and we mean it',
      'xtee_attested',
      'no_upstream (definitely)',
    ]) {
      expect(isKnownRetention(v), v).toBe(false)
    }
  })

  // The filter is what stops a node inventing its own reassuring label, so the
  // rejection has to be on the value, not merely on emptiness.
  it('rejects an invented tier that reads better than any real one', () => {
    expect(isKnownRetention('mathematically_impossible_to_retain')).toBe(false)
    expect(retentionCopy('mathematically_impossible_to_retain')).toBeNull()
  })

  // `retentionRank` was removed along with these tests: it had no production
  // consumer, so they tested a function nothing called — coverage on paper, and
  // a trap the day it gained a caller (its unknown sentinel was pinned only by
  // `toBeGreaterThan`). The evidence ORDER it expressed is still pinned, by the
  // literal RETENTION_TIERS assertion at the top of this file.

  // The node-side claim is NOT a property of a tier any more — it is chosen from
  // what this browser verified about the node. `nodeSideEvidence` is the whole
  // rule, and these are its three inputs and three answers.
  it('reads the node-side question off the verdict, never off the advertisement', () => {
    expect(nodeSideEvidence(true, true)).toBe('attested')
    // Advertises confidential mode, no verdict backing it: still the operator's
    // word. Promoting on the advertisement alone is the fail-open shape the whole
    // attestation chain exists to prevent — `tee.mode` is a string an operator
    // writes.
    expect(nodeSideEvidence(true, false)).toBe('tee_unverified')
    expect(nodeSideEvidence(false, false)).toBe('no_tee')
    // A verdict cannot exist without an advertisement to verify, but if one ever
    // reached here it is the VERDICT that decides — it is the stronger fact.
    expect(nodeSideEvidence(false, true)).toBe('attested')
  })

  // The node-side sentence takes NO TIER, and that signature is the fix. The
  // regression was an attested node on `upstream_confirmed` (it serves a hosted
  // provider, so it is not on the TEE tier) being told "only a trusted execution
  // environment turns that into evidence" while being a verified one.
  //
  // Asserted as a TYPE-LEVEL fact plus the one behavioural consequence, because a
  // loop over the tiers here would be vacuous: the tier is not an input, so such a
  // loop asserts one thing five times and passes whatever the fix did. The real
  // coupling — that the component derives `nodeSide` independently of `chip.tier`
  // — is only observable in the rendered card, and is pinned in
  // model-picker.test.tsx.
  it('takes no tier, so no tier can override the verdict', () => {
    expect(retentionNodeSide.length).toBe(1)
    expect(nodeSideEvidence.length).toBe(2)
    expect(retentionNodeSide(nodeSideEvidence(true, true))).toBe(RETENTION_NODE_SIDE_ATTESTED)
  })

  it('has copy for every tier', () => {
    for (const t of RETENTION_TIERS) {
      const copy = retentionCopy(t)
      expect(copy, t).not.toBeNull()
      expect(copy!.label.length).toBeGreaterThan(0)
      expect(copy!.detail.length).toBeGreaterThan(0)
    }
  })

  // Absent must render as nothing, not as a warning. Handing a caller copy for
  // the unknown case is what invites the reading the wire does not support.
  it('returns no copy for an absent tier', () => {
    expect(retentionCopy(undefined)).toBeNull()
    expect(retentionCopy('')).toBeNull()
  })

  // Every non-TEE tier's copy must say what it does NOT cover, or a payer reads
  // "not retained upstream" as "not retained".
  // Pinned to the CAVEAT SENTENCE, not to the token `node`. Both details say
  // "the node refuses…" / "The node requires…" in their first clause, so a bare
  // `toContain('node')` was satisfied by a sibling clause and the disclaimer the
  // test is named for could be deleted outright with it green.
  it('never lets a destination-only tier read as a claim about the node', () => {
    const destinationOnly: RetentionTier[] = ['upstream_confirmed', 'upstream_enforced']
    for (const t of destinationOnly) {
      expect(retentionCopy(t)!.detail, t).toContain(
        'It does not tell you anything about the node itself.',
      )
    }
  })

  // A badge small enough to show one word is the one most tempted to lean on
  // colour to separate two tiers. Distinct words are what keeps the ranking
  // legible in greyscale and to a screen reader, so the distinctness is the
  // requirement, not an accident of the copy.
  it('gives every tier its own word, so no two are told apart by colour alone', () => {
    const words = RETENTION_TIERS.map((t) => retentionCopy(t)!.word)
    expect(new Set(words).size).toBe(RETENTION_TIERS.length)
    for (const w of words) expect(w.length).toBeGreaterThan(0)
  })

  // Pinned to literals. Uniqueness and non-emptiness above are satisfied by any
  // five distinct strings — including a set that says the opposite of the truth.
  // The weakest rung in particular could be relabelled "verified" and claim
  // independent verification, which is exactly the reassuring-label harm
  // `isKnownRetention` exists to prevent, arriving through a code regression
  // instead of over the wire.
  it('says what each tier actually means, and never overclaims', () => {
    expect(RETENTION_TIERS.map((t) => retentionCopy(t)!.word)).toEqual([
      'attested',
      'attested upstream',
      'confirmed',
      'enforced',
      'local only',
      'declared',
    ])
    // `label` is the badge's ACCESSIBLE NAME, so an overclaim there is visible
    // only to a screen reader — invisible to sighted review. It must be unique
    // per tier for the same reason `word` is.
    const labels = RETENTION_TIERS.map((t) => retentionCopy(t)!.label)
    expect(new Set(labels).size).toBe(RETENTION_TIERS.length)

    // Every tier that is NOT hardware-attested must stay out of the attested
    // vocabulary — including the two middle rungs, which an earlier version of
    // this scan skipped, leaving `upstream_enforced` free to claim an
    // `aria-label` byte-identical to the TEE tier's.
    for (const t of [
      'upstream_confirmed',
      'upstream_enforced',
      'no_upstream',
      'operator_declared',
    ] as const) {
      const copy = retentionCopy(t)!
      const text = `${copy.label} ${copy.word} ${copy.detail}`.toLowerCase()
      expect(text, t).not.toContain('attested')
      expect(text, t).not.toContain('proven')
      expect(text, t).not.toContain('guaranteed')
    }
    // The STRONGEST tier is not exempt. It was the only one the loop above
    // skipped and the only one pinned by a single substring, so it — the rung
    // that can already claim the most — was the one nothing constrained. It may
    // say "attested"; it may not promise more than hardware attestation does.
    for (const t of ['tee_attested', 'upstream_attested'] as const) {
      const copy = retentionCopy(t)!
      const text = `${copy.label} ${copy.word} ${copy.detail}`.toLowerCase()
      for (const overclaim of ['guaranteed', 'proven', 'never retained by anyone', 'anywhere']) {
        expect(text, t).not.toContain(overclaim)
      }
    }
    // The upstream tier's prompt reaches a party the node never checks, so the
    // copy has to say so rather than let "attested" cover it, and the label
    // (the badge's accessible name) must not claim the outcome nobody checked.
    const upstream = retentionCopy('upstream_attested')!
    expect(upstream.detail.toLowerCase()).toContain(
      'the provider checks under its own rules and the node does not',
    )
    expect(upstream.label.toLowerCase()).not.toContain('not retained')
    // Sealed to the model's enclave, no party is left unchecked, so that
    // sentence goes. The prompt still leaves the node, and the label still
    // claims the check rather than the outcome.
    const sealed = retentionCopy('upstream_attested', true)!
    expect(sealed.label).toBe('Model enclave checked')
    expect(sealed.detail).toMatch(/^Your prompt leaves the node encrypted to the enclave that runs/)
    expect(sealed.detail).toContain('cannot read it')
    expect(sealed.detail).not.toContain('the node does not')
    for (const overclaim of ['guaranteed', 'proven', 'not retained', 'anywhere']) {
      expect(`${sealed.label} ${sealed.word} ${sealed.detail}`.toLowerCase()).not.toContain(
        overclaim,
      )
    }
    expect([sealed.mechanismBacked, sealed.staysLocal]).toEqual([true, false])
    // And the two rungs backed by nothing checkable must not borrow the
    // vocabulary of the ones a mechanism does check.
    for (const t of ['no_upstream', 'operator_declared'] as const) {
      const copy = retentionCopy(t)!
      const text = `${copy.label} ${copy.word} ${copy.detail}`.toLowerCase()
      expect(text, t).not.toContain('verified')
      expect(text, t).not.toContain('confirmed')
    }
    // …and the strongest one has to name its evidence rather than merely assert.
    expect(retentionCopy('tee_attested')!.detail.toLowerCase()).toContain('attested by hardware')
    expect(retentionCopy('operator_declared')!.detail.toLowerCase()).toContain(
      'nothing here verifies',
    )
  })

  it('changes only upstream_attested when the node sealed to the model enclave', () => {
    for (const t of RETENTION_TIERS.filter((x) => x !== 'upstream_attested')) {
      expect(retentionCopy(t, true), t).toBe(retentionCopy(t))
    }
    expect(retentionCopy('invented_tier', true)).toBeNull()
  })

  // A guard, not an assertion about today's data. `mechanismBacked` is currently
  // true for exactly ranks 0-2 and false for 3-4 — a contiguous prefix — so a
  // renderer deriving the colour from `retentionRank(v) <= 2` is behaviourally
  // IDENTICAL to one reading the flag, and no test can tell them apart. That
  // equivalence is an accident of the current five tiers.
  //
  // This fails the moment a tier is added that breaks the run, which is exactly
  // when someone needs to be told: any rank-derived renderer silently starts
  // colouring the new tier wrong. If you are here because this went red, the fix
  // is to check every consumer reads the FLAG, not to reorder the list.
  it('warns when rank becomes a valid proxy for the evidence axis', () => {
    const flags = RETENTION_TIERS.map((t) => retentionCopy(t)!.mechanismBacked)
    const firstAsserted = flags.indexOf(false)
    const contiguous = firstAsserted === -1 || !flags.slice(firstAsserted).includes(true)
    expect(
      contiguous,
      'mechanismBacked is a contiguous prefix of RETENTION_TIERS, so rank is indistinguishable from the flag — verify every renderer reads the flag',
    ).toBe(true)
  })

  // The two display axes, pinned to literal membership rather than derived from
  // the tier list: a rank-driven implementation reproduces one of these by
  // coincidence, and the point is that neither is a function of rank.
  it('separates the evidence axis from the destination axis', () => {
    const mechanism = RETENTION_TIERS.filter((t) => retentionCopy(t)!.mechanismBacked)
    expect(mechanism).toEqual([
      'tee_attested',
      'upstream_attested',
      'upstream_confirmed',
      'upstream_enforced',
    ])
    const local = RETENTION_TIERS.filter((t) => retentionCopy(t)!.staysLocal)
    expect(local).toEqual(['tee_attested', 'no_upstream'])
  })

  // The pairs that a single evidence-ordered ramp gets wrong, stated as the
  // disagreement itself: adjacent ranks that differ on destination, and distant
  // ranks that agree on it. Either axis collapsing into rank breaks one of them.
  it('crosses the two axes rather than tracking rank on either', () => {
    // Ranks 0 and 3 — far apart, same destination.
    expect(retentionCopy('tee_attested')!.staysLocal).toBe(retentionCopy('no_upstream')!.staysLocal)
    expect(retentionCopy('tee_attested')!.mechanismBacked).not.toBe(
      retentionCopy('no_upstream')!.mechanismBacked,
    )
    // Ranks 3 and 4 — adjacent, same evidence class, opposite destinations.
    expect(retentionCopy('no_upstream')!.mechanismBacked).toBe(
      retentionCopy('operator_declared')!.mechanismBacked,
    )
    expect(retentionCopy('no_upstream')!.staysLocal).not.toBe(
      retentionCopy('operator_declared')!.staysLocal,
    )
  })

  // The node-side sentence is the half the tier does not cover, so it must be
  // present for every tier and must claim evidence for exactly one.
  it('gives each evidence state its own sentence, and claims attestation only for a verdict', () => {
    expect(retentionNodeSide('attested')).toBe(RETENTION_NODE_SIDE_ATTESTED)
    expect(retentionNodeSide('tee_unverified')).toBe(RETENTION_NODE_SIDE_TEE_UNVERIFIED)
    expect(retentionNodeSide('no_tee')).toBe(RETENTION_NODE_SIDE_NO_TEE)
    // THREE DISTINCT SENTENCES, asserted pairwise. Two that collapsed would put
    // the panel back to a hypothetical for a node whose status is known — the
    // exact defect the split fixed — and would do it while every other
    // assertion here still passed.
    expect(RETENTION_NODE_SIDE_ATTESTED).not.toBe(RETENTION_NODE_SIDE_TEE_UNVERIFIED)
    expect(RETENTION_NODE_SIDE_ATTESTED).not.toBe(RETENTION_NODE_SIDE_NO_TEE)
    expect(RETENTION_NODE_SIDE_TEE_UNVERIFIED).not.toBe(RETENTION_NODE_SIDE_NO_TEE)
    // Each unverified sentence has to say WHICH of the two situations it is in,
    // or the split is invisible to a reader even though the code branches.
    expect(RETENTION_NODE_SIDE_TEE_UNVERIFIED.toLowerCase()).toContain('has not verified')
    // "does not ADVERTISE", not "does not run in": the absence of a `tee` block is
    // the only fact here. Asserted rather than left to the constant, because
    // "does not run in a TEE" is the tempting simplification and it claims more
    // than the wire supports — in the direction that understates trust, which is
    // safe, but this module's discipline is that copy is exactly true either way.
    expect(RETENTION_NODE_SIDE_NO_TEE.toLowerCase()).toContain('does not advertise')
    expect(RETENTION_NODE_SIDE_NO_TEE.toLowerCase()).not.toContain('does not run')
    // And the attested one has to say whose verdict it is: "runs inside a TEE"
    // unqualified is the node's own claim restated.
    expect(RETENTION_NODE_SIDE_ATTESTED.toLowerCase()).toContain('verified by this browser')
    // The unchecked sentence has to name the gap it is covering, or it reads as
    // more reassurance rather than as the caveat it is.
    // It must name the EVIDENCE GAP, not merely the word "commitment". This
    // sentence renders under every non-TEE tier, and with only `commitment`
    // pinned it could be rewritten to "Your prompt is safe on the way past —
    // that is the operator's commitment", turning the one caveat on the badge
    // into a second reassurance.
    for (const sentence of [RETENTION_NODE_SIDE_TEE_UNVERIFIED, RETENTION_NODE_SIDE_NO_TEE]) {
      expect(sentence.toLowerCase()).toContain('commitment')
      expect(sentence.toLowerCase()).toContain('trusted execution environment')
    }
    for (const overclaim of ['safe', 'private', 'secure']) {
      expect(RETENTION_NODE_SIDE_TEE_UNVERIFIED.toLowerCase()).not.toContain(overclaim)
      expect(RETENTION_NODE_SIDE_NO_TEE.toLowerCase()).not.toContain(overclaim)
    }
  })

  // The unstated chip has to survive a scan from BOTH sides, which is what makes
  // it different from every tier above. A tier can only overclaim; this one can
  // overclaim (by reading as a guarantee that nothing was retained) OR accuse (by
  // reading as "this operator keeps your prompts"). The wire supports neither:
  // absence is unknown, and rendering it as a black mark would punish the honest
  // passthroughs that make up most of the list.
  describe('the unstated chip', () => {
    it('takes a word no tier uses, so it is never mistaken for one', () => {
      const words = RETENTION_TIERS.map((t) => retentionCopy(t)!.word)
      expect(words).not.toContain(RETENTION_UNSTATED.word)
      expect(RETENTION_UNSTATED.word.length).toBeGreaterThan(0)

      // Same for the accessible name, and for the same reason the tier labels
      // are pinned unique: it is the only thing a screen reader gets, so a
      // collision there is invisible to sighted review.
      const labels = RETENTION_TIERS.map((t) => retentionCopy(t)!.label)
      expect(labels).not.toContain(RETENTION_UNSTATED.label)
    })

    it('never claims a guarantee', () => {
      const text =
        `${RETENTION_UNSTATED.label} ${RETENTION_UNSTATED.word} ${RETENTION_UNSTATED.detail}`.toLowerCase()
      for (const overclaim of [
        'attested',
        'proven',
        'guaranteed',
        'verified',
        'confirmed',
        'enforced',
        'safe',
        'private',
        'secure',
      ]) {
        expect(text, overclaim).not.toContain(overclaim)
      }
    })

    // The other direction, and the one the module doc is emphatic about:
    // "Absent is UNKNOWN, never 'retains'." A chip that renders where nothing
    // used to render is one careless rewrite away from becoming the warning this
    // codebase has repeatedly refused to show.
    it('never reads as an accusation', () => {
      const text =
        `${RETENTION_UNSTATED.label} ${RETENTION_UNSTATED.word} ${RETENTION_UNSTATED.detail}`.toLowerCase()
      for (const accusation of ['unprotected', 'unsafe', 'warning', 'risk', 'exposed']) {
        expect(text, accusation).not.toContain(accusation)
      }
      // And it must say so POSITIVELY, not merely avoid the words. Without this
      // the bans above are satisfied by a bare "not stated" that leaves the
      // reader to supply the worst reading themselves.
      const detail = RETENTION_UNSTATED.detail.toLowerCase()
      expect(detail).toContain('does not mean')
      expect(detail).toContain('honest state')
    })
  })
})

describe('effectiveRetentionTier', () => {
  // The rule in one line: a node may assert anything, but it may not assert
  // that its assertion was CHECKED.
  it('demotes tee_attested to no_upstream when nothing verified the node', () => {
    expect(effectiveRetentionTier('tee_attested', false, false)).toBe('no_upstream')
    expect(effectiveRetentionTier('tee_attested', false, true)).toBe('no_upstream')
    expect(effectiveRetentionTier('tee_attested', true, false)).toBe('tee_attested')
  })

  // SPEC § 3c: unknown unless the node's verdict passed AND shows the upstream
  // appraisal. Null, not a lesser tier: without the check nothing says on what
  // terms the third party holds the prompt.
  it('renders upstream_attested as unknown unless both verdicts hold', () => {
    expect(effectiveRetentionTier('upstream_attested', true, true)).toBe('upstream_attested')
    expect(effectiveRetentionTier('upstream_attested', true, false)).toBeNull()
    expect(effectiveRetentionTier('upstream_attested', false, true)).toBeNull()
    expect(effectiveRetentionTier('upstream_attested', false, false)).toBeNull()
  })

  // Only those two. Every other value describes an UPSTREAM's posture, about
  // which a TEE verdict says nothing at all — demoting them would punish
  // honesty on evidence that was never about them.
  it('passes every other known tier through unchanged, verified or not', () => {
    for (const t of RETENTION_TIERS.filter(
      (x) => x !== 'tee_attested' && x !== 'upstream_attested',
    )) {
      for (const [tee, upstream] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ] as const) {
        expect(effectiveRetentionTier(t, tee, upstream), `${t} ${tee}/${upstream}`).toBe(t)
      }
    }
  })

  // Same filter as retentionCopy, and it has to stay that way: this function
  // now sits in front of it, so an invented value slipping through here would
  // reach the badge no matter what retentionCopy does.
  it('returns null for an absent or invented value', () => {
    for (const v of [
      undefined,
      '',
      'TEE_ATTESTED',
      'tee-attested',
      'upstream-attested',
      'mathematically_private',
    ]) {
      expect(effectiveRetentionTier(v, true, true), String(v)).toBeNull()
      expect(effectiveRetentionTier(v, false, false), String(v)).toBeNull()
    }
  })

  // The demotion target is a deliberate choice, not a fallback, and the two
  // display axes are what make it the right one: `no_upstream` keeps the
  // destination claim the operator is entitled to make and drops only the
  // evidence claim nothing supports. Pinned as a RELATION between the two
  // tiers' copy, so swapping the target for a tier that says the prompt leaves
  // the box — or for one that is still mechanism-backed — fails by name.
  it('demotes along the evidence axis only, never the destination axis', () => {
    const from = retentionCopy('tee_attested')!
    const to = retentionCopy(effectiveRetentionTier('tee_attested', false, false)!)!
    expect(to.staysLocal).toBe(from.staysLocal)
    expect(from.mechanismBacked).toBe(true)
    expect(to.mechanismBacked).toBe(false)
    // The node-side half of the demotion now lives in `nodeSideEvidence`, which
    // is what `effectiveRetentionTier`'s second argument also gates: the same
    // `false` that demotes the tier is the one that picks the unverified
    // sentence, so the two halves cannot disagree.
    expect(retentionNodeSide(nodeSideEvidence(true, true))).toBe(RETENTION_NODE_SIDE_ATTESTED)
    expect(retentionNodeSide(nodeSideEvidence(true, false))).toBe(
      RETENTION_NODE_SIDE_TEE_UNVERIFIED,
    )
  })
})
