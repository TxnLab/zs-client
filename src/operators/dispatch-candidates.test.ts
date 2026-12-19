import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./relay-decision.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./relay-decision.ts')>()),
  resolveRelayDecision: () => ({ mode: 'direct' }),
}))

import { PROTO_VERSION } from '@txnlab/zs-proto/wire'
import {
  ENDPOINT_IMAGES,
  ENDPOINT_RESPONSES,
  SORT_LATENCY,
  SORT_PRICE,
  SORT_THROUGHPUT,
} from '@txnlab/zs-proto/selection'
import type { ActiveOperatorBinding } from './active-binding.ts'
import { rowServesWireId, uniqueModelsFromCatalog } from './catalog.ts'
import type { CatalogRow, Reachability } from './catalog.ts'
import type { ModelInfo } from '../stream/operator-details.ts'
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  setMaxImagesPerRequest,
} from '../stream/image-tool-budget.ts'
import {
  attestedServingFunding,
  resolveDispatchCandidates,
  selectedSignerUnderfunded,
  setAffordabilitySnapshot,
  setCatalogSnapshot,
} from './dispatch-candidates.ts'
import { __resetAutoModeMirrorForTests, setAutoModeMirror } from './auto-mode-binding.ts'
import { __resetLatencyForTests, recordDirectRtt } from './latency-store.ts'
import {
  setAllowStaging,
  setRequireTee,
  setUnifyEquivalentModels,
  setFavoriteOperators,
  setOnlyFavorites,
  setRoutingSort,
} from './routing-prefs.ts'
import { __resetTeeAttestationForTests, recordTeeVerdicts } from './tee-attestation.ts'
import { __resetTargetBackoffForTests, recordTargetOutcome } from './target-backoff.ts'
import { __resetExcludedNodesForTests, markNodeExcluded } from './excluded-nodes.ts'
import { fakeTeeStatus } from '../test/fake-discovery.ts'

function row(
  id: bigint,
  model: string,
  reachability: Reachability = 'ok',
  ttftMs = 0,
  tokensPerSec = 0,
): CatalogRow {
  const modelInfos = new Map<string, ModelInfo>([
    [model, { inputModalities: ['text'], outputModalities: ['text'], contextWindow: 128_000 }],
  ])
  return {
    operator: {
      id,
      nodeId: 0n,
      ownerAddr: `OWNER-${id}`,
      signingAddr: `SIGN-${id}`,
      signingPubKey: new Uint8Array(32),
      nfdAppId: 0n,
      baseUrl: `https://op${id}.example`,
      ttftEwmaMs: BigInt(ttftMs),
      tokensPerSecEwma: BigInt(tokensPerSec),
    },
    models: [model],
    modelInfos,
    builtinTools: [],
    reachability,
    protoVersion: PROTO_VERSION,
    lastResolvedAt: Date.now(),
  }
}

// A node whose /v1/zs/details catalog lists `n` models — `model` plus n-1 others.
// Only the SIZE matters to routing: catalogConfidence discounts a node's on-chain
// speed aggregates by how much other traffic could be diluting them.
function wideRow(id: bigint, model: string, n: number, ttftMs = 0, tokensPerSec = 0): CatalogRow {
  const r = row(id, model, 'ok', ttftMs, tokensPerSec)
  r.models = [model, ...Array.from({ length: n - 1 }, (_, i) => `${model}-other${i}`)]
  return r
}

// Like wideRow, but the n-1 other models are declared IMAGE-ONLY. The contract
// folds TTFT / tokens-per-sec solely on token-output settles, so those models can
// never have written to this node's aggregates: apparent breadth, not dilution.
function imageWideRow(
  id: bigint,
  model: string,
  n: number,
  ttftMs = 0,
  tokensPerSec = 0,
): CatalogRow {
  const r = wideRow(id, model, n, ttftMs, tokensPerSec)
  for (const other of r.models) {
    if (other === model) continue
    r.modelInfos.set(other, {
      inputModalities: ['text'],
      outputModalities: ['image'],
      contextWindow: 128_000,
    })
  }
  return r
}

function selectedBinding(operatorId: bigint, modelId: string): ActiveOperatorBinding {
  return {
    operatorId,
    nodeId: 0n,
    modelId,
    baseUrl: `https://op${operatorId}.example`,
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    outputModalities: ['text'],
    inputModalities: [],
  }
}

// A chat row that offers the in-loop zs_image_generation tool for `model`
// (non-zero imageToolRateMicroUsdc), separate from the dedicated /v1/images/*
// serves_image_gen / imageRateMicroUsdc (left unset).
function toolRow(id: bigint, model: string): CatalogRow {
  const r = row(id, model)
  r.modelInfos.set(model, {
    inputModalities: ['text'],
    outputModalities: ['text'],
    contextWindow: 128_000,
    imageToolRateMicroUsdc: 80_000,
  })
  return r
}

// A specific node of an operator (operator/node split): same operator id, a
// distinct node id + base url. `tool` makes that node offer the in-loop image
// tool for the model (non-zero imageToolRateMicroUsdc), like a sibling node that
// has an image backend wired up while another sibling doesn't.
function nodeRow(id: bigint, nodeId: bigint, model: string, opts?: { tool?: boolean }): CatalogRow {
  const r = opts?.tool ? toolRow(id, model) : row(id, model)
  r.operator = { ...r.operator, nodeId, baseUrl: `https://op${id}-n${nodeId}.example` }
  return r
}

// `getUnifyEquivalentModels()` is default-ON when the key is ABSENT (it tests
// `!== '0'`), so the cases below that assert un-pooled behavior have to pin it
// off rather than assume a clean store means off. Pinning it here — not only in
// afterEach — keeps that precondition independent of test order: it used to
// arrive only as the residue of the previous test's afterEach, which held
// exactly as long as nothing cleared localStorage between tests.
beforeEach(() => {
  setUnifyEquivalentModels(false)
})

afterEach(() => {
  setCatalogSnapshot([])
  setMaxImagesPerRequest(DEFAULT_MAX_IMAGES_PER_REQUEST)
  setFavoriteOperators(new Set())
  setOnlyFavorites(false)
  setAllowStaging(false)
  setRequireTee(false)
  setUnifyEquivalentModels(false)
  setRoutingSort('')
  setAffordabilitySnapshot(null)
  __resetAutoModeMirrorForTests()
  __resetLatencyForTests()
  __resetTargetBackoffForTests()
  __resetExcludedNodesForTests()
  __resetTeeAttestationForTests()
})

// A confidential-mode node with the registry's attested verdict about its
// current recipient.
function teeRow(id: bigint, model: string): CatalogRow {
  const r = row(id, model)
  return {
    ...r,
    tee: fakeTeeStatus(),
    ephemeralRecipient: `age1node${id}`,
  }
}

// A confidential-mode node whose evidence check could not run: our gap, but
// not a verdict anything may route on.
function uncheckedTeeRow(id: bigint, model: string): CatalogRow {
  return {
    ...teeRow(id, model),
    tee: fakeTeeStatus({ verified: false, failureTag: 'collateral_unreachable' }),
  }
}

// Folds the rows' verdicts into the display grace, as the catalog does once per
// published snapshot, so a later row between keys can still be shown.
function foldVerdicts(...rows: CatalogRow[]): void {
  recordTeeVerdicts(rows)
}

// The same node after its advertisement expired: the registry keeps the
// verdict but no recipient it could be about, so no binding.
function betweenKeys(r: CatalogRow): CatalogRow {
  return { ...r, ephemeralRecipient: undefined }
}

// A staging node (on-chain NodeRecord.staging set) — held out of routing unless
// the allow-staging toggle is on.
function stagingRow(id: bigint, model: string): CatalogRow {
  const r = row(id, model)
  r.operator = { ...r.operator, staging: 1 }
  return r
}

// Record `samples` identical network-RTT samples for a target node (operator/node
// 0), so its EWMA settles to `ms` with that sample count — enough to clear the
// LATENCY_MIN_SAMPLES confidence gate for the responsiveness score's RTT term.
function recordTargetRtt(operatorId: bigint, ms: number, samples = 2): void {
  for (let i = 0; i < samples; i++) recordDirectRtt(Number(operatorId), 0, ms)
}

describe('resolveDispatchCandidates', () => {
  it('returns just the selected binding when no catalog snapshot is mirrored', () => {
    const selected = selectedBinding(2n, 'm1')
    expect(resolveDispatchCandidates(selected)).toEqual([selected])
  })

  it('orders the selected operator first, then other model-serving peers', () => {
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // AFFINITY_PREFER pins the selected operator (2) first; the rest follow by id.
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
    // Each candidate is a usable binding (baseUrl resolved from the row).
    expect(candidates[1]).toMatchObject({
      operatorId: 1n,
      modelId: 'm1',
      nodeId: 0n,
      baseUrl: 'https://op1.example',
    })
  })

  it('excludes operators that do not serve the requested model', () => {
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'other-model')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n])
  })

  it('drops staging nodes by default, keeps production', () => {
    setCatalogSnapshot([row(1n, 'm1'), stagingRow(2n, 'm1'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n]) // staging op 2 excluded
  })

  it('drops a node proven malicious (excluded settle-group fraud), keeps the rest', () => {
    markNodeExcluded(2, 0) // operator 2, node 0 — handed a fraudulent settle group
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    // A hard DROP (unlike staging's toggle or backoff's demote): op 2 never
    // appears, even as a fallback, for this tab's lifetime.
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n])
  })

  // The primary scenario: the node the user was just talking to defrauded them,
  // so the ACTIVE binding is the excluded one (markNodeExcluded doesn't recompute
  // React state until the next catalog refresh). It must NOT be re-introduced as
  // the never-regress selection — route to healthy peers instead.
  it('never resurrects an excluded selected node; routes to healthy peers', () => {
    markNodeExcluded(2, 0)
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // op 2 (the excluded selection) must be absent, not pinned at the head.
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n])
  })

  // An excluded selection with no healthy peer yields NO candidate (the failover
  // loop's single-attempt fallback handles it) rather than routing back to the
  // proven-malicious node as the sole candidate.
  it('returns no candidate when the only serving node is the excluded selection', () => {
    markNodeExcluded(2, 0)
    setCatalogSnapshot([row(2n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates).toEqual([])
  })

  it('includes staging nodes when allowStaging is on', () => {
    setAllowStaging(true)
    setCatalogSnapshot([row(1n, 'm1'), stagingRow(2n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 2n]) // AFFINITY_PREFER pins 1, then 2
  })

  it('does not re-introduce a staging selected node (never-regress + preferred guards)', () => {
    // The user's selected node is the staging one, but the toggle is off: it must
    // not come back. This guards BOTH staging-aware spots in the shared-constraint
    // path: (1) the `preferred` seed must not float the staging selection, or
    // AFFINITY_PREFER would resurrect it ahead of production (selectTargets
    // staging-filters the candidate list, not the caller's preferred); (2) the
    // never-regress guard must not prepend it. Either one missing → op 2 reappears.
    setCatalogSnapshot([row(1n, 'm1'), stagingRow(2n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n]) // staging 2 stays out
  })

  // "Attested nodes only" has to hold at BOTH places the never-regress
  // guarantee could route around it — the AFFINITY_PREFER seed and the final
  // prepend — exactly like allow-staging above. Either one missing and the
  // prompt goes to an unattested node.
  it('routes only to attested nodes when the preference is on', () => {
    const attested = teeRow(1n, 'm1')
    setRequireTee(true)
    setCatalogSnapshot([attested, row(2n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n])
  })

  it('does not re-introduce an unattested selected node (never-regress + preferred guards)', () => {
    const attested = teeRow(1n, 'm1')
    setRequireTee(true)
    // The user's own selection is the unattested one. This is precisely the
    // node a payer who just turned the preference on wants re-examined, so the
    // never-regress guarantee has to yield.
    setCatalogSnapshot([attested, row(2n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n])
  })

  // The signer-funding floor has to hold at the same two places: a node whose
  // signer cannot pay the fees its tickets need is exactly the one the user's
  // selection most often points at, because it was fine until it ran dry.
  it('drops a node whose signer is below the funding floor, keeps funded and unread peers', () => {
    const funded = row(1n, 'm1')
    funded.signerSpendableMicroAlgos = 5_000_000
    const broke = row(2n, 'm1')
    broke.signerSpendableMicroAlgos = 4_999_999
    setCatalogSnapshot([funded, broke, row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n])
  })

  // The prefer seed carries no funding clause: the shared affinity step makes a
  // broke preferred node yield. What must hold here is the never-regress guard.
  it('does not re-introduce an underfunded selected node (prefer yield + never-regress guard)', () => {
    const broke = row(2n, 'm1')
    broke.signerSpendableMicroAlgos = 0
    setCatalogSnapshot([row(1n, 'm1'), broke])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n])
  })

  // The never-regress guard asks about the EXACT selected node. An
  // operator-level check would see the broke sibling and skip re-adding a
  // selection that can pay its fees.
  it('still re-adds a funded selected node whose sibling is broke', () => {
    const brokeSibling = nodeRow(2n, 0n, 'm1')
    brokeSibling.signerSpendableMicroAlgos = 0
    // The selected node (2, 1) has no row in the snapshot, so nothing in the
    // resolved list stands in for it and only the never-regress guard can add it.
    setCatalogSnapshot([brokeSibling, row(5n, 'm1')])
    const selected = { ...selectedBinding(2n, 'm1'), nodeId: 1n }
    const candidates = resolveDispatchCandidates(selected)
    expect(candidates[0]).toEqual(selected)
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 5n])
  })

  it('attestedServingFunding tells "no attested node" from "every attested node is broke"', () => {
    const brokeAttested = teeRow(2n, 'm1')
    brokeAttested.signerSpendableMicroAlgos = 0
    // An unattested broke node is irrelevant to the answer either way.
    const brokePlain = row(3n, 'm1')
    brokePlain.signerSpendableMicroAlgos = 0

    setCatalogSnapshot([brokePlain])
    expect(attestedServingFunding('m1')).toBe('none')

    setCatalogSnapshot([brokePlain, brokeAttested])
    expect(attestedServingFunding('m1')).toBe('all-underfunded')

    const fundedAttested = teeRow(4n, 'm1')
    setCatalogSnapshot([brokePlain, brokeAttested, fundedAttested])
    expect(attestedServingFunding('m1')).toBe('some-funded')

    // Another model's attested nodes don't count.
    expect(attestedServingFunding('m2')).toBe('none')
  })

  // Empty, not `[selected]`: the dispatch fallbacks read an empty list as a
  // refusal only because `selectedSignerUnderfunded` names the cause.
  it('returns no candidate when the only serving node is the underfunded selection', () => {
    const broke = row(2n, 'm1')
    broke.signerSpendableMicroAlgos = 0
    setCatalogSnapshot([broke])
    expect(resolveDispatchCandidates(selectedBinding(2n, 'm1'))).toEqual([])
    expect(selectedSignerUnderfunded(selectedBinding(2n, 'm1'))).toBe(true)
  })

  it('selectedSignerUnderfunded reads the EXACT node, and treats unknown as funded', () => {
    const n0 = nodeRow(2n, 0n, 'm1')
    n0.signerSpendableMicroAlgos = 0
    const n1 = nodeRow(2n, 1n, 'm1') // never read
    setCatalogSnapshot([n0, n1])
    expect(selectedSignerUnderfunded(selectedBinding(2n, 'm1'))).toBe(true)
    expect(selectedSignerUnderfunded({ ...selectedBinding(2n, 'm1'), nodeId: 1n })).toBe(false)

    setCatalogSnapshot([])
    expect(selectedSignerUnderfunded(selectedBinding(2n, 'm1'))).toBe(false)
  })

  // Advertising confidential mode is not being attested: a check that could not
  // run is no verdict, and the gate must still refuse the node.
  it('refuses a node whose TEE evidence could not be checked', () => {
    setRequireTee(true)
    setCatalogSnapshot([uncheckedTeeRow(1n, 'm1'), row(2n, 'm1')])
    expect(resolveDispatchCandidates(selectedBinding(1n, 'm1'))).toEqual([])
  })

  it('is a no-op when the preference is off', () => {
    const attested = teeRow(1n, 'm1')
    setCatalogSnapshot([attested, row(2n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n])
  })

  // The empty-snapshot early return sits IN FRONT of every gate below it and
  // hands back the selection verbatim — right for "we have no catalog yet, let
  // the user's own pin through", and a straight bypass under attested-only. An
  // ActiveOperatorBinding carries no `tee` advertisement, so with no snapshot
  // there is no binding to verify and no verdict to read: that is the
  // definition of unattested, not a licence to send. A cold tab has no
  // candidate until the catalog mirrors, which is the cost of the gate.
  it('yields no candidate at all on an empty snapshot when the preference is on', () => {
    setRequireTee(true)
    setCatalogSnapshot([])
    expect(resolveDispatchCandidates(selectedBinding(1n, 'm1'))).toEqual([])
  })

  it('still returns the selection on an empty snapshot when the preference is off', () => {
    setCatalogSnapshot([])
    expect(resolveDispatchCandidates(selectedBinding(1n, 'm1')).map((c) => c.operatorId)).toEqual([
      1n,
    ])
  })

  // The PER-SELECTION pin (the picker's badged row) is the same constraint from a
  // second source: `effectiveRequireTee` ORs it with the preference, and every
  // gate in this module reads that instead of `getRequireTee`.
  //
  // ONE PARITY TEST DOES THE WORK OF ELEVEN. The gates are spread across the
  // empty-snapshot early return, the shared constraint, the AFFINITY_PREFER
  // seed, the never-regress prepend and the Auto cascade; asserting each one
  // twice would be five near-duplicate pairs that still miss the sixth. Asserting
  // that a PINNED binding with the preference OFF resolves identically to an
  // UNPINNED one with it ON makes any call site still reading the preference
  // alone fail here, including one added later.
  describe('the per-selection pin', () => {
    function mixedFleet(): void {
      setCatalogSnapshot([teeRow(1n, 'm1'), row(2n, 'm1')])
    }
    const pinned = (operatorId: bigint) => ({
      ...selectedBinding(operatorId, 'm1'),
      requireTee: true,
    })

    it('matches the preference exactly, from either side of the selection', () => {
      mixedFleet()
      for (const selectedId of [1n, 2n]) {
        setRequireTee(false)
        const viaPin = resolveDispatchCandidates(pinned(selectedId))
        setRequireTee(true)
        const viaPref = resolveDispatchCandidates(selectedBinding(selectedId, 'm1'))
        expect(viaPin, `selected ${selectedId}`).toEqual(viaPref)
      }
    })

    it('never yields an unattested candidate, even when it is the selection', () => {
      mixedFleet()
      expect(resolveDispatchCandidates(pinned(2n)).map((c) => c.operatorId)).toEqual([1n])
    })

    // The empty-snapshot early return sits in FRONT of every other gate and hands
    // the selection back verbatim. A pinned selection with no snapshot has no
    // binding to verify and no verdict to read, which is the definition of
    // unattested — the same argument the preference case makes.
    it('yields no candidate on an empty snapshot', () => {
      setCatalogSnapshot([])
      expect(resolveDispatchCandidates(pinned(1n))).toEqual([])
    })

    // A node mid-ephemeral-rotation keeps its BADGE (the display predicate holds
    // it for 30 minutes) while the strict gate drops it. So the row can read
    // attested at the moment of the click and the pin can still refuse it a
    // minute later — deliberate, and the direction that cannot leak a prompt.
    it('refuses a node whose current binding has no verdict', () => {
      const attested = teeRow(1n, 'm1')
      foldVerdicts(attested)
      setCatalogSnapshot([betweenKeys(attested), row(2n, 'm1')])
      expect(resolveDispatchCandidates(pinned(1n))).toEqual([])
    })

    it('is inert when the binding carries no pin and the preference is off', () => {
      mixedFleet()
      expect(resolveDispatchCandidates(selectedBinding(2n, 'm1')).map((c) => c.operatorId)).toEqual(
        [2n, 1n],
      )
    })

    // THE NEVER-REGRESS SEED, which resurrects the selected operator when the
    // shared policy filtered it out of the ranked list. Its whole value over the
    // post-pass prepend is that the seed round-trips through the LIVE CATALOG ROW
    // (`bindingFor`), while the prepend hands back the caller's binding verbatim —
    // so losing the seed dispatches to whatever base URL the caller was holding,
    // and a stale one misses the node. Both paths put the selection first, so
    // POSITION cannot tell them apart and an ordering assertion would pass either
    // way.
    it('rebuilds a pinned selection from the live row when the policy filtered it out', () => {
      const attested = teeRow(1n, 'm1')
      // Wire-incompatible, which is what drops it from `ranked` while leaving it in
      // the descriptor list the seed searches. Reachability tracks it, the way
      // `reachabilityOf` derives the two together.
      const stale = { ...attested, protoVersion: '0.0.1', reachability: 'incompatible' as const }
      const peer = teeRow(2n, 'm1')
      setCatalogSnapshot([stale, peer])

      // The caller's binding is holding a STALE base URL — the situation the
      // rebuild exists for.
      const candidates = resolveDispatchCandidates({
        ...pinned(1n),
        baseUrl: 'https://op1-moved-away.example',
      })

      const own = candidates.find((c) => c.operatorId === 1n)
      expect(own).toBeDefined()
      expect(own!.baseUrl).toBe('https://op1.example')
    })
  })

  it('still tries the selected operator first even if the snapshot lacks it', () => {
    setCatalogSnapshot([row(5n, 'm1')])
    const selected = selectedBinding(2n, 'm1') // operator 2 not in snapshot
    const candidates = resolveDispatchCandidates(selected)
    expect(candidates[0]).toEqual(selected)
    expect(candidates.map((c) => c.operatorId)).toContain(5n)
  })

  it('demotes a known-unreachable selected operator behind reachable peers', () => {
    // Selected operator (2) is 'failing'; peers 1 and 3 are reachable.
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1', 'failing'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // Reachable peers first (by id), the down selected op last — never dropped.
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n, 2n])
  })

  it('keeps a degraded peer present but last', () => {
    // Selected (2) ok, peer 1 ok, peer 3 'failing'.
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1', 'failing')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // Selected pinned first within the reachable bucket, then peer 1, then the
    // degraded peer 3 at the tail.
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
  })

  it('preserves order and drops nobody when every operator is degraded', () => {
    setCatalogSnapshot([
      row(1n, 'm1', 'failing'),
      row(2n, 'm1', 'failing'),
      row(3n, 'm1', 'no-relay'),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // No reachable bucket → all known-bad, AFFINITY_PREFER order preserved
    // (selected first), length preserved (no worse than before).
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
  })

  it('demotes a target in a dispatch-failure backoff window behind healthy peers', () => {
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    // Peer 1 just failed a dispatch → backed off; it falls to the tail even
    // though the catalog still reads 'ok' (a direct observation beats the probe).
    recordTargetOutcome(1, 0, false)
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // Selected (2) pinned, healthy peer 3 next, backed-off peer 1 last — present.
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n, 1n])
  })

  it('demotes a backed-off selected operator behind reachable peers (never dropped)', () => {
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    recordTargetOutcome(2, 0, false) // the user-selected op just failed a dispatch
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // The AFFINITY_PREFER pin yields to the backoff: peers first, selected last.
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n, 2n])
  })

  it('bands demoted nodes with the rest, so they count toward the median', () => {
    // Go's order: band the whole list, then demote. Banding only the usable
    // nodes would take the median of 2100 and 100 alone and float op 2 ahead
    // of op 1; with the down nodes counted, the median is 3100 and both usable
    // nodes clamp to one band, which keeps their price order.
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 2100),
      row(2n, 'm1', 'ok', 100),
      row(4n, 'm1', 'failing', 4100),
      row(5n, 'm1', 'failing', 4600),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(4n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 2n, 4n, 5n])
  })

  it('keeps the demoted tail in banded order, not price order', () => {
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 1100),
      row(2n, 'm1', 'failing', 9100),
      row(3n, 'm1', 'ok', 2100),
      row(4n, 'm1', 'failing', 140),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    // Op 4 is a band ahead of op 2, and the demotion preserves that.
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n, 4n, 2n])
  })

  it('does not demote a probing selected operator (unknown ≠ known-down)', () => {
    // Selected (2) is 'probing' (first probe still in flight); peers 1 and 3
    // are 'ok'. 'probing' is unknown, not known-down, so the selected op keeps
    // its AFFINITY_PREFER pin instead of being demoted behind the reachable
    // peers — the cold-start case where the user's pick must stay first.
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1', 'probing'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
  })

  it('treats an absent selected-op row as reachable and does not drop a failing peer', () => {
    // Selected op (2) not in snapshot; the only peer (5) is 'failing'.
    setCatalogSnapshot([row(5n, 'm1', 'failing')])
    const selected = selectedBinding(2n, 'm1')
    const candidates = resolveDispatchCandidates(selected)
    // Never-regress prepends the absent selected op; the failing peer stays.
    expect(candidates[0]).toEqual(selected)
    expect(candidates.map((c) => c.operatorId)).toContain(5n)
  })

  it('failover prefers an image-tool-capable peer when the image-tool budget is on', () => {
    // Selected (1) toolless; peer 2 toolless; peer 3 offers the in-loop tool.
    // With the budget on, the shared primitive's step-7b partition floats the
    // tool-capable peer (3) ahead of the toolless peer (2) — so a failover off
    // the selected op lands on a peer that can still serve the tools, matching
    // what the picker committed.
    setMaxImagesPerRequest(2)
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), toolRow(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n, 2n])
  })

  it('prefers the image-tool NODE within the selected operator when images are on (3/1-vs-3/2)', () => {
    // The live case: operator 3 runs two nodes serving the same model — node 1
    // is toolless, node 2 has the in-loop image tool. The picker pin is
    // operator-level (3), so dispatch must route to the tool-capable NODE (3/2),
    // not the operator's first/lowest-node-id one (3/1). Regression for seeding
    // AFFINITY_PREFER with the operator's first node (which pinned 3/1 ahead of
    // the step-7b-promoted 3/2).
    setMaxImagesPerRequest(1)
    setCatalogSnapshot([nodeRow(3n, 1n, 'm1'), nodeRow(3n, 2n, 'm1', { tool: true })])
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))
    expect(candidates.map((c) => [c.operatorId, c.nodeId])).toEqual([
      [3n, 2n],
      [3n, 1n],
    ])
  })

  it('falls back to the operators first node within the operator when images are off', () => {
    // Same two-node operator, but no image budget → no step-7b partition, so the
    // node tiebreak is lowest node id: 3/1 leads, 3/2 follows. (Confirms the pick
    // above is driven by image-tool capability, not an unconditional reordering.)
    setMaxImagesPerRequest(0)
    setCatalogSnapshot([nodeRow(3n, 1n, 'm1'), nodeRow(3n, 2n, 'm1', { tool: true })])
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))
    expect(candidates.map((c) => [c.operatorId, c.nodeId])).toEqual([
      [3n, 1n],
      [3n, 2n],
    ])
  })

  it('ignores image-tool capability for failover order when the budget is off', () => {
    setMaxImagesPerRequest(0)
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), toolRow(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    // No partition → plain id order behind the AFFINITY_PREFER-pinned selected.
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 2n, 3n])
  })

  it('does not apply the in-loop image-tool budget on a dedicated image route', () => {
    // ENDPOINT_IMAGES filters on the dedicated serves_image_gen, which these
    // chat rows lack — so the in-loop budget must not sneak them in. With no
    // image-route-capable peer, it falls back to just the selected binding.
    setMaxImagesPerRequest(4)
    setCatalogSnapshot([row(1n, 'm1'), toolRow(3n, 'm1')])
    const selected = selectedBinding(1n, 'm1')
    expect(resolveDispatchCandidates(selected, ENDPOINT_IMAGES)).toEqual([selected])
  })

  it('bands a network-slow peer behind faster ones (price order base [2,1,3])', () => {
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    recordTargetRtt(1n, 2000) // peer 1 a band behind on network RTT
    recordTargetRtt(2n, 100)
    recordTargetRtt(3n, 100)
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    // Selected (2) pinned, fast peer 3 next, network-slow peer 1 to the tail.
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n, 1n])
  })

  it("bands each of an operator's nodes on its own RTT", () => {
    const sibling = row(1n, 'm1')
    sibling.operator = { ...sibling.operator, nodeId: 1n, baseUrl: 'https://op1-n1.example' }
    setCatalogSnapshot([row(1n, 'm1'), sibling, row(3n, 'm1')])
    recordTargetRtt(1n, 2000) // node 0 of operator 1 is a band behind
    for (let i = 0; i < 2; i++) recordDirectRtt(1, 1, 100)
    recordTargetRtt(3n, 100)
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))
    expect(candidates.map((c) => [c.operatorId, c.nodeId])).toEqual([
      [3n, 0n],
      [1n, 1n],
      [1n, 0n],
    ])
  })

  it('bands by on-chain TTFT even with no network samples (GPU beats CPU)', () => {
    // The headline case: same model, peer 1 is CPU-slow TTFT, peers 2/3 GPU-fast.
    // No client RTT measured yet — the on-chain TTFT alone bands peer 1 back.
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 2000), // CPU
      row(2n, 'm1', 'ok', 150), // GPU
      row(3n, 'm1', 'ok', 150), // GPU
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n, 1n])
  })

  it('folds in tokens/sec — a slow-decode peer bands behind a fast-decode one', () => {
    // Equal TTFT; peer 2 decodes far slower (20 vs 200 tok/s) → its decode term
    // (32/20·1000 = 1600ms vs 160ms) bands it behind peer 3.
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 100, 200),
      row(2n, 'm1', 'ok', 100, 20),
      row(3n, 'm1', 'ok', 100, 200),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n, 2n])
  })

  it('keeps price order within a responsiveness band (small TTFT diffs do not reorder)', () => {
    // All within one ~500ms band → price (id) order preserved behind the pin.
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 100),
      row(2n, 'm1', 'ok', 200),
      row(3n, 'm1', 'ok', 150),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
  })

  it('does not band on a single (sub-confidence) RTT sample', () => {
    // Peer 1's lone 2000ms sample is below LATENCY_MIN_SAMPLES and it has no TTFT
    // → no signal → it lands in the median band, not the tail. Price order holds.
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    recordTargetRtt(1n, 2000, 1)
    recordTargetRtt(2n, 100)
    recordTargetRtt(3n, 100)
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
  })

  it('never bands the user-selected operator down, even when it is slow', () => {
    setCatalogSnapshot([row(1n, 'm1', 'ok', 5000), row(2n, 'm1'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    // Selected (1) pinned first despite a CPU-grade TTFT (their explicit choice).
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 2n, 3n])
  })

  it('places an unknown-responsiveness peer in the median band (mid-pack)', () => {
    // Selected 3 (fast) pinned; peer 1 CPU-slow; peer 2 has no TTFT and no RTT →
    // median band, landing between the fast and slow peers.
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 5000),
      row(2n, 'm1', 'ok', 0),
      row(3n, 'm1', 'ok', 100),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([3n, 2n, 1n])
  })

  it('does not let a node withhold tokens/sec to reach the fastest band', () => {
    // The regression. Omitting an unknown decode term contributes 0 to a
    // lower-is-faster score, so peer 2 used to read as "infinitely fast" and
    // outrank both honest peers. decode_ms is self-reported on the operator's
    // receipt, so that made withholding it a costless way to erase the penalty.
    //
    // Selected 4 is pinned and takes no part in the banding — deliberately a
    // SEPARATE node from the ones under test, because pinning one of them would
    // mask the reorder and make this assertion vacuous.
    //
    // Equal TTFT (100) on the three peers. Terms: 1 at 200 tok/s = 160ms, 3 at
    // 20 tok/s = 1600ms, so the median known decode term is 880ms and 2 is
    // charged it — landing BETWEEN them. Unfixed, 2 pays 0 and leads the pack.
    setCatalogSnapshot([
      row(4n, 'm1', 'ok', 100, 200),
      row(1n, 'm1', 'ok', 100, 200),
      row(2n, 'm1', 'ok', 100, 0),
      row(3n, 'm1', 'ok', 100, 20),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(4n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([4n, 1n, 2n, 3n])
  })

  it('bands an unknown-tokens/sec node level with an honest fast-decode peer', () => {
    // Two unpinned peers with equal TTFT: 2 honestly reports 200 tok/s, 3 reports
    // none. 3 is charged 2's term as the median, so they share a band and price
    // order stands. Before the fix 3 scored 160ms lower and jumped ahead of 2.
    setCatalogSnapshot([
      row(1n, 'm1', 'ok', 100, 200),
      row(2n, 'm1', 'ok', 100, 200),
      row(3n, 'm1', 'ok', 100, 0),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 2n, 3n])
  })

  it('does not let an unmeasured node outrank a measured peer on RTT', () => {
    // The RTT half of the same regression the decode term already had: a term we
    // can't fill contributes 0 to a lower-is-faster score, so peer 2 — which we
    // simply haven't measured — used to read as having zero network latency and
    // jump ahead of the peer we HAVE measured. It now takes 1's RTT as the
    // median, both land in the same band, and price order stands.
    //
    // Selected 3 is pinned and takes no part in the ordering under test.
    setCatalogSnapshot([
      row(3n, 'm1', 'ok', 100),
      row(1n, 'm1', 'ok', 100),
      row(2n, 'm1', 'ok', 100),
    ])
    recordTargetRtt(1n, 2000) // only peer 1 has confident samples
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([3n, 1n, 2n])
  })

  it("does not let a broad catalog's flattering aggregate outrank a cheaper specialist", () => {
    // The reported bug. Peer 2 serves a hundred models — mostly small and fast —
    // so its on-chain TTFT and tok/s are a mean over that mix rather than figures
    // for the model being routed; peer 1 serves one, so its numbers ARE that
    // model's. Raw, 2 sits a band ahead and takes the dispatch despite being the
    // pricier operator. Discounted by catalog breadth its edge falls inside 1's
    // band, and price order stands.
    //
    // Selected 4 is pinned and takes no part in the ordering under test.
    // Terms: 1 and 4 at 400 + 32/40·1000 = 1200ms. 2 raw at 200 + 32/160·1000 =
    // 400ms, shrunk toward the per-term medians at confidence 1/sqrt(100) = 0.1 →
    // 1120ms. All three round to band 2; at full confidence 2 would be band 1.
    setCatalogSnapshot([
      row(4n, 'm1', 'ok', 400, 40),
      row(1n, 'm1', 'ok', 400, 40),
      wideRow(2n, 'm1', 100, 200, 160),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(4n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([4n, 1n, 2n])
  })

  it('does not discount a speed edge for image-only models that never fold into it', () => {
    // The same fixture as above, except peer 2's 99 other models are image-only.
    // The contract folds TTFT and tok/s solely on token-output settles, so those
    // models wrote nothing into the numbers being compared — discounting for them
    // erases a signal that IS about peer 2's one text model.
    //
    // At full confidence 2's 400ms sits a band ahead of 1 and 4's 1200ms and takes
    // the dispatch behind the pin; counted as breadth it shrinks to 1120ms, lands
    // in their band, and the case above's order stands instead.
    setCatalogSnapshot([
      row(4n, 'm1', 'ok', 400, 40),
      row(1n, 'm1', 'ok', 400, 40),
      imageWideRow(2n, 'm1', 100, 200, 160),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(4n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([4n, 2n, 1n])
  })

  it('does not let diluted aggregates outrank a specialist by outnumbering it', () => {
    // The same bug in the arrangement that actually defeats a one-vote-each
    // median: the broad-catalog nodes are the MAJORITY, so they define the
    // reference point and then sit exactly on it — where the shrink cannot move
    // them at any confidence — while the lone specialist keeps its honest, slower
    // number and gets buried behind both. On a fleet of aggregators that is the
    // normal shape, not a corner case.
    //
    // Weighted, peer 1's confidence-1 vote drags the reference to ~345ms: it
    // lands at 400 and the broad peers at ~331, inside one band, so price order
    // stands. Unweighted the reference is 200, the broad peers keep it in full,
    // and 1 falls to the back ([4, 2, 3, 1]).
    //
    // Selected 4 is pinned and takes no part in the ordering under test — but it
    // is deliberately broad-catalog too, since its term still votes on the median.
    setCatalogSnapshot([
      wideRow(4n, 'm1', 100, 200),
      row(1n, 'm1', 'ok', 400),
      wideRow(2n, 'm1', 100, 200),
      wideRow(3n, 'm1', 100, 200),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(4n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([4n, 1n, 2n, 3n])
  })

  it('clamps responsiveness to one band either side of the pack', () => {
    // Unclamped, peer 1's 10s TTFT is band 20 and peer 2's 5s is band 10, so 2
    // would be ordered ahead of 1 on a distinction neither node's aggregate can
    // actually support. Bounded, both land one band behind the pack, tie, and
    // hand the decision back to price.
    //
    // Selected 4 is pinned; 3 is a fast peer that anchors the median at 2550ms
    // (band 5), so the clamp range is bands 4–6 and both slow peers sit at 6.
    setCatalogSnapshot([
      row(4n, 'm1', 'ok', 100),
      row(3n, 'm1', 'ok', 100),
      row(1n, 'm1', 'ok', 10_000),
      row(2n, 'm1', 'ok', 5_000),
    ])
    const candidates = resolveDispatchCandidates(selectedBinding(4n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([4n, 3n, 1n, 2n])
  })

  it('leaves price order untouched when no node has a responsiveness signal', () => {
    setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
    const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
  })

  it('ranks the operator the picker commits as its own next-best, on crossing rate cards', () => {
    // The picker↔dispatch ordering invariant (catalog.ts' unique-models note),
    // in the only shape that can break it: the upstream price sort weighs the
    // request's token counts, so a picker and a dispatch that pass DIFFERENT
    // sizing rank crossing rate cards in opposite orders. op1 is far cheaper on
    // output, op2 far cheaper on input, and which one wins flips with the weight
    // given to the output axis. Both sides pass the same relaxed 0/0, so they
    // can't flip apart.
    //
    // op3 is deliberately the worst on both axes and is the pinned selection, so
    // the assertion lands on the FIRST UNPINNED slot — dispatch's own opinion of
    // the best remaining operator, which must be the one the picker would have
    // committed by default.
    //
    // TRIPWIRE, like the pooled-merge case: today's pinned selectTargets compares
    // rate cards axis by axis and ignores token counts, so both sides agree
    // whatever they pass. This starts discriminating at the @txnlab/zs-proto
    // pin bump, and fails there if dispatch ever goes back to sizing its
    // constraints differently from the picker.
    function ratedRow(id: bigint, inUsd: number, outUsd: number): CatalogRow {
      const r = row(id, 'm1')
      const info = r.modelInfos.get('m1')!
      info.inputUsdPer1m = inUsd
      info.outputUsdPer1m = outUsd
      return r
    }
    setRoutingSort(SORT_PRICE)
    const rows = [ratedRow(1n, 20, 1), ratedRow(2n, 1, 15), ratedRow(3n, 30, 30)]
    setCatalogSnapshot(rows)

    const pickerDefault = uniqueModelsFromCatalog(rows)[0]!.defaultOperator.id
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))

    // Pinned separately so the agreement below can't be satisfied by both sides
    // being wrong in the same direction: op2 is the cheaper card at equal weights
    // (16k against op1's 21k) under the pinned sort AND the cost sort.
    expect(pickerDefault).toBe(2n)
    expect(candidates[0]!.operatorId).toBe(3n) // the pin
    expect(candidates[1]!.operatorId).toBe(pickerDefault)
  })

  it('pins only the EXACT preferred node, banding a slow sibling node on its own merits', () => {
    // Selected operator 3 runs two nodes serving m1: node 0 (the prefer-chosen
    // node) is GPU-fast, node 1 is a CPU-slow sibling; a fast peer operator 2 sits
    // between them. Pinning by (operatorId, nodeId) keeps ONLY 3/0 at the front —
    // the slow sibling 3/1 bands to the tail rather than being dragged up with its
    // operator (the operator-level-pin bug that would order 3/0, 3/1, 2/0 and could
    // route a failover to the wrong sibling, e.g. a toolless node).
    const fastSel = nodeRow(3n, 0n, 'm1')
    fastSel.operator = { ...fastSel.operator, ttftEwmaMs: 100n }
    const slowSibling = nodeRow(3n, 1n, 'm1')
    slowSibling.operator = { ...slowSibling.operator, ttftEwmaMs: 5000n }
    const fastPeer = nodeRow(2n, 0n, 'm1')
    fastPeer.operator = { ...fastPeer.operator, ttftEwmaMs: 100n }
    setCatalogSnapshot([fastSel, slowSibling, fastPeer])
    const candidates = resolveDispatchCandidates(selectedBinding(3n, 'm1'))
    expect(candidates.map((c) => [c.operatorId, c.nodeId])).toEqual([
      [3n, 0n], // exact preferred node pinned first
      [2n, 0n], // fast peer, band 0
      [3n, 1n], // slow sibling banded to the tail, NOT pinned with its operator
    ])
  })
})

describe('resolveDispatchCandidates — caller routing preferences', () => {
  describe('favorites (only / order)', () => {
    it('onlyFavorites restricts the pool to favorited operators, dropping a non-favorite selection', () => {
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
      setFavoriteOperators(new Set([1n, 3n]))
      setOnlyFavorites(true)
      // Selected operator 2 is NOT a favorite — the restriction must win over the
      // never-regress-below-one-attempt guard, so 2 is excluded (not prepended).
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      expect(candidates.map((c) => c.operatorId)).toEqual([1n, 3n])
      expect(candidates.map((c) => c.operatorId)).not.toContain(2n)
    })

    it('onlyFavorites keeps a favorited selection pinned first, dropping non-favorites', () => {
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
      setFavoriteOperators(new Set([2n, 3n]))
      setOnlyFavorites(true)
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      // op1 excluded (not a favorite); selected op2 pinned first, favorite 3 next.
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n])
    })

    it('onlyFavorites returns no candidates when no favorite serves the model', () => {
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1')])
      setFavoriteOperators(new Set([9n])) // favorite serves nothing in the snapshot
      setOnlyFavorites(true)
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      // The restriction wins: do NOT fall back to [selected]. The empty list is
      // handled upstream (picker recovery / single-attempt fallback).
      expect(candidates).toEqual([])
    })

    it('an empty favorites set makes onlyFavorites a no-op (never an empty allowlist)', () => {
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
      setFavoriteOperators(new Set())
      setOnlyFavorites(true)
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
    })

    it('favorites without onlyFavorites prefer (order) but do not restrict', () => {
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm1'), row(3n, 'm1')])
      setFavoriteOperators(new Set([3n]))
      setOnlyFavorites(false)
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      // All three still eligible; selected (2) pinned first, favorite 3 ordered
      // ahead of non-favorite 1 (no responsiveness signal to override `order`).
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n, 1n])
    })
  })

  describe('sort axis', () => {
    it('default (balanced) bands a faster-TTFT peer ahead of a slower one', () => {
      setCatalogSnapshot([row(1n, 'm1', 'ok', 2000), row(2n, 'm1'), row(3n, 'm1', 'ok', 50)])
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      // selected 2 pinned; peer 3 (fast TTFT) bands ahead of peer 1 (slow TTFT).
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n, 1n])
    })

    it('sort=price skips the responsiveness reband, keeping pure price/id order', () => {
      setCatalogSnapshot([row(1n, 'm1', 'ok', 2000), row(2n, 'm1'), row(3n, 'm1', 'ok', 50)])
      setRoutingSort(SORT_PRICE)
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      // No reband: selected pinned, then the peers in id order despite the TTFT gap.
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
    })

    it('sort=latency ranks by first-token time, ignoring decode throughput', () => {
      // peer1: fast TTFT, slow decode; peer3: slow TTFT, fast decode. Under
      // balanced the decode term would float peer3 ahead; latency keeps peer1.
      setCatalogSnapshot([
        row(1n, 'm1', 'ok', 50, 1),
        row(2n, 'm1'),
        row(3n, 'm1', 'ok', 2000, 100),
      ])
      setRoutingSort(SORT_LATENCY)
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
    })

    it('sort=throughput ignores first-token time (equal decode → no reorder)', () => {
      // Same decode speed, very different TTFT. Balanced floats the low-TTFT peer
      // ahead; throughput bands them together (decode term only) → id order.
      setCatalogSnapshot([row(1n, 'm1', 'ok', 3000, 50), row(2n, 'm1'), row(3n, 'm1', 'ok', 0, 50)])
      setRoutingSort(SORT_THROUGHPUT)
      const candidates = resolveDispatchCandidates(selectedBinding(2n, 'm1'))
      expect(candidates.map((c) => c.operatorId)).toEqual([2n, 1n, 3n])
    })
  })

  // Digest-gated cross-spelling failover. Off by default (routing-prefs.ts).
  describe('equivalent-spelling pooling — weights digest', () => {
    // A row serving `model` under a given weights digest —
    // digest equality is the only signal that authorizes unifying two
    // differently-spelled model ids for failover.
    function digestRow(
      id: bigint,
      model: string,
      digest: string,
      reachability: Reachability = 'ok',
    ): CatalogRow {
      const r = row(id, model, reachability)
      r.modelInfos.get(model)!.weightsDigest = digest
      return r
    }

    it('does not expand the candidate list when the setting is off (default)', () => {
      setCatalogSnapshot([digestRow(1n, 'm1', 'd1'), digestRow(2n, 'm2', 'd1')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    it('appends a same-digest, different-spelling operator as a last resort when enabled', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([digestRow(1n, 'm1', 'd1'), digestRow(2n, 'm2', 'd1')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      // Reserves against the peer's own literal id ('m2'), not the selected one.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [2n, 'm2'],
      ])
    })

    it('never expands on a digest mismatch for the selected model (ambiguous consensus)', () => {
      setUnifyEquivalentModels(true)
      // Two operators serve 'm1' under DIFFERENT digests — a real cross-operator
      // mismatch. We don't know which weights the user
      // actually picked, so no cross-spelling gate is possible even though op3's
      // digest happens to match one of them.
      setCatalogSnapshot([
        digestRow(1n, 'm1', 'd1'),
        digestRow(4n, 'm1', 'd2'),
        digestRow(3n, 'm2', 'd1'),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm1'])
    })

    it('does not expand when no other model id shares the digest', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([digestRow(1n, 'm1', 'd1'), digestRow(2n, 'm2', 'd2')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    it('excludes a node already tried under the exact id, even if it also matches the digest', () => {
      setUnifyEquivalentModels(true)
      // op1's single node serves BOTH m1 and m2 under the same digest — it's
      // already in the exact-id (m1) list, so retrying it under m2 adds nothing.
      const r = row(1n, 'm1')
      r.modelInfos.get('m1')!.weightsDigest = 'd1'
      r.modelInfos.set('m2', { ...r.modelInfos.get('m1')!, weightsDigest: 'd1' })
      r.models = ['m1', 'm2']
      setCatalogSnapshot([r])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    it('keys tried nodes by node, so a sibling node still pools under another spelling', () => {
      setUnifyEquivalentModels(true)
      // Operator 1 serves m1 on node 1 and m2 (same digest) on node 0. Node 1 is
      // the exact-id candidate; node 0 is a different endpoint and must not be
      // excluded as "already tried".
      const exact = digestRow(1n, 'm1', 'd1')
      exact.operator = { ...exact.operator, nodeId: 1n }
      setCatalogSnapshot([exact, digestRow(1n, 'm2', 'd1')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => `${c.nodeId}/${c.modelId}`)).toEqual(['1/m1', '0/m2'])
    })

    it('ranks a reachable equivalent-spelling peer ahead of a DEGRADED exact-id one', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        digestRow(1n, 'm1', 'd1'), // selected, ok
        digestRow(4n, 'm1', 'd1', 'failing'), // exact-id, degraded
        digestRow(2n, 'm2', 'd1'), // equivalent spelling, ok
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      // Equivalent spellings are POOLED, not appended as a tail, so the usable /
      // degraded split applies across the whole pool: an up peer serving the same
      // model under another id beats a known-down one under the exact id.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [2n, 'm2'],
        [4n, 'm1'],
      ])
    })

    it('re-derives eligibility for the cross-spelling model (e.g. staging) via the shared policy', () => {
      setUnifyEquivalentModels(true)
      const staging = digestRow(2n, 'm2', 'd1')
      staging.operator = { ...staging.operator, staging: 1 }
      setCatalogSnapshot([digestRow(1n, 'm1', 'd1'), staging])
      // allowStaging defaults off, so the staging cross-spelling candidate must
      // not surface even though its digest matches.
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    it('rescues a fully-down exact spelling via its own last-known digest (the headline scenario)', () => {
      // The selected model's ONLY server just went down — no reachable operator
      // can vote a live consensus digest for 'm1'. The fallback to the last-known
      // (cached) digest across ALL rows, reachable or not, is what lets a
      // same-digest peer under a different spelling actually rescue this.
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([digestRow(1n, 'm1', 'd1', 'failing'), digestRow(2n, 'm2', 'd1')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      // The healthy peer leads: the selected operator is known-down, and pooling
      // subjects it to the same demote-the-degraded rule as any other candidate
      // (it is still present, as a last resort — never dropped).
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [2n, 'm2'],
        [1n, 'm1'],
      ])
    })

    it('still aborts on mismatch even when only unreachable servers carry conflicting digests', () => {
      // Both servers of 'm1' are down and disagree — the fallback-to-all-rows
      // path must apply the same ambiguity check as the reachable-first path.
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        digestRow(1n, 'm1', 'd1', 'failing'),
        digestRow(4n, 'm1', 'd2', 'failing'),
        digestRow(3n, 'm2', 'd1'),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm1'])
    })

    it('never-regress guard requires the SAME model id, not just the same operator', () => {
      // op9 serves 'm1' (the vote source for its digest). The selected operator
      // (1) no longer serves 'm1' at all in this catalog, but DOES serve 'm2'
      // under the same digest — so its only appearance in the candidate list is
      // as a cross-spelling substitute for a DIFFERENT model. The never-regress
      // guard must still try the user's literal (operator 1, 'm1') pick — an
      // operatorId-only match would wrongly treat that cross-spelling entry as
      // "operator 1 already tried" and silently drop the literal selection.
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([digestRow(9n, 'm1', 'd1'), digestRow(1n, 'm2', 'd1')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'], // never-regress prepend: the literal selection, tried first
        [9n, 'm1'], // exact-id peer
        [1n, 'm2'], // equivalent-spelling substitute
      ])
    })
  })

  // The declared-HF-source tier: how the real GLM-5.2 case is unified. z.ai's
  // hosted API advertises the short alias "glm-5.2" while an OpenRouter
  // passthrough advertises the repo id "zai-org/GLM-5.2"; NEITHER publishes a
  // weights digest (no local weights file to hash), so the digest tier can't
  // help and the declared source is the only identity available.
  describe('equivalent-spelling pooling — declared HF source (no digest)', () => {
    const GLM_SOURCE = 'hf:zai-org/GLM-5.2'

    // A priced row whose model declares `source` (and, optionally, a digest).
    function srcRow(
      id: bigint,
      model: string,
      source: string | undefined,
      inputUsd: number,
      opts: { digest?: string; reachability?: Reachability } = {},
    ): CatalogRow {
      const r = row(id, model, opts.reachability ?? 'ok')
      const info = r.modelInfos.get(model)!
      if (source) info.source = source
      if (opts.digest) info.weightsDigest = opts.digest
      info.inputUsdPer1m = inputUsd
      info.outputUsdPer1m = inputUsd * 2
      return r
    }

    it('pools a peer that declares the same HF source under a different wire id', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.694),
        srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 1.09186),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      // Each reserves under ITS OWN wire id — reserve() rejects a ticket whose
      // model differs from the one we asked that operator for.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'glm-5.2'],
        [2n, 'zai-org/GLM-5.2'],
      ])
    })

    it('stays exact-id-only when the setting is off', () => {
      setUnifyEquivalentModels(false)
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.694),
        srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 1.09186),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      expect(candidates.map((c) => c.modelId)).toEqual(['glm-5.2'])
    })

    it('does not pool a peer declaring a DIFFERENT source', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.0),
        srcRow(2n, 'other-model', 'hf:someone/Other', 1.0),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      expect(candidates.map((c) => c.modelId)).toEqual(['glm-5.2'])
    })

    it('does not pool a peer that declares no source at all (a bare alias)', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.0),
        srcRow(2n, 'glm-5.2-clone', undefined, 0.1),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      expect(candidates.map((c) => c.modelId)).toEqual(['glm-5.2'])
    })

    it('a published digest on the selected id suppresses the weaker source tier', () => {
      setUnifyEquivalentModels(true)
      // Proof exists for the selected model, so identity is the digest — a peer
      // that merely declares the same source can no longer stand in for it.
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.0, { digest: 'd1' }),
        srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 0.5),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      expect(candidates.map((c) => c.modelId)).toEqual(['glm-5.2'])
    })

    it('does not source-pool a peer that publishes its own digest (proof beats a claim)', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.0),
        srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 0.5, { digest: 'd2' }),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      expect(candidates.map((c) => c.modelId)).toEqual(['glm-5.2'])
    })

    it('aborts when operators disagree on the selected id’s source (ambiguous identity)', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.0),
        srcRow(4n, 'glm-5.2', 'hf:someone/Different', 1.0),
        srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 0.5),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      expect(candidates.map((c) => c.modelId)).toEqual(['glm-5.2', 'glm-5.2'])
    })

    it('agrees with the picker: the merged row’s operators are exactly the dispatch pool', () => {
      // The picker↔dispatch invariant. Both sides key on the same layered
      // identity, so a row must never advertise a provider dispatch won't use
      // (or vice versa) — that would let the user pick an operator the failover
      // path can't reach.
      setUnifyEquivalentModels(true)
      const rows = [
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.694),
        srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 1.09186),
        srcRow(3n, 'glm-5.2', GLM_SOURCE, 5.0),
      ]
      setCatalogSnapshot(rows)

      const merged = uniqueModelsFromCatalog(rows, false, [], false, false, true)
      expect(merged).toHaveLength(1)
      const rowPairs = merged[0]!.servingOperators
        .map((s) => `${s.operator.id}:${s.modelId}`)
        .sort()

      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      const poolPairs = [...new Set(candidates.map((c) => `${c.operatorId}:${c.modelId}`))].sort()

      expect(poolPairs).toEqual(rowPairs)
    })

    it('agrees with the picker when operators DISAGREE — neither merges nor pools', () => {
      // The case the agreeing fixture above can't catch: op4 shares the wire id
      // but declares a different repo. Both sides must withdraw the identity
      // claim, or the picker offers a provider failover would never reach.
      setUnifyEquivalentModels(true)
      const rows = [
        srcRow(1n, 'glm-5.2', GLM_SOURCE, 1.0),
        srcRow(4n, 'glm-5.2', 'hf:someone/Different', 9.0),
        srcRow(3n, 'zai-org/GLM-5.2', GLM_SOURCE, 0.5),
      ]
      setCatalogSnapshot(rows)

      const merged = uniqueModelsFromCatalog(rows, false, [], false, false, true)
      expect(merged).toHaveLength(2) // no absorption of the dissenting peer
      const selectedRow = merged.find((r) => rowServesWireId(r, 'glm-5.2'))!
      const rowPairs = selectedRow.servingOperators
        .map((s) => `${s.operator.id}:${s.modelId}`)
        .sort()

      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
      const poolPairs = [...new Set(candidates.map((c) => `${c.operatorId}:${c.modelId}`))].sort()

      expect(poolPairs).toEqual(rowPairs)
      expect(poolPairs).toEqual(['1:glm-5.2', '4:glm-5.2'])
    })

    // The whole point of pooling rather than appending: the Optimize-for
    // preference has to rank across providers, not stop at the spelling the user
    // happened to pick. Same fixture, two modes, two different orders.
    describe('the routing mode ranks ACROSS providers', () => {
      // op1 = selected (pricey). op2 = other spelling, mid-priced but FAST.
      // op3 = exact id, cheapest but SLOW.
      function mixedFleet() {
        setCatalogSnapshot([
          srcRow(1n, 'glm-5.2', GLM_SOURCE, 10),
          srcRow(2n, 'zai-org/GLM-5.2', GLM_SOURCE, 8),
          srcRow(3n, 'glm-5.2', GLM_SOURCE, 2),
        ])
        recordTargetRtt(2n, 50)
        recordTargetRtt(3n, 2000)
      }

      it('Cheapest: the cheapest peer leads, regardless of which spelling it serves', () => {
        setUnifyEquivalentModels(true)
        setRoutingSort(SORT_PRICE)
        mixedFleet()
        const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
        // Selected stays pinned first; after it, pure price — op3 (2) then op2 (8).
        expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
          [1n, 'glm-5.2'],
          [3n, 'glm-5.2'],
          [2n, 'zai-org/GLM-5.2'],
        ])
      })

      it('Fastest: a quick OTHER-spelling peer outranks a cheaper but slow exact-id one', () => {
        setUnifyEquivalentModels(true)
        setRoutingSort(SORT_LATENCY)
        mixedFleet()
        const candidates = resolveDispatchCandidates(selectedBinding(1n, 'glm-5.2'))
        expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
          [1n, 'glm-5.2'],
          [2n, 'zai-org/GLM-5.2'],
          [3n, 'glm-5.2'],
        ])
      })
    })

    // Guards the merge's ordering precondition. The SDK's `mergeOrderedByCost`
    // compares only list HEADS, which is a valid k-way merge only while every
    // list is ordered by the same cost it is given. selectTargets ranks by
    // `requestCost`, so the caller must price with that too; an axis-by-axis
    // comparator here would mis-merge, and this test is what catches it.
    describe('pooled merge stays on the same price order as the shared primitive', () => {
      // Input and output rates have to move INDEPENDENTLY here: srcRow above ties
      // output to 2x input, which can never separate an axis-by-axis comparison
      // from a cost one.
      function ratedRow(id: bigint, model: string, inUsd: number, outUsd: number): CatalogRow {
        const r = row(id, model)
        const info = r.modelInfos.get(model)!
        info.source = GLM_SOURCE
        info.inputUsdPer1m = inUsd
        info.outputUsdPer1m = outUsd
        return r
      }

      // op1 wins on the input axis alone; op2 wins on what the turn actually
      // costs — its output rate is 100x cheaper and the request asks for 4096
      // output tokens. op9 is the user's own pick, pinned first in both runs, so
      // the 1-vs-2 order is decided purely by the comparator under test.
      const fleet = (peerSpelling: string) => [
        ratedRow(9n, 'glm-5.2', 5, 5),
        ratedRow(1n, 'glm-5.2', 1, 100),
        ratedRow(2n, peerSpelling, 2, 1),
      ]

      function order(rows: CatalogRow[]): bigint[] {
        setRoutingSort(SORT_PRICE)
        setCatalogSnapshot(rows)
        return resolveDispatchCandidates(selectedBinding(9n, 'glm-5.2')).map((c) => c.operatorId)
      }

      it('orders two spellings the way it orders one', () => {
        setUnifyEquivalentModels(true)
        const pooled = order(fleet('zai-org/GLM-5.2'))
        setUnifyEquivalentModels(false)
        const sameSpelling = order(fleet('glm-5.2'))
        // Deliberately not asserted against a literal order: what must hold is
        // that the merge and selectTargets never disagree, whichever of the two
        // the pinned lessByPrice produces.
        expect(pooled).toHaveLength(3)
        expect(pooled).toEqual(sameSpelling)
      })
    })
  })

  describe('equivalent-spelling pooling — frontier canonical (no source)', () => {
    // A priced row for a CLOSED-weights model: no source, a whitelist canonical.
    function canonRow(
      id: bigint,
      model: string,
      canonicalId: string | undefined,
      inputUsd: number,
      opts: { source?: string } = {},
    ): CatalogRow {
      const r = row(id, model, 'ok')
      const info = r.modelInfos.get(model)!
      if (canonicalId) info.canonicalId = canonicalId
      if (opts.source) info.source = opts.source
      info.inputUsdPer1m = inputUsd
      info.outputUsdPer1m = inputUsd * 2
      return r
    }

    it('pools a peer that shares the frontier canonical under a different wire id', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        canonRow(1n, 'grok-4.5', 'xai/grok-4.5', 3.0),
        canonRow(2n, 'x-ai/grok-4.5', 'xai/grok-4.5', 2.5),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'grok-4.5'))
      // Each reserves under ITS OWN wire id.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'grok-4.5'],
        [2n, 'x-ai/grok-4.5'],
      ])
    })

    it('stays exact-id-only when the setting is off', () => {
      setUnifyEquivalentModels(false)
      setCatalogSnapshot([
        canonRow(1n, 'grok-4.5', 'xai/grok-4.5', 3.0),
        canonRow(2n, 'x-ai/grok-4.5', 'xai/grok-4.5', 2.5),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'grok-4.5'))
      expect(candidates.map((c) => c.modelId)).toEqual(['grok-4.5'])
    })

    it('does not pool a peer declaring a DIFFERENT canonical', () => {
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        canonRow(1n, 'grok-4.5', 'xai/grok-4.5', 3.0),
        canonRow(2n, 'grok-4.3', 'xai/grok-4.3', 2.5),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'grok-4.5'))
      expect(candidates.map((c) => c.modelId)).toEqual(['grok-4.5'])
    })

    it('does not pool a sourced peer into a canonical (closed-frontier) group', () => {
      // The canonical tier is closed-weights only: a peer that declares a source
      // belongs to the stronger source tier and must not ride along here.
      setUnifyEquivalentModels(true)
      setCatalogSnapshot([
        canonRow(1n, 'grok-4.5', 'xai/grok-4.5', 3.0),
        canonRow(2n, 'x-ai/grok-4.5', undefined, 2.5, { source: 'hf:xai/grok-4.5' }),
      ])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'grok-4.5'))
      expect(candidates.map((c) => c.modelId)).toEqual(['grok-4.5'])
    })

    it('agrees with the picker: the merged row’s operators are exactly the dispatch pool', () => {
      setUnifyEquivalentModels(true)
      const rows = [
        canonRow(1n, 'grok-4.5', 'xai/grok-4.5', 3.0),
        canonRow(2n, 'x-ai/grok-4.5', 'xai/grok-4.5', 2.5),
        canonRow(3n, 'grok-4.5', 'xai/grok-4.5', 9.0),
      ]
      setCatalogSnapshot(rows)

      const merged = uniqueModelsFromCatalog(rows, false, [], false, false, true)
      expect(merged).toHaveLength(1)
      expect(merged[0]!.identityBasis).toBe('canonical')
      const rowPairs = merged[0]!.servingOperators
        .map((s) => `${s.operator.id}:${s.modelId}`)
        .sort()

      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'grok-4.5'))
      const poolPairs = [...new Set(candidates.map((c) => `${c.operatorId}:${c.modelId}`))].sort()

      expect(poolPairs).toEqual(rowPairs)
    })
  })

  describe('auto-mode route-family cascade', () => {
    // A text row with a declared input price, so compareUniqueModelRows can order
    // the cascade by price rather than falling through to the operator-id tiebreak.
    // Both rates, never just one: the shared primitive prices a request as
    // input·tokens + output·tokens and treats a HALF-declared card as
    // unpriceable (+Infinity, so it sorts last — see the
    // price_sort_partial_declaration golden vector), since it can't tell a free
    // rate from an unadvertised one. A fixture declaring only an input rate would
    // therefore make every operator here tie at +Infinity and fall through to id
    // order, quietly testing nothing about price.
    function pricedRow(id: bigint, model: string, inputUsd: number): CatalogRow {
      const r = row(id, model)
      r.modelInfos.set(model, {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        inputUsdPer1m: inputUsd,
        outputUsdPer1m: inputUsd * 2,
      })
      return r
    }

    // A dedicated image-generation row (image output + served gen route).
    function imageGenRow(id: bigint, model: string): CatalogRow {
      const r = row(id, model)
      r.modelInfos.set(model, {
        inputModalities: ['text', 'image'],
        outputModalities: ['image'],
        contextWindow: 128_000,
        imageRateMicroUsdc: 100_000,
        servesImageGen: true,
      })
      return r
    }

    function selectedImageBinding(operatorId: bigint, modelId: string): ActiveOperatorBinding {
      return {
        operatorId,
        nodeId: 0n,
        modelId,
        baseUrl: `https://op${operatorId}.example`,
        contextWindow: 128_000,
        maxOutputTokens: 4096,
        outputModalities: ['image'],
        inputModalities: ['text', 'image'],
      }
    }

    it('manual mode (no autoModeRoute) never cascades past same-model peers', () => {
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm2'), row(3n, 'm3')])
      const candidates = resolveDispatchCandidates(selectedBinding(1n, 'm1'))
      // Only the selected model — byte-identical to same-model-peers-only behaviour.
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    // The gate has to hold on the CASCADE, not just on the same-model peers.
    // Every other require_tee case here runs manual mode, and manual mode never
    // reaches this branch — which is how the auto-mode fallback shipped
    // routing to unattested nodes: `uniqueModelsFromCatalog` was called without
    // `requireTee`, so each family row arrived carrying a `defaultOperator`
    // picked from the unfiltered set and went straight into the queue.
    it('under Auto, the family cascade never falls back to an unattested node', () => {
      const attested = teeRow(1n, 'm1')
      setRequireTee(true)
      setCatalogSnapshot([attested, row(2n, 'm2'), row(3n, 'm3')])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // Only the attested node's own model. m2/m3 are real fallbacks the user
      // would otherwise reach — and neither node has been attested.
      expect(candidates.map((c) => c.operatorId)).toEqual([1n])
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    // The cascade needs BOTH gates, and this is the one the case above cannot
    // see. `uniqueModelsFromCatalog` filters rows with the LAX display
    // predicate, which deliberately keeps a node that attested moments ago and
    // is between ephemeral keys — right for a picker row, wrong for a prompt.
    // Passing `requireTee` alone therefore still queued this node; the cascade
    // has to re-ask the strict per-binding question itself.
    it('under Auto, does not cascade to a node whose verdict is mid-rotation', () => {
      const selected = teeRow(1n, 'm1')
      const peer = teeRow(2n, 'm2')
      foldVerdicts(selected, peer)
      setRequireTee(true)
      // The peer's advertisement expired: the registry holds no recipient its
      // verdict could be about. The picker keeps showing the row (see
      // filterAttested); dispatch must not use it.
      setCatalogSnapshot([selected, betweenKeys(peer)])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      expect(candidates.map((c) => c.modelId)).toEqual(['m1'])
    })

    // The other half of that gate: an attested peer serving a DIFFERENT model
    // must still be reachable, or the fix would have been "turn the cascade
    // off under require_tee", which is not the same thing.
    it('under Auto, an attested family peer is still a fallback', () => {
      const first = teeRow(1n, 'm1')
      const second = teeRow(2n, 'm2')
      setRequireTee(true)
      setCatalogSnapshot([first, second, row(3n, 'm3')])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm2'])
    })

    // ...and the third case, which is the one the two above leave open. A
    // model's row carries ONE `defaultOperator`, chosen by the lax display
    // filter, so the strict re-check can land on a node that is merely between
    // ephemeral keys while a SIBLING serving the same model holds a current
    // verdict. Dropping the row there discards a model auto mode could have
    // used, for a reason that has nothing to do with the model — and it
    // happens to every attested node on every 20-minute key rotation.
    it('under Auto, promotes an attested peer when the family default is mid-rotation', () => {
      const selected = teeRow(1n, 'm1')
      // Both serve m2. The cheaper one wins `defaultOperator`, then rotates.
      const cheapDefault = { ...teeRow(2n, 'm2'), ...{} }
      cheapDefault.modelInfos.set('m2', {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        inputUsdPer1m: 1,
        outputUsdPer1m: 2,
      })
      const pricierPeer = teeRow(3n, 'm2')
      pricierPeer.modelInfos.set('m2', {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        inputUsdPer1m: 9,
        outputUsdPer1m: 18,
      })
      foldVerdicts(selected, cheapDefault, pricierPeer)
      setRequireTee(true)
      setCatalogSnapshot([selected, betweenKeys(cheapDefault), pricierPeer])

      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // m2 survives — served by the operator that IS attested right now, not
      // by the rotating default.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [3n, 'm2'],
      ])
    })

    // The cascade's ROW REBUILD has to be given the constraint too, and not
    // because of safety — the strict gate two lines down already owns that, as the
    // two mid-rotation cases above show. What it owns is PRICE AND AVAILABILITY:
    // each row's `defaultOperator` / `defaultModelInfo` come from whatever set was
    // passed, and those feed `compareUniqueModelRows`, the affordability predicate
    // and the free/paid split. Rebuild from the unfiltered set and the cascade is
    // ordered by an unattested node's rate card, then dispatches to a different,
    // dearer node — the user is quoted one price and charged by another.
    it('under Auto, orders the cascade by the ATTESTED node’s price, not the cheapest in the fleet', () => {
      const selected = teeRow(1n, 'm1')
      // m2 is served by a cheap UNATTESTED node and a dear attested one. Under the
      // constraint only the dear one is real, so m2 must sort at 10 — but the
      // unfiltered view would default it to 1 and float it ahead of m3.
      const m2Cheap = row(2n, 'm2')
      m2Cheap.modelInfos.set('m2', {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        inputUsdPer1m: 1,
        outputUsdPer1m: 2,
      })
      const m2Attested = teeRow(3n, 'm2')
      m2Attested.modelInfos.set('m2', {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        inputUsdPer1m: 10,
        outputUsdPer1m: 20,
      })
      const m3Attested = teeRow(4n, 'm3')
      m3Attested.modelInfos.set('m3', {
        inputModalities: ['text'],
        outputModalities: ['text'],
        contextWindow: 128_000,
        inputUsdPer1m: 5,
        outputUsdPer1m: 10,
      })
      setRequireTee(true)
      setCatalogSnapshot([selected, m2Cheap, m2Attested, m3Attested])

      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )

      // m3 ($5 attested) ahead of m2 ($10 attested). And m2's candidate is the
      // ATTESTED operator — so the fixture really did reach the gate, and the
      // ordering above is not just the unattested node being dropped outright.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [4n, 'm3'],
        [3n, 'm2'],
      ])
    })

    it('under Auto, appends the rest of the text family next-cheapest-first, excluding the selected model', () => {
      setCatalogSnapshot([pricedRow(1n, 'm1', 1), pricedRow(2n, 'm2', 10), pricedRow(3n, 'm3', 5)])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // selected m1 first (same-model), then the cheaper family model (m3=$5)
      // ahead of the pricier one (m2=$10) — compareUniqueModelRows input-price asc.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [3n, 'm3'],
        [2n, 'm2'],
      ])
    })

    it('represents each family model once, by its cheapest-eligible operator', () => {
      setCatalogSnapshot([
        row(1n, 'm1'), // selected
        pricedRow(2n, 'm2', 10), // pricier m2 server
        pricedRow(5n, 'm2', 3), // cheaper m2 server → the one the cascade picks
      ])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // m2 appears exactly once, represented by its cheapest operator (5, $3).
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [5n, 'm2'],
      ])
    })

    // The cascade rebuilds the picker's view, so it has to rebuild it with the
    // USER's "Combine equivalent models" setting — which ships ON. Every other
    // test in this describe runs with the beforeEach pin (off), which is also
    // the value the omitted argument used to default to, so the shipped
    // configuration was the one nothing exercised: two spellings of one model
    // arrived as two cascade entries ranked against a picker showing one merged
    // row, with a different representative operator.
    it('the cascade merges equivalent spellings when the setting is on, exactly as the picker does', () => {
      setUnifyEquivalentModels(true)
      const source = 'hf:zai-org/GLM-5.2'
      const sourced = (id: bigint, model: string, inputUsd: number): CatalogRow => {
        const r = pricedRow(id, model, inputUsd)
        r.modelInfos.get(model)!.source = source
        return r
      }
      const rows = [
        row(1n, 'm1'), // selected
        sourced(2n, 'glm-5.2', 10), // pricier spelling
        sourced(5n, 'zai-org/GLM-5.2', 3), // cheaper spelling of the SAME model
      ]
      setCatalogSnapshot(rows)

      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // One cascade entry for the merged model, carrying the merged row's
      // representative (the cheaper spelling, reserved under its OWN wire id).
      // Unmerged, this was two entries — 5/zai-org/GLM-5.2 then 2/glm-5.2.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [5n, 'zai-org/GLM-5.2'],
      ])
      // …and that entry is the row the picker would have offered: same model
      // count, same defaultOperator. This is the invariant stated above the
      // cascade ("what Auto falls back to" == "what Auto would have picked").
      // Every argument has to match the call the cascade makes, since matching
      // ARGUMENTS is the thing under test — `preferImageTools` included: this is
      // a RESPONSES route, so the cascade passes `imgBudget > 0`, and the
      // beforeEach pins the budget at DEFAULT_MAX_IMAGES_PER_REQUEST (1) → true.
      const merged = uniqueModelsFromCatalog(rows, true, [], false, false, true).filter(
        (r) => r.modelId !== 'm1',
      )
      expect(merged).toHaveLength(1)
      expect(merged[0]!.defaultOperator.id).toBe(5n)
      // `modelId` is the default operator's OWN spelling — the id dispatch
      // reserves under, which is what the cascade entry above carries.
      expect(merged[0]!.modelId).toBe('zai-org/GLM-5.2')
    })

    // The other direction, which the test above cannot see: it pins that the
    // cascade merges when the setting is ON, and a hardcoded `true` satisfies it
    // just as well as reading the setting. Then a user who turns "Combine
    // equivalent models" OFF gets a cascade that still merges while the picker
    // does not — the same picker/cascade disagreement, mirrored. Both directions
    // together are what actually pin "the cascade reads the SETTING".
    it('the cascade keeps equivalent spellings separate when the setting is off', () => {
      setUnifyEquivalentModels(false)
      const source = 'hf:zai-org/GLM-5.2'
      const sourced = (id: bigint, model: string, inputUsd: number): CatalogRow => {
        const r = pricedRow(id, model, inputUsd)
        r.modelInfos.get(model)!.source = source
        return r
      }
      const rows = [
        row(1n, 'm1'), // selected
        sourced(2n, 'glm-5.2', 10),
        sourced(5n, 'zai-org/GLM-5.2', 3),
      ]
      setCatalogSnapshot(rows)

      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // Two cascade entries — one per wire id, cheapest first — exactly the rows
      // the picker offers with merging off.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [5n, 'zai-org/GLM-5.2'],
        [2n, 'glm-5.2'],
      ])
    })

    it('the text cascade excludes image-output models', () => {
      setCatalogSnapshot([row(1n, 'm1'), imageGenRow(2n, 'flux')])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      expect(candidates.map((c) => c.modelId)).toEqual(['m1']) // flux (image) not appended
    })

    it('the cascade honours onlyFavorites (a family model served only by a non-favorite is dropped)', () => {
      setFavoriteOperators(new Set([1n, 3n]))
      setOnlyFavorites(true)
      setCatalogSnapshot([row(1n, 'm1'), row(2n, 'm2'), row(3n, 'm3')])
      const candidates = resolveDispatchCandidates(
        selectedBinding(1n, 'm1'),
        ENDPOINT_RESPONSES,
        'text-general',
      )
      // m2 (served only by non-favorite op2) is excluded; m3 (favorite op3) stays.
      expect(candidates.map((c) => [c.operatorId, c.modelId])).toEqual([
        [1n, 'm1'],
        [3n, 'm3'],
      ])
    })

    it('under Auto, an image route cascades into the image family and excludes text', () => {
      setCatalogSnapshot([imageGenRow(1n, 'flux'), imageGenRow(2n, 'sdxl'), row(3n, 'm1')])
      const candidates = resolveDispatchCandidates(
        selectedImageBinding(1n, 'flux'),
        ENDPOINT_IMAGES,
        'image-generation-new',
      )
      // flux (selected) first, then the other image model; the text model m1 is excluded.
      expect(candidates.map((c) => c.modelId)).toEqual(['flux', 'sdxl'])
    })

    describe('$0 trial user (freeOnly): no paid fallback, modality-scoped', () => {
      // Model with no input price is "free" (affordable at $0); a priced one is
      // paid. Image rows carry an image rate but no input price, so key the
      // predicate on the image rate too — a paid image model is unaffordable.
      const freeAtZero = (info: ModelInfo | null | undefined): boolean =>
        !info?.inputUsdPer1m && !info?.imageRateMicroUsdc

      it('text route widens to the free family model, never the paid fallback', () => {
        setAffordabilitySnapshot(freeAtZero)
        setAutoModeMirror({ enabled: true, freeOnly: true, resolveRoute: () => null })
        // selected free m1, a paid m2, a free m3.
        setCatalogSnapshot([row(1n, 'm1'), pricedRow(2n, 'm2', 10), row(3n, 'm3')])
        const candidates = resolveDispatchCandidates(
          selectedBinding(1n, 'm1'),
          ENDPOINT_RESPONSES,
          'text-general',
        )
        // m1 (selected) + free m3; the paid m2 is NOT appended as a fallback.
        expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm3'])
      })

      it('image route appends no paid image candidates (blocked upstream)', () => {
        setAffordabilitySnapshot(freeAtZero) // both flux + sdxl are paid → unaffordable
        setAutoModeMirror({ enabled: true, freeOnly: true, resolveRoute: () => null })
        setCatalogSnapshot([imageGenRow(1n, 'flux'), imageGenRow(2n, 'sdxl')])
        const candidates = resolveDispatchCandidates(
          selectedImageBinding(1n, 'flux'),
          ENDPOINT_IMAGES,
          'image-generation-new',
        )
        // Only the selected same-model peer; sdxl (paid) is NOT appended.
        expect(candidates.map((c) => c.modelId)).toEqual(['flux'])
      })

      it('a loading balance (neither funded nor freeOnly) keeps the soft fallback to the full family', () => {
        setAffordabilitySnapshot(() => false) // can afford nothing this turn
        setAutoModeMirror({ enabled: true, freeOnly: false, resolveRoute: () => null })
        setCatalogSnapshot([row(1n, 'm1'), pricedRow(2n, 'm2', 10)])
        const candidates = resolveDispatchCandidates(
          selectedBinding(1n, 'm1'),
          ENDPOINT_RESPONSES,
          'text-general',
        )
        // Soft fallback intact: m2 still appended so Auto resolves; the
        // send-time gate owns their "add funds" case.
        expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm2'])
      })
    })

    // The cascade must agree with resolveRepresentativeRow: "what Auto falls back
    // to" and "what Auto would have picked" are the same answer by construction,
    // so a free model the resolver just excluded can't reappear here.
    describe('funded account: the cascade drops free models too', () => {
      // Exactly-0 rates are what a genuinely free model advertises; undefined
      // rates mean "price unknown", which is NOT free.
      const isFree = (info: ModelInfo | null | undefined): boolean =>
        info != null && info.inputUsdPer1m === 0 && !info.imageRateMicroUsdc

      it('excludes the free family model, appending only the paid one', () => {
        setAffordabilitySnapshot(() => true)
        setAutoModeMirror({
          enabled: true,
          freeOnly: false,
          funded: true,
          isFree,
          resolveRoute: () => null,
        })
        // selected m1, a FREE m2, a paid m3.
        setCatalogSnapshot([row(1n, 'm1'), pricedRow(2n, 'm2', 0), pricedRow(3n, 'm3', 10)])
        const candidates = resolveDispatchCandidates(
          selectedBinding(1n, 'm1'),
          ENDPOINT_RESPONSES,
          'text-general',
        )
        expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm3'])
      })

      it('the SAME catalog keeps the free model for a $0 trial account', () => {
        // Guard arm: identical fixture, only the account posture differs.
        setAffordabilitySnapshot((info) => isFree(info))
        setAutoModeMirror({ enabled: true, freeOnly: true, resolveRoute: () => null })
        setCatalogSnapshot([row(1n, 'm1'), pricedRow(2n, 'm2', 0), pricedRow(3n, 'm3', 10)])
        const candidates = resolveDispatchCandidates(
          selectedBinding(1n, 'm1'),
          ENDPOINT_RESPONSES,
          'text-general',
        )
        // Free m2 stays; paid m3 is dropped.
        expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm2'])
      })

      it('keeps free models when excluding them would empty the family', () => {
        setAffordabilitySnapshot(() => false)
        setAutoModeMirror({
          enabled: true,
          freeOnly: false,
          funded: true,
          isFree,
          resolveRoute: () => null,
        })
        // Every row in the family is free, so the exclusion has nothing to leave.
        setCatalogSnapshot([pricedRow(1n, 'm1', 0), pricedRow(2n, 'm2', 0)])
        const candidates = resolveDispatchCandidates(
          selectedBinding(1n, 'm1'),
          ENDPOINT_RESPONSES,
          'text-general',
        )
        // Last resort beats stranding the cascade with no candidates at all.
        expect(candidates.map((c) => c.modelId)).toEqual(['m1', 'm2'])
      })
    })
  })
})
