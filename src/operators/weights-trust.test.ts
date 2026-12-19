import { afterEach, describe, expect, it } from 'vitest'

import { PROTO_VERSION } from '@txnlab/zs-proto/wire'
import type { ActiveOperatorBinding } from './active-binding.ts'
import { uniqueModelsFromCatalog, type CatalogRow } from './catalog.ts'
import type { ModelInfo } from '../stream/operator-details.ts'
import { resolveDispatchCandidates, setCatalogSnapshot } from './dispatch-candidates.ts'
import {
  contradictedWeightsCheck,
  contradictsWeightsConsensus,
  weightsConsensus,
} from './weights-trust.ts'

const MODEL = 'kimi-k3'
const REAL = 'sha256:aaaa'
const FAKE = 'sha256:bbbb'

/** A node serving MODEL with `digest` under `owner`. An empty digest is an
 *  operator that publishes none — the hosted-passthrough case. */
function row(id: bigint, owner: string, digest: string, model = MODEL): CatalogRow {
  const info: ModelInfo = {
    inputModalities: ['text'],
    outputModalities: ['text'],
    contextWindow: 128_000,
  }
  if (digest) info.weightsDigest = digest
  return {
    operator: {
      id,
      nodeId: 0n,
      ownerAddr: owner,
      signingAddr: `SIGN-${id}`,
      signingPubKey: new Uint8Array(32),
      nfdAppId: 0n,
      baseUrl: `https://op${id}.example`,
      ttftEwmaMs: 0n,
      tokensPerSecEwma: 0n,
    },
    models: [model],
    modelInfos: new Map([[model, info]]),
    builtinTools: [],
    reachability: 'ok',
    protoVersion: PROTO_VERSION,
    lastResolvedAt: Date.now(),
  }
}

function binding(operatorId: bigint, modelId = MODEL): ActiveOperatorBinding {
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

const byNodeOf = (rows: CatalogRow[]): Map<string, CatalogRow> =>
  new Map(rows.map((r) => [`${r.operator.id}:${r.operator.nodeId}`, r]))

describe('weightsConsensus', () => {
  it('takes the digest a majority of distinct owners advertise', () => {
    const rows = [row(1n, 'A', REAL), row(2n, 'B', REAL), row(3n, 'C', FAKE)]
    expect(weightsConsensus(rows, MODEL)).toBe(REAL)
  })

  it('is undecided when one owner publishes each', () => {
    // Two claims, no minority: with one publisher on each side there is nothing
    // to call a contradiction.
    expect(weightsConsensus([row(1n, 'A', REAL), row(2n, 'B', FAKE)], MODEL)).toBeUndefined()
  })

  it('is undecided on a tie for the lead', () => {
    // The legitimate-divergence guard: two camps of equal standing mean we do
    // not know which is right, so nobody may be picked as the villain.
    const rows = [row(1n, 'A', REAL), row(2n, 'B', REAL), row(3n, 'C', FAKE), row(4n, 'D', FAKE)]
    expect(weightsConsensus(rows, MODEL)).toBeUndefined()
  })

  it('counts one owner once however many nodes it runs', () => {
    // The sybil rule. Four nodes echoing one config is one opinion; counting it
    // as four would let a single operator manufacture a majority against an
    // honest peer for the price of extra node registrations.
    const rows = [
      row(1n, 'LIAR', FAKE),
      row(2n, 'LIAR', FAKE),
      row(3n, 'LIAR', FAKE),
      row(4n, 'LIAR', FAKE),
      row(5n, 'B', REAL),
    ]
    expect(weightsConsensus(rows, MODEL)).toBeUndefined()
  })

  it('needs more than one publisher', () => {
    const rows = [row(1n, 'A', REAL), row(2n, 'B', ''), row(3n, 'C', '')]
    expect(weightsConsensus(rows, MODEL)).toBeUndefined()
  })

  it('folds case so a hand-written pin in caps still agrees', () => {
    const rows = [row(1n, 'A', 'SHA256:AAAA'), row(2n, 'B', REAL), row(3n, 'C', FAKE)]
    expect(weightsConsensus(rows, MODEL)).toBe(REAL)
  })

  it('folds ASCII only, as Go does', () => {
    // U+212A KELVIN SIGN lowercases to 'k' in JS but not in Go's ASCII fold, so
    // a Unicode fold would merge two digests Go keeps apart.
    const rows = [row(1n, 'A', 'sha256:kaaa'), row(2n, 'B', 'sha256:Kaaa')]
    expect(weightsConsensus(rows, MODEL)).toBeUndefined()
  })

  it('ignores rows with no owner address', () => {
    // Distinctness can't be established without an owner, so these supply no
    // evidence — leaving one real publisher, which is not a consensus.
    const rows = [row(1n, '', FAKE), row(2n, '', FAKE), row(3n, 'C', REAL)]
    expect(weightsConsensus(rows, MODEL)).toBeUndefined()
  })

  it('does not let another model vote', () => {
    const rows = [row(1n, 'A', REAL, 'other'), row(2n, 'B', REAL, 'other'), row(3n, 'C', FAKE)]
    expect(weightsConsensus(rows, MODEL)).toBeUndefined()
  })
})

describe('contradictsWeightsConsensus', () => {
  it('is false for an operator publishing nothing', () => {
    // The passthrough case — grok/gpt/claude have no local weights to hash, so
    // silence must stay free even when peers publish.
    expect(contradictsWeightsConsensus(row(1n, 'A', ''), MODEL, REAL)).toBe(false)
  })

  it('is false with no consensus to contradict', () => {
    expect(contradictsWeightsConsensus(row(1n, 'A', FAKE), MODEL, undefined)).toBe(false)
  })

  it('is true for a minority digest', () => {
    expect(contradictsWeightsConsensus(row(1n, 'A', FAKE), MODEL, REAL)).toBe(true)
  })

  it('does not let a Unicode case fold hide a contradiction', () => {
    expect(contradictsWeightsConsensus(row(1n, 'A', 'sha256:Kaaa'), MODEL, 'sha256:kaaa')).toBe(
      true,
    )
  })

  it('is false for an unknown row', () => {
    expect(contradictsWeightsConsensus(undefined, MODEL, REAL)).toBe(false)
  })
})

describe('contradictedWeightsCheck', () => {
  const rows = [row(1n, 'LIAR', FAKE), row(2n, 'B', REAL), row(3n, 'C', REAL), row(4n, 'D', REAL)]
  const byNode = byNodeOf(rows)

  it('flags only the minority digest', () => {
    const contradicted = contradictedWeightsCheck(byNode, rows)
    expect([1n, 2n, 3n, 4n].map((id) => contradicted(binding(id)))).toEqual([
      true,
      false,
      false,
      false,
    ])
  })

  it('judges each binding under its own model id', () => {
    // The pool can span equivalent spellings, so a candidate bound to a
    // different wire id must be voted on under THAT id — here nobody disputes
    // 'other', so the same owner's node is not flagged.
    const spellingRows = [...rows, row(9n, 'LIAR', FAKE, 'other')]
    const contradicted = contradictedWeightsCheck(byNodeOf(spellingRows), spellingRows)
    expect(contradicted(binding(9n, 'other'))).toBe(false)
  })

  it('is false for a node missing from the catalog', () => {
    expect(contradictedWeightsCheck(byNode, rows)(binding(7n))).toBe(false)
  })
})

describe('resolveDispatchCandidates weights demotion', () => {
  afterEach(() => setCatalogSnapshot([]))

  it('drops the contradicted operator behind its peers in the real candidate list', () => {
    // The scenario this exists for, end to end: three operators agree on the
    // model's digest and a fourth advertises something else while charging the
    // same price. Op 1 is the SELECTED operator, so AFFINITY_PREFER would
    // normally pin it first — but no pin is exempt from the weights demotion,
    // least of all a routing preference.
    setCatalogSnapshot([row(1n, 'LIAR', FAKE), row(2n, 'B', REAL), row(3n, 'C', REAL)])
    const candidates = resolveDispatchCandidates(binding(1n))
    expect(candidates.map((c) => c.operatorId)).toEqual([2n, 3n, 1n])
  })

  it('leaves the order untouched when the contradicting operator publishes nothing', () => {
    setCatalogSnapshot([row(1n, 'A', ''), row(2n, 'B', REAL), row(3n, 'C', REAL)])
    const candidates = resolveDispatchCandidates(binding(1n))
    expect(candidates.map((c) => c.operatorId)).toEqual([1n, 2n, 3n])
  })
})

describe('uniqueModelsFromCatalog default operator', () => {
  // Auto-mode's route-family cascade represents each fallback model by exactly
  // ONE operator — the row's defaultOperator — so the demotion in
  // resolveDispatchCandidates can never reach it: there is no second candidate
  // for that model to reorder against. The trust ordering therefore has to
  // happen when the representative is CHOSEN, which is here.
  const rows = [row(1n, 'LIAR', FAKE), row(2n, 'B', REAL), row(3n, 'C', REAL)]

  it('skips a contradicting operator when picking the row default', () => {
    // Op 1 is first in the ranked/price order (all three are priceless here, so
    // selectTargets ties break by id) and would be the default today.
    const [modelRow] = uniqueModelsFromCatalog(rows)
    expect(modelRow.defaultOperator.id).toBe(2n)
  })

  it('keeps the contradicting operator when it is the only one', () => {
    // Demote, never drop: a model served solely by the contradicted operator
    // must still be pickable, and its row must still exist.
    const soloRows = [
      row(1n, 'LIAR', FAKE),
      row(2n, 'B', REAL, 'other'),
      row(3n, 'C', REAL, 'other'),
    ]
    const modelRow = uniqueModelsFromCatalog(soloRows).find((r) => r.modelId === MODEL)
    expect(modelRow?.defaultOperator.id).toBe(1n)
  })

  it('leaves the default alone when there is no consensus to contradict', () => {
    // One publisher each is two claims, not a minority — nobody is the outlier,
    // so the plain price/rank order stands.
    const [modelRow] = uniqueModelsFromCatalog([row(1n, 'A', FAKE), row(2n, 'B', REAL)])
    expect(modelRow.defaultOperator.id).toBe(1n)
  })

  it('leaves the default alone when it publishes no digest at all', () => {
    // Silence is free here too: the hosted-passthrough operator must not lose
    // the row default to a peer merely for having no local weights to hash.
    const [modelRow] = uniqueModelsFromCatalog([
      row(1n, 'A', ''),
      row(2n, 'B', REAL),
      row(3n, 'C', REAL),
    ])
    expect(modelRow.defaultOperator.id).toBe(1n)
  })
})
