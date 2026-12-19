import { describe, expect, it } from 'vitest'
import { modelCapacityOf } from '@txnlab/zerosignal'
import type { OperatorDetailsModel } from '@txnlab/zs-proto/inject'

import { fakeCapacity, fakeOperator } from '../test/fake-discovery.ts'
import { modelInfoOf } from './catalog-rows.ts'

// The tier lands verbatim in the UI as a privacy claim, so a node must not be
// able to mint its own reassuring label. The filter is the SDK's: modelCapacityOf
// keeps a tier only when isKnownRetention accepts it and otherwise leaves ''.
// What the client owns is the mapping after it, which must read '' as no tier
// and pass a known tier through untouched.
describe('catalog rows: retention', () => {
  const op = fakeOperator({ id: 1, serves: ['m1'] })

  // Every defined tier must survive, or a mapper that accidentally allow-listed
  // a subset would pass on one of them.
  it.each([
    'tee_attested',
    'upstream_confirmed',
    'upstream_enforced',
    'no_upstream',
    'operator_declared',
  ])('keeps %s', (tier) => {
    expect(modelInfoOf(fakeCapacity({ retention: tier }), op).retention).toBe(tier)
  })

  it('leaves retention undefined when the node advertises none', () => {
    const info = modelInfoOf(fakeCapacity({ retention: '' }), op)
    expect(info.retention).toBeUndefined()
    expect('retention' in info).toBe(false)
  })

  it('leaves retention undefined for a model the node lists without a capacity', () => {
    expect(modelInfoOf(undefined, op).retention).toBeUndefined()
  })

  // The probe path end to end: the wire entry through the SDK's capacity and
  // then this mapper. A value this build has never heard of is dropped, not
  // passed through.
  function viaProbe(retention: unknown) {
    const m = { id: 'm1', input_modalities: ['text'], output_modalities: ['text'] } as Record<
      string,
      unknown
    >
    if (retention !== undefined) m.retention = retention
    return modelInfoOf(modelCapacityOf(m as unknown as OperatorDetailsModel), op).retention
  }

  it('keeps a defined tier advertised on the wire', () => {
    expect(viaProbe('upstream_enforced')).toBe('upstream_enforced')
  })

  it.each(['mathematically_impossible_to_retain', 'fully_private', 'zdr', 'TEE_ATTESTED', ''])(
    'drops the unrecognized tier %o',
    (tier) => {
      expect(viaProbe(tier)).toBeUndefined()
    },
  )

  it('leaves retention undefined when the wire entry has none', () => {
    expect(viaProbe(undefined)).toBeUndefined()
  })

  it.each([42, true, null, { tier: 'no_upstream' }, ['no_upstream']])(
    'ignores the non-string %o',
    (tier) => {
      expect(viaProbe(tier)).toBeUndefined()
    },
  )
})
