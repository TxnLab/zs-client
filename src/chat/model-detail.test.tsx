/* @vitest-environment jsdom */
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('../stream/operator-details', async () => {
  const actual = await vi.importActual<typeof import('../stream/operator-details')>(
    '../stream/operator-details',
  )
  return { ...actual, fetchModelDeepDetails: vi.fn() }
})
vi.mock('../operators/discovery.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/discovery.ts')>()),
  payerDeployment: vi.fn(),
}))

import {
  deriveCapabilityChips,
  deriveOperatorRetentionChip,
  deriveOperatorWeightsChip,
  huggingFaceBlobUrl,
  modelInfoIsSpecialist,
  retentionToneFor,
  SPECIALIST_TAGS,
  teeAttestationChip,
  useDeepWeightsDigest,
  weightsRegistryLabel,
  weightsToneFor,
  weightsTrustLabel,
} from './model-detail'
import { AlertTriangle, CircleDashed, Cpu, EyeOff, HardDrive } from 'lucide-react'
import { payerDeployment } from '../operators/discovery.ts'
import type { TeeAttestationState } from '../operators/tee-attestation'
import { teeVerdict } from '../test/tee-verdict'
import { RETENTION_TIERS, retentionCopy } from '../operators/retention.ts'
import { type ZsBuiltinToolEntry, type ModelInfo } from '../stream/operator-details'
import type { UniqueModelRow } from '../operators/catalog'
import type { RoutableNode } from '../algorand/operators'

const { fetchModelDeepDetails } = (await import('../stream/operator-details')) as unknown as {
  fetchModelDeepDetails: Mock
}

// Chip derivation moved verbatim from the pre-redesign row badge stack
// (ninth ui-uplift cycle) — these cases port that suite's coverage so
// the semantics provably survived the move to the detail surface.

function info(partial: Partial<ModelInfo>): ModelInfo {
  return {
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...partial,
  }
}

describe('deriveCapabilityChips', () => {
  it('returns no chips for a bare text model', () => {
    expect(deriveCapabilityChips(info({}))).toEqual([])
  })

  it('returns no chips for null info (default operator probe unresolved)', () => {
    expect(deriveCapabilityChips(null)).toEqual([])
  })

  // The specialist rule lives in the SDK; a tag it ranks last must still get a
  // chip here, in whatever case the operator wrote it, or the picker would
  // demote a model without saying why.
  it.each([...SPECIALIST_TAGS])('chips the %s specialist tag, whatever its case', (tag) => {
    for (const written of [tag, tag.toUpperCase()]) {
      const i = info({ tags: [written] })
      expect(modelInfoIsSpecialist(i)).toBe(true)
      expect(deriveCapabilityChips(i).map((c) => c.key)).toEqual([tag])
    }
  })

  it('derives Vision from an image input modality', () => {
    const chips = deriveCapabilityChips(info({ inputModalities: ['text', 'image'] }))
    expect(chips.map((c) => c.key)).toEqual(['vision'])
  })

  it('servesImageGen yields Generation; adding servesImageEdit adds Edit', () => {
    expect(
      deriveCapabilityChips(
        info({ outputModalities: ['image'], imageRateMicroUsdc: 100000, servesImageGen: true }),
      ).map((c) => c.key),
    ).toEqual(['generation'])
    expect(
      deriveCapabilityChips(
        info({
          outputModalities: ['image'],
          imageRateMicroUsdc: 100000,
          servesImageGen: true,
          imageEditRateMicroUsdc: 100000,
          servesImageEdit: true,
        }),
      ).map((c) => c.key),
    ).toEqual(['generation', 'edit'])
  })

  it('in-loop image-tool rates yield a single Image tools chip, separate from the dedicated-route Generation/Edit signals', () => {
    // Both in-loop tools → one chip, not two.
    expect(
      deriveCapabilityChips(
        info({ imageToolRateMicroUsdc: 100000, imageEditToolRateMicroUsdc: 100000 }),
      ).map((c) => c.key),
    ).toEqual(['image-tools'])
    // Only the in-loop generation rate → still one chip.
    expect(
      deriveCapabilityChips(info({ imageToolRateMicroUsdc: 100000 })).map((c) => c.key),
    ).toEqual(['image-tools'])
    // Dedicated-route generation (servesImageGen) must NOT produce the image-tools
    // chip — deliberately separate signals (stream/operator-details.ts).
    const dedicated = deriveCapabilityChips(
      info({ outputModalities: ['image'], imageRateMicroUsdc: 100000, servesImageGen: true }),
    ).map((c) => c.key)
    expect(dedicated).toContain('generation')
    expect(dedicated).not.toContain('image-tools')
  })

  it('Reasoning/Tools only when advertised — explicit false and absent yield no chip', () => {
    expect(
      deriveCapabilityChips(info({ reasoning: { supported: true }, toolUse: true })).map(
        (c) => c.key,
      ),
    ).toEqual(['reasoning', 'tools'])
    expect(deriveCapabilityChips(info({ toolUse: false }))).toEqual([])
    expect(deriveCapabilityChips(info({ reasoning: { supported: false } }))).toEqual([])
  })

  it('allowlisted tags only — canonical labels regardless of case, nsfw a neutral classification, unknown dropped, cross-case de-duped, declared order kept', () => {
    const chips = deriveCapabilityChips(
      info({ tags: ['NsFw', 'CoDe', 'UNCENSORED', 'totally-unknown', 'nsfw', 'X-Ray'] }),
    )
    expect(chips.map((c) => c.key)).toEqual(['nsfw', 'code', 'uncensored', 'x-ray'])
    expect(chips.map((c) => c.label)).toEqual(['Nsfw', 'Code', 'Uncensored', 'X-ray'])
    // nsfw is now a muted classification, not a destructive warning: no chip
    // carries `warning`, and nsfw declares its own leading glyph (Flame).
    expect(chips.find((c) => c.key === 'nsfw')?.warning).toBe(false)
    expect(chips.find((c) => c.key === 'nsfw')?.icon).toBeDefined()
    expect(chips.find((c) => c.key === 'code')?.warning).toBe(false)
    expect(chips.find((c) => c.key === 'uncensored')?.warning).toBe(false)
  })
})

describe('deriveOperatorWeightsChip', () => {
  const digest = `sha256:${'a'.repeat(64)}`

  it('renders a short digest chip (first 8 hex) with no caution when the row agrees', () => {
    expect(deriveOperatorWeightsChip(info({ weightsDigest: digest }), false, true)).toEqual({
      kind: 'digest',
      short: 'aaaaaaaa',
      full: digest,
      caution: false,
      conflict: false,
      href: null,
    })
  })

  it('caution-styles a reachable operator when the row is in a true mismatch', () => {
    const chip = deriveOperatorWeightsChip(info({ weightsDigest: digest }), true, true)
    expect(chip).toMatchObject({ kind: 'digest', caution: true })
  })

  it('does NOT caution-style a non-ok operator even on a mismatch row (stale digest not flagged)', () => {
    const chip = deriveOperatorWeightsChip(info({ weightsDigest: digest }), true, false)
    expect(chip).toMatchObject({ kind: 'digest', caution: false })
  })

  it('renders an unverifiable label carrying the enum reason when present', () => {
    expect(
      deriveOperatorWeightsChip(
        info({ weightsUnverifiable: true, weightsUnverifiableReason: 'no_local_weights' }),
        false,
        true,
      ),
    ).toEqual({ kind: 'unverifiable', reason: 'no_local_weights' })
  })

  it('renders an unverifiable label with no reason (deep path not yet fetched)', () => {
    expect(deriveOperatorWeightsChip(info({ weightsUnverifiable: true }), false, true)).toEqual({
      kind: 'unverifiable',
      reason: undefined,
    })
  })

  it('renders nothing for a pre-feature/unknown operator (no digest, not unverifiable) or null info', () => {
    expect(deriveOperatorWeightsChip(info({}), false, true)).toBeNull()
    expect(deriveOperatorWeightsChip(null, true, true)).toBeNull()
  })

  it('prefers the digest chip over the unverifiable label when a digest is present', () => {
    const chip = deriveOperatorWeightsChip(
      info({ weightsDigest: digest, weightsUnverifiable: true }),
      false,
      true,
    )
    expect(chip?.kind).toBe('digest')
  })

  it('carries the deep-only trust tier onto the digest chip when the drill-in filled it', () => {
    const chip = deriveOperatorWeightsChip(
      info({ weightsDigest: digest, weightsDigestTrust: 'node_supervised' }),
      false,
      true,
    )
    expect(chip).toMatchObject({ kind: 'digest', trust: 'node_supervised' })
  })

  it('leaves trust undefined before the drill-in fetch resolves', () => {
    const chip = deriveOperatorWeightsChip(info({ weightsDigest: digest }), false, true)
    expect(chip).toMatchObject({ kind: 'digest', trust: undefined })
  })

  it('carries the registry verdict alongside the tier — they are orthogonal', () => {
    // The tier says how the digest was produced, the verdict says whether an
    // independent party publishes it. The tooltip states both, so the chip has
    // to carry both.
    const chip = deriveOperatorWeightsChip(
      info({
        weightsDigest: digest,
        weightsDigestTrust: 'runtime_attested',
        weightsRegistryMatch: 'matched',
      }),
      false,
      true,
    )
    expect(chip).toMatchObject({
      kind: 'digest',
      trust: 'runtime_attested',
      registryMatch: 'matched',
    })
  })
})

describe('weightsTrustLabel', () => {
  it('labels every provenance tier the node can emit', () => {
    // Keep this exhaustive against config.WeightsTrust* on the node. An
    // unlabelled tier renders as NO clause — the same chip a pre-feature node
    // gets — so a missing case makes a STRONG tier read as weaker than
    // operator_pinned, which does get one. That is what happened to
    // runtime_attested when the node grew it.
    expect(weightsTrustLabel('node_supervised')).toBe('node-verified locally')
    expect(weightsTrustLabel('runtime_attested')).toBe('runtime-verified when last checked')
    expect(weightsTrustLabel('operator_declared')).toBe('operator-declared file')
    expect(weightsTrustLabel('operator_pinned')).toBe('operator-declared pin, not locally verified')
  })

  it('returns undefined for an unknown or missing tier (pre-drill-in / older node)', () => {
    expect(weightsTrustLabel(undefined)).toBeUndefined()
    expect(weightsTrustLabel('something_future')).toBeUndefined()
  })
})

describe('huggingFaceBlobUrl', () => {
  it('links to the matched artifact at the pinned revision', () => {
    expect(huggingFaceBlobUrl('hf:unsloth/Qwen3-8B-GGUF@abc123', 'Qwen3-8B-Q8_0.gguf')).toBe(
      'https://huggingface.co/unsloth/Qwen3-8B-GGUF/blob/abc123/Qwen3-8B-Q8_0.gguf',
    )
  })

  it('defaults the revision to main, matching the node-side lookup', () => {
    expect(huggingFaceBlobUrl('hf:org/repo', 'model.gguf')).toBe(
      'https://huggingface.co/org/repo/blob/main/model.gguf',
    )
  })

  it('keeps path separators structural while escaping each segment', () => {
    // Encoding the slashes would 404 every artifact in a subdirectory; not
    // encoding the segments would break on a space or a '#'.
    expect(huggingFaceBlobUrl('hf:org/repo', 'split/part 1.gguf')).toBe(
      'https://huggingface.co/org/repo/blob/main/split/part%201.gguf',
    )
  })

  it('yields no link without BOTH a matched path and an hf: source', () => {
    // A mismatch/unchecked verdict carries no path, and a link to a page that
    // cannot settle the claim is worse than no link — the model-card link
    // elsewhere in the panel already covers "show me the repo".
    expect(huggingFaceBlobUrl('hf:org/repo', undefined)).toBeNull()
    expect(huggingFaceBlobUrl(undefined, 'model.gguf')).toBeNull()
    expect(huggingFaceBlobUrl('https://example.com/model', 'model.gguf')).toBeNull()
  })
})

describe('weightsToneFor', () => {
  const tone = (trust: string | undefined, alert = false) => weightsToneFor(trust, alert).tone
  const icon = (trust: string | undefined, alert = false) => weightsToneFor(trust, alert).Icon

  it('paints emerald ONLY for the tiers where a process hashed local bytes', () => {
    // The whole point of differentiating: node_supervised and runtime_attested
    // mean somebody actually looked. operator_declared and operator_pinned do
    // not, and rendering all four in one grey made a typed-in string look like
    // a node hashing its own served file.
    expect(tone('node_supervised')).toContain('emerald')
    expect(tone('runtime_attested')).toContain('emerald')
    expect(tone('operator_declared')).not.toContain('emerald')
    expect(tone('operator_pinned')).not.toContain('emerald')
    expect(tone(undefined)).not.toContain('emerald')
  })

  it('reserves amber for contradictions, and lets them override even the strongest tier', () => {
    // A contradicted node_supervised is not a green state.
    expect(tone('node_supervised', true)).toContain('amber')
    expect(tone('operator_pinned', true)).toContain('amber')
    expect(icon('node_supervised', true)).toBe(icon('operator_pinned', true))
  })

  it('does not spend the alarm colour on a mere pin', () => {
    // operator_pinned is unverified, not alarming. Painting it amber would blunt
    // the colour where a real contradiction needs it — but its icon still has to
    // differ from the tiers that did hash something.
    expect(tone('operator_pinned')).not.toContain('amber')
    expect(icon('operator_pinned')).not.toBe(icon('node_supervised'))
    expect(icon('operator_pinned')).not.toBe(icon('operator_declared'))
  })
})

describe('retentionToneFor', () => {
  const tone = (t: string) => retentionToneFor(retentionCopy(t)!).tone
  const icon = (t: string) => retentionToneFor(retentionCopy(t)!).Icon

  // The tiers are ordered by evidence, so a single green-to-red ramp over that
  // order paints `no_upstream` — where the prompt reaches nobody — worse than
  // `upstream_confirmed`, where it is shipped to a third party. The two pairs
  // below are the ones such a ramp gets wrong, so they are the ones asserted:
  // far-apart ranks that must share a glyph, adjacent ranks that must not.
  it('crosses colour and glyph on independent axes rather than following rank', () => {
    // Ranks 0 and 3: same destination, so the same glyph — and the difference
    // between them IS the attestation, so the colour has to carry it.
    expect(icon('tee_attested')).toBe(icon('no_upstream'))
    expect(tone('tee_attested')).toContain('emerald')
    expect(tone('no_upstream')).not.toContain('emerald')

    // Ranks 1 and 4: same destination again, opposite evidence.
    expect(icon('upstream_confirmed')).toBe(icon('operator_declared'))
    expect(tone('upstream_confirmed')).toContain('emerald')
    expect(tone('operator_declared')).not.toContain('emerald')

    // Ranks 3 and 4 are adjacent and share an evidence class, so they must be
    // told apart by the glyph and NOT by the colour.
    expect(tone('no_upstream')).toBe(tone('operator_declared'))
    expect(icon('no_upstream')).not.toBe(icon('operator_declared'))
  })

  // The relations above are all `icon(a) === icon(b)` / `!==`, which a BIJECTIVE
  // swap of the two components preserves exactly — every glyph on screen inverts
  // and every assertion still holds. Pinning the components by name is what
  // makes the swap visible, and `glyph` must track the component rather than
  // re-deriving the predicate, or the marker and the icon can disagree.
  it('names the glyph components, and the DOM marker follows the resolved one', () => {
    expect(icon('tee_attested')).toBe(HardDrive)
    expect(icon('no_upstream')).toBe(HardDrive)
    expect(icon('upstream_confirmed')).toBe(EyeOff)
    expect(icon('upstream_enforced')).toBe(EyeOff)
    expect(icon('operator_declared')).toBe(EyeOff)

    // The marker pinned to LITERALS per tier. Deriving the expectation as
    // `Icon === HardDrive ? 'local' : 'leaves'` copies the production expression
    // byte-for-byte and evaluates it on the production-returned Icon, so
    // expected and actual are one expression read twice — it stayed green when
    // `glyph` was re-derived from `copy.staysLocal`, the exact coupling it was
    // written to forbid.
    const glyph = (t: string) => retentionToneFor(retentionCopy(t)!).glyph
    expect(RETENTION_TIERS.map(glyph)).toEqual([
      'local', // tee_attested
      'leaves', // upstream_attested
      'leaves', // upstream_confirmed
      'leaves', // upstream_enforced
      'local', // no_upstream
      'leaves', // operator_declared
    ])
  })

  // The muted branch pinned POSITIVELY. Every other colour assertion is a ban on
  // the literal `emerald`, which `text-green-600` satisfies — so the two tiers
  // backed by nothing checkable could be painted a reassuring green and the
  // evidence axis would collapse with the suite green.
  it('paints the unbacked tiers muted, not merely non-emerald', () => {
    for (const t of ['no_upstream', 'operator_declared'] as const) {
      expect(tone(t), t).toBe('text-muted-foreground')
    }
    for (const t of [
      'tee_attested',
      'upstream_attested',
      'upstream_confirmed',
      'upstream_enforced',
    ] as const) {
      expect(tone(t), t).toBe('text-emerald-700 dark:text-emerald-300')
    }
  })

  // Pinned to a literal tier list, not derived from `mechanismBacked`. The loop
  // this replaced compared `tone(t).includes('emerald')` against
  // `retentionCopy(t)!.mechanismBacked` — but `tone` is COMPUTED from that same
  // field, so expected and actual were one value read twice and the loop could
  // not fail. Measured: flipping a tier's flag left it green.
  it('paints emerald exactly where a mechanism enforces the claim per request', () => {
    const emerald = RETENTION_TIERS.filter((t) => tone(t).includes('emerald'))
    expect(emerald).toEqual([
      'tee_attested',
      'upstream_attested',
      'upstream_confirmed',
      'upstream_enforced',
    ])
  })

  // Amber is the contradiction colour in this panel. Retention carries no
  // contradiction signal — no peer corroborates it the way peers corroborate a
  // weights digest — so spending amber on "unverified" here would blunt it on
  // the badge beside it, where a real conflict needs it.
  it('never spends the alarm colour, because nothing here can contradict', () => {
    for (const t of RETENTION_TIERS) {
      expect(tone(t), t).not.toContain('amber')
    }
    // The `destructive` half that used to sit here was a negative pinned to a
    // literal this function has never produced — unfalsifiable under any
    // mutation of it. `amber` is the live one: it is the colour the weights
    // badge next door spends on contradictions, so it is the one this badge can
    // plausibly drift into.
  })
})

// The three-way split behind the badge. Asserted here rather than only through a
// full ModelPicker render, because two of the three branches mean "we have no
// answer for a reason that is not the operator's silence" — and those are the
// ones a rendering test naturally never sets up.
describe('deriveOperatorRetentionChip', () => {
  it('returns the tier for every value this build knows', () => {
    for (const t of RETENTION_TIERS) {
      // Both verdicts true, so neither tier that claims a check is demoted here
      // — this case is about the vocabulary, and the demotions have their own
      // blocks below.
      const chip = deriveOperatorRetentionChip(t, true, true, true)
      expect(chip?.kind, t).toBe('tier')
      expect(chip?.kind === 'tier' && chip.copy, t).toBe(retentionCopy(t))
      expect(chip?.kind === 'tier' && chip.tier, t).toBe(t)
    }
  })

  // The lie a node could tell. `tee_attested` is the only tier whose copy claims
  // EVIDENCE ("attested by hardware, not promised") and the node emits it for
  // any tee.mode that is not "none" — `stub` included — with nothing checking
  // anything. Unverified, it must not render as itself.
  it('demotes an unverified tee_attested to no_upstream', () => {
    const chip = deriveOperatorRetentionChip('tee_attested', true, false, true)
    expect(chip?.kind === 'tier' && chip.tier).toBe('no_upstream')
    expect(chip?.kind === 'tier' && chip.copy).toBe(retentionCopy('no_upstream'))
  })

  // The demotion target is not the neutral chip, and that is the point: the two
  // tiers are one claim split across the module's two axes. `no_upstream` keeps
  // the destination half the operator is entitled to assert and drops only the
  // evidence half nothing supports — so the glyph must survive and the colour
  // must not.
  it('keeps the destination claim and drops only the evidence claim', () => {
    const demoted = deriveOperatorRetentionChip('tee_attested', true, false, false)
    const attested = deriveOperatorRetentionChip('tee_attested', true, true, false)
    expect(demoted?.kind).toBe('tier')
    expect(attested?.kind).toBe('tier')
    if (demoted?.kind !== 'tier' || attested?.kind !== 'tier') return
    expect(demoted.copy.staysLocal).toBe(attested.copy.staysLocal)
    expect(retentionToneFor(demoted.copy).Icon).toBe(retentionToneFor(attested.copy).Icon)
    expect(retentionToneFor(demoted.copy).tone).not.toContain('emerald')
    expect(retentionToneFor(attested.copy).tone).toContain('emerald')
  })

  // Only the two tiers that claim a check are touched. A verdict this browser
  // does not have says nothing about an upstream's zero-retention posture, so
  // demoting the others would punish honesty on evidence that was never about
  // them.
  it('leaves every other tier alone when nothing is attested', () => {
    for (const t of RETENTION_TIERS.filter(
      (x) => x !== 'tee_attested' && x !== 'upstream_attested',
    )) {
      const chip = deriveOperatorRetentionChip(t, true, false, false)
      expect(chip?.kind === 'tier' && chip.tier, t).toBe(t)
    }
  })

  // SPEC § 3c: shown only when this browser verified the node AND its verdict
  // shows the upstream appraisal, else unknown. Each half alone is not enough.
  it('shows upstream_attested only on both verdicts, and the unstated chip otherwise', () => {
    const shown = deriveOperatorRetentionChip('upstream_attested', true, true, true)
    expect(shown?.kind === 'tier' && shown.tier).toBe('upstream_attested')
    for (const [tee, upstream] of [
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(
        deriveOperatorRetentionChip('upstream_attested', true, tee, upstream)?.kind,
        `${tee}/${upstream}`,
      ).toBe('unstated')
    }
  })

  // Absent and INVENTED must reach the same place. The second is the one that
  // matters: the field is node-authored, so a tier this build has never heard of
  // is either a newer node or an operator's invention, and a UI cannot tell them
  // apart. Both honestly mean "unknown".
  it('returns the unstated chip for an absent, empty, or invented tier', () => {
    for (const v of [undefined, '', 'mathematically_impossible_to_retain', 'TEE_ATTESTED']) {
      expect(deriveOperatorRetentionChip(v, true, true, true)?.kind, String(v)).toBe('unstated')
    }
  })

  // The gate that keeps "unknown" from being said about an operator nobody
  // asked. `undefined` reaches this function identically whether the node stated
  // nothing or whether we never got an answer — an unreachable operator, one
  // still probing off persisted state, or a row with no modelInfo at all. Saying
  // "not stated" there describes a conversation that did not happen, and it is
  // the failure this whole parameter exists for: before the chip rendered
  // anything, all four causes were harmlessly identical.
  it('renders nothing at all when the operator was never successfully asked', () => {
    for (const v of [undefined, 'upstream_enforced']) {
      expect(deriveOperatorRetentionChip(v, false, true, true), String(v)).toBeNull()
    }
  })
})

describe('weightsRegistryLabel', () => {
  it('labels the two conclusive registry verdicts', () => {
    expect(weightsRegistryLabel('matched')).toBe('matches its source repo')
    expect(weightsRegistryLabel('mismatch')).toBe('not published by its source repo')
  })

  it('says nothing for an unchecked, missing, or unknown verdict', () => {
    // "We didn't look" must read as neither corroboration nor accusation.
    expect(weightsRegistryLabel('unchecked')).toBeUndefined()
    expect(weightsRegistryLabel(undefined)).toBeUndefined()
    expect(weightsRegistryLabel('something_future')).toBeUndefined()
  })
})

describe('useDeepWeightsDigest', () => {
  function makeOperator(id: bigint, baseUrl: string): RoutableNode {
    return {
      id,
      nodeId: 0n,
      ownerAddr: 'A'.padEnd(58, 'A'),
      signingAddr: 'B'.padEnd(58, 'B'),
      signingPubKey: new Uint8Array(32),
      nfdAppId: 0n,
      baseUrl,
    }
  }

  // `builtinTools` is optional HERE only; it is required on the real type so a
  // production construction site cannot forget it. Defaulting to none keeps
  // every case in this file testing what it names — the egress caveat has its
  // own cases, which pass the field explicitly.
  type ServingOperatorInput = Omit<UniqueModelRow['servingOperators'][number], 'builtinTools'> & {
    builtinTools?: readonly ZsBuiltinToolEntry[]
  }
  function makeRow(inputs: ServingOperatorInput[]): UniqueModelRow {
    const servingOperators: UniqueModelRow['servingOperators'] = inputs.map((s) => ({
      ...s,
      builtinTools: s.builtinTools ?? [],
    }))
    const first = servingOperators[0]!
    return {
      modelId: 'gemma',
      displayModelId: 'gemma',
      identityBasis: 'id',
      defaultOperator: first.operator,
      defaultModelInfo: first.modelInfo,
      defaultBuiltinTools: [],
      defaultReachability: first.reachability,
      servingOperators,
      weightsMismatch: false,
      teeAttestedOnly: false,
    }
  }

  function Wrapper({ children }: { children: ReactNode }) {
    const [client] = useState(
      () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    )
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }

  beforeEach(() => {
    fetchModelDeepDetails.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('fetches per reachable ("ok") operator and keys the result map by operator id', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    fetchModelDeepDetails.mockImplementation(async (baseUrl: string) => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsDigestTrust:
        baseUrl === 'http://op1.example' ? 'node_supervised' : 'operator_declared',
    }))
    const row = makeRow([
      {
        operator: op1,
        modelId: 'gemma',
        modelIds: ['gemma'],
        modelInfo: info({}),
        reachability: 'ok',
      },
      {
        operator: op2,
        modelId: 'gemma',
        modelIds: ['gemma'],
        modelInfo: info({}),
        reachability: 'ok',
      },
    ])

    const { result } = renderHook(() => useDeepWeightsDigest(row), { wrapper: Wrapper })

    await waitFor(() => expect(fetchModelDeepDetails).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(result.current.get('1')?.info?.weightsDigestTrust).toBe('node_supervised'),
    )
    expect(result.current.get('2')?.info?.weightsDigestTrust).toBe('operator_declared')
    // Settled, so neither is still in flight — this is what lets the summary
    // tell "checking provenance" apart from "this node reported none".
    expect(result.current.get('1')?.pending).toBe(false)
  })

  // What the answer's signature is checked against: a wrong id or key here
  // empties the panel for every honest node.
  it('names the serving node, its on-chain key and the payer’s deployment', async () => {
    const deployment = new Uint8Array(32).fill(5)
    vi.mocked(payerDeployment).mockResolvedValue(deployment)
    fetchModelDeepDetails.mockResolvedValue(null)
    const operator = {
      ...makeOperator(3n, 'http://op3.example'),
      nodeId: 2n,
      signingPubKey: new Uint8Array(32).fill(6),
    }
    const row = makeRow([
      {
        operator,
        modelId: 'gemma',
        modelIds: ['gemma'],
        modelInfo: info({}),
        reachability: 'ok',
      },
    ])

    renderHook(() => useDeepWeightsDigest(row), { wrapper: Wrapper })

    await waitFor(() => expect(fetchModelDeepDetails).toHaveBeenCalledTimes(1))
    expect(fetchModelDeepDetails.mock.calls[0]?.[1]).toEqual({
      op: 3,
      node: 2,
      signingKey: operator.signingPubKey,
      deployment,
    })
  })

  // The answer is kept for ten minutes, so a failed read cached as one would
  // blank the panel that long.
  it('does not keep a failed deployment read as the node’s answer', async () => {
    vi.mocked(payerDeployment)
      .mockRejectedValueOnce(new Error('algod down'))
      .mockResolvedValue(new Uint8Array(32).fill(5))
    fetchModelDeepDetails.mockResolvedValue(info({ weightsDigestTrust: 'node_supervised' }))
    const row = makeRow([
      {
        operator: makeOperator(4n, 'http://op4.example'),
        modelId: 'gemma',
        modelIds: ['gemma'],
        modelInfo: info({}),
        reachability: 'ok',
      },
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const first = renderHook(() => useDeepWeightsDigest(row), { wrapper })
    await waitFor(() => expect(first.result.current.get('4')?.pending).toBe(false))
    expect(first.result.current.get('4')?.info).toBeNull()
    first.unmount()

    const second = renderHook(() => useDeepWeightsDigest(row), { wrapper })
    await waitFor(() =>
      expect(second.result.current.get('4')?.info?.weightsDigestTrust).toBe('node_supervised'),
    )
  })

  it('never fetches for a non-"ok" serving operator (failing/incompatible/no-relay/probing)', async () => {
    const opOk = makeOperator(1n, 'http://ok.example')
    const opFailing = makeOperator(2n, 'http://failing.example')
    fetchModelDeepDetails.mockResolvedValue({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsDigestTrust: 'node_supervised',
    })
    const row = makeRow([
      {
        operator: opOk,
        modelId: 'gemma',
        modelIds: ['gemma'],
        modelInfo: info({}),
        reachability: 'ok',
      },
      {
        operator: opFailing,
        modelId: 'gemma',
        modelIds: ['gemma'],
        modelInfo: info({}),
        reachability: 'failing',
      },
    ])

    renderHook(() => useDeepWeightsDigest(row), { wrapper: Wrapper })

    await waitFor(() => expect(fetchModelDeepDetails).toHaveBeenCalledTimes(1))
    expect(fetchModelDeepDetails.mock.calls[0]?.[0]).toBe('http://ok.example')
    // Give any accidental fetch for the failing operator a chance to fire
    // before asserting it never did.
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchModelDeepDetails).toHaveBeenCalledTimes(1)
    expect(fetchModelDeepDetails.mock.calls.some((c) => c[0] === 'http://failing.example')).toBe(
      false,
    )
  })
})

describe('teeAttestationChip', () => {
  const st = (over: Partial<TeeAttestationState> = {}): TeeAttestationState => ({
    status: 'attested',
    mode: 'dstack-tdx',
    at: 0,
    ...over,
  })
  const STATUSES = ['attested', 'verified', 'failed', 'unchecked', 'pending'] as const
  const chip = (status: (typeof STATUSES)[number]) => teeAttestationChip(st({ status }))

  // Colour and glyph both carry meaning and neither reaches a screen reader or
  // survives greyscale, so the WORD has to separate every state on its own.
  it('gives each state its own word', () => {
    const words = STATUSES.map((s) => chip(s).word)
    expect(new Set(words).size).toBe(STATUSES.length)
  })

  // The `recheck` spelling of `pending`. A node the browser attested a moment
  // ago and is checking again — after a rotation or a reload — read as though
  // it had LOST something when the badge dropped from green to "checking".
  // It reports history, never a claim, so it must not move any other state and
  // must not turn anything emerald.
  it('says re-checking, not checking, for a node attested before', () => {
    expect(teeAttestationChip(st({ status: 'pending' }), true).word).toBe('re-checking')
    expect(teeAttestationChip(st({ status: 'pending' }), false).word).toBe('checking')
  })

  it('cannot upgrade any state, least of all into emerald', () => {
    for (const status of STATUSES) {
      const off = teeAttestationChip(st({ status }))
      const on = teeAttestationChip(st({ status }), true)
      expect(on.emerald).toBe(off.emerald)
      // Only `pending` may differ at all.
      if (status !== 'pending') expect(on).toEqual(off)
    }
  })

  // Pinned to a LITERAL list rather than derived from `chip.emerald`, which is
  // the value under test: deriving it would compare the production expression
  // against itself and stay green however the states were reassigned.
  it('paints emerald on the attested state and nothing else', () => {
    expect(STATUSES.filter((s) => chip(s).tone.includes('emerald'))).toEqual(['attested'])
    expect(STATUSES.filter((s) => chip(s).emerald)).toEqual(['attested'])
  })

  // THE assertion in this block. `verified`-without-`attested` is real
  // confidential silicon running software nobody published — what an attacker
  // gets for the price of a CVM — and while it is on screen the retention chip
  // beside it is saying "attested by hardware" on the node's own say-so. Muting
  // it would leave that contradiction unmarked, so it must carry the alarm
  // colour, exactly like an outright failure.
  it('spends the alarm colour where the node’s claim outruns what was confirmed', () => {
    expect(STATUSES.filter((s) => chip(s).tone.includes('amber'))).toEqual(['verified', 'failed'])
  })

  // The two no-verdict states are about US — our collateral source, our relay,
  // our fetch. Painting our outage as the operator's fault would accuse every
  // confidential node at once the next time Intel's PCS has a bad minute.
  it('paints the two no-verdict states muted, not merely non-emerald', () => {
    for (const s of ['unchecked', 'pending'] as const) {
      expect(chip(s).tone, s).toBe('text-muted-foreground')
    }
  })

  it('names the glyph components', () => {
    expect(chip('attested').Icon).toBe(Cpu)
    expect(chip('verified').Icon).toBe(AlertTriangle)
    expect(chip('failed').Icon).toBe(AlertTriangle)
    expect(chip('unchecked').Icon).toBe(CircleDashed)
    expect(chip('pending').Icon).toBe(CircleDashed)
  })

  // The failure tag is the only thing separating "this operator is on an
  // unpublished build" from "their key rotated mid-check", and a browser has no
  // server log for the payer to read instead.
  it('names the failure tag and the broken compose rules', () => {
    const c = teeAttestationChip(
      st({
        status: 'failed',
        verdict: teeVerdict({
          pass: false,
          failureTag: 'measurement_mismatch',
          composeViolations: ['root_backdoor_env', 'node_image'],
        }),
      }),
    )
    expect(c.detail).toContain('measurement_mismatch')
    expect(c.detail).toContain('root_backdoor_env')
    expect(c.detail).toContain('node_image')
  })

  // Each reason names what failed on OUR side precisely enough to act on: an
  // unreachable bundle is the operator's endpoint, a collateral outage is
  // neither and clears on its own.
  it.each([
    ['collateral_unreachable', 'certificate-status'],
    ['evidence_unreachable', 'attestation endpoint'],
  ] as const)('explains the unchecked reason %s', (reason, needle) => {
    const c = teeAttestationChip(st({ status: 'unchecked', reason }))
    expect(c.detail).toContain(needle)
    // And never as an accusation: the sentence has to say whose gap it is.
    expect(c.detail).toContain('not a finding about the operator')
  })

  // A pre-9.9 node needs an upgrade, not suspicion, so it gets its own words —
  // but it is still a refusal, so nothing else about the chip may soften.
  it('names an out-of-date node without softening the refusal', () => {
    const failed = (failureTag: string) =>
      teeAttestationChip(st({ status: 'failed', verdict: teeVerdict({ pass: false, failureTag }) }))
    const stale = failed('aux_binding_absent')
    const generic = failed('measurement_mismatch')
    expect(stale.label).toBe('Node software out of date')
    expect(stale.detail).toContain('The operator needs to update the node.')
    expect(stale.word).toBe('unattested')
    expect(stale.emerald).toBe(false)
    expect(stale.tone).toBe(generic.tone)
    expect(stale.Icon).toBe(generic.Icon)
    expect(generic.label).not.toBe(stale.label)
    // The other aux tags are a sibling's quote or an unsigned catalog, not an
    // old release; calling them "out of date" would hide what they are.
    for (const tag of [
      'aux_binding_mismatch',
      'happ_preimage_missing',
      'happ_preimage_invalid',
    ] as const) {
      expect(failed(tag).label, tag).toBe('Hardware attestation failed')
    }
  })

  // A refused upstream is not a hardware failure, and saying so would send the
  // reader looking at the wrong party. Still a refusal in every other respect.
  it('names an unverifiable upstream without softening the refusal', () => {
    const failed = (failureTag: string) =>
      teeAttestationChip(
        st({
          status: 'failed',
          verdict: teeVerdict({
            pass: false,
            checks: { osImage: true, composeRelease: true },
            failureTag,
          }),
        }),
      )
    const upstream = failed('posture_upstream_unverifiable')
    const generic = failed('measurement_mismatch')
    expect(upstream.label).toBe('Upstream not verifiable')
    expect(upstream.word).toBe('unattested')
    expect(upstream.emerald).toBe(false)
    expect(upstream.tone).toBe(generic.tone)
    expect(upstream.Icon).toBe(generic.Icon)
    // A posture that could not be read says nothing about an upstream — it may
    // not even name one — so it keeps the generic copy.
    expect(failed('posture_preimage_invalid').label).toBe('Hardware attestation failed')
  })

  // Whether the model on the card is in the node's signed model list.
  describe('the attested model set', () => {
    const attested = (ids: string[] | undefined, modelId?: string) =>
      teeAttestationChip(
        st({
          status: 'attested',
          verdict: teeVerdict({ attestedModelIds: ids }),
        }),
        false,
        modelId,
      ).detail

    it('says so when the model is in the signed set', () => {
      const d = attested(['qwen3-30b', 'glm-4.6'], 'glm-4.6')
      expect(d).toContain('glm-4.6 is on it')
    })

    it('says so when it is not, without calling it a failure', () => {
      const d = attested(['qwen3-30b'], 'glm-4.6')
      expect(d).toContain('glm-4.6 is not on it')
      // An honest node that added a model is outside its signed list until it
      // re-signs, so the sentence has to offer that reading.
      expect(d).toContain('normal for up to half an hour after the node adds a model or restarts')
    })

    // `[]` is a signed empty list, which a node also mints while loading at
    // boot. It gets the same sentence as any other miss.
    it('treats an empty signed set as a miss, not as unknown', () => {
      expect(attested([], 'glm-4.6')).toContain('glm-4.6 is not on it')
    })

    // Model ids are exact strings everywhere else; the signature covers the
    // id it names and no other spelling of it.
    it('matches the signed id exactly, case included', () => {
      expect(attested(['glm-4.6'], 'GLM-4.6')).toContain('GLM-4.6 is not on it')
    })

    // Absent means no signed list reached the card. Every passing verdict
    // carries one today; this guards a future verifier that passes without.
    it('says nothing when no verified list reached us', () => {
      expect(attested(undefined, 'glm-4.6')).not.toContain('is not on it')
      expect(attested(undefined, 'glm-4.6')).not.toContain('is on it')
    })

    // The card can render before the id is threaded through; silence beats a
    // sentence with `undefined` in it.
    it('says nothing without a model to ask about', () => {
      expect(attested(['glm-4.6'], undefined)).not.toContain('on it')
    })

    // These test the sentence as a pure function. That ModelDetail passes the
    // viewed node's model id to the badge is pinned by a render of the real
    // card in model-picker.test.tsx ("…says whether this node signed the
    // model").

    // The prose may never move the verdict — same rule as `recheck`.
    it('cannot change the state, the tone or the glyph', () => {
      const bare = teeAttestationChip(st({ status: 'attested' }), false)
      const withNote = teeAttestationChip(
        st({
          status: 'attested',
          verdict: teeVerdict({ attestedModelIds: [] }),
        }),
        false,
        'glm-4.6',
      )
      expect(withNote.word).toBe(bare.word)
      expect(withNote.tone).toBe(bare.tone)
      expect(withNote.emerald).toBe(bare.emerald)
      expect(withNote.Icon).toBe(bare.Icon)
    })
  })
})
