import { describe, expect, it } from 'vitest'
import { deriveWeightsConsensus } from './catalog.ts'
import type { ModelInfo } from '../stream/operator-details.ts'
import type { Reachability } from './catalog.ts'

const da = `sha256:${'a'.repeat(64)}`
const db = `sha256:${'b'.repeat(64)}`

// op builds a minimal serving-operator entry for deriveWeightsConsensus.
function op(
  reachability: Reachability,
  weightsDigest?: string,
): {
  modelInfo: ModelInfo | null
  reachability: Reachability
} {
  const modelInfo: ModelInfo | null = weightsDigest
    ? { inputModalities: [], outputModalities: [], weightsDigest }
    : { inputModalities: [], outputModalities: [] }
  return { modelInfo, reachability }
}

describe('deriveWeightsConsensus (cross-operator mismatch, client-side)', () => {
  it('all reachable operators agree → consensus, no mismatch', () => {
    expect(deriveWeightsConsensus([op('ok', da), op('ok', da)])).toEqual({
      weightsMismatch: false,
      weightsConsensus: da,
    })
  })

  it('≥2 distinct digests among reachable operators → mismatch, no consensus', () => {
    expect(deriveWeightsConsensus([op('ok', da), op('ok', db)])).toEqual({
      weightsMismatch: true,
    })
  })

  it('a non-ok operator with a conflicting digest does NOT trigger a false mismatch', () => {
    // op2 is 'incompatible' (responded but unusable) with a different digest — it
    // is excluded from the vote, so op1's digest stands as consensus.
    expect(deriveWeightsConsensus([op('ok', da), op('incompatible', db)])).toEqual({
      weightsMismatch: false,
      weightsConsensus: da,
    })
  })

  it('operators with no digest are ignored (single verifiable → consensus)', () => {
    expect(deriveWeightsConsensus([op('ok', da), op('ok', undefined)])).toEqual({
      weightsMismatch: false,
      weightsConsensus: da,
    })
  })

  it('no reachable digests → neither consensus nor mismatch (unknown)', () => {
    expect(deriveWeightsConsensus([op('ok', undefined), op('failing', db)])).toEqual({
      weightsMismatch: false,
    })
  })

  it('empty input → neither', () => {
    expect(deriveWeightsConsensus([])).toEqual({ weightsMismatch: false })
  })
})
