import { describe, expect, it } from 'vitest'
import { composePickerRows, uniqueRowKey } from './picker-rows.ts'
import type { UniqueModelRow } from './catalog.ts'

// `composePickerRows` reads modelId, teeAttestedOnly, and the serving operators'
// spellings — nothing else, and deliberately no attestation store. The whole
// point of the split is that the picker's display decision is a pure function of
// two already-built lists.
// The attested arm's key shape, written once. NUL-separated rather than a
// readable prefix so a model id containing the prefix cannot collide with its own
// twin — see `uniqueRowKey`.
const TEE_KEY = (modelId: string) => `tee\u0000${modelId}`

function row(
  modelId: string,
  teeAttestedOnly = false,
  spellings: string[] = [modelId],
): UniqueModelRow {
  return {
    modelId,
    displayModelId: modelId,
    teeAttestedOnly,
    servingOperators: [{ modelId, modelIds: spellings }],
  } as unknown as UniqueModelRow
}

describe('uniqueRowKey', () => {
  // The plain arm returning the bare model id is load-bearing, not incidental:
  // every existing picker test reaches a row by `data-model-id` or by its
  // listbox option id, so a prefix on this arm would rewrite all of them.
  it('is the bare model id for a plain row', () => {
    expect(uniqueRowKey(row('grok-4.6'))).toBe('grok-4.6')
  })

  it('distinguishes the attested twin of the same model', () => {
    expect(uniqueRowKey(row('grok-4.6', true))).not.toBe(uniqueRowKey(row('grok-4.6')))
  })

  // Model ids really do contain colons (`llama3:8b`), so a readable `tee:` prefix
  // would collide with a plain row for a model literally named that — putting the
  // two on one ref, one keyboard slot and one detail card.
  it('cannot be collided with by a plain row whose model id mimics the prefix', () => {
    // A readable `tee:` prefix DID collide here, and colons are ordinary in model
    // ids (`llama3:8b`). The separator is NUL instead, which no wire id can carry
    // — so the only id that could still collide is one this transport cannot
    // represent.
    expect(uniqueRowKey(row('m', true))).not.toBe(uniqueRowKey(row('tee:m')))
  })
})

describe('composePickerRows', () => {
  it('returns the plain list unchanged when nothing is attested', () => {
    const rows = [row('a'), row('b')]
    expect(composePickerRows(rows, []).map(uniqueRowKey)).toEqual(['a', 'b'])
  })

  // The headline case: one model, two kinds of node, two rows, in the model's
  // own position in the list rather than hoisted out of it.
  it('splices the attested twin directly before its plain partner', () => {
    const rows = [row('a'), row('grok-4.6'), row('z')]
    const out = composePickerRows(rows, [row('grok-4.6', true)])
    expect(out.map(uniqueRowKey)).toEqual(['a', TEE_KEY('grok-4.6'), 'grok-4.6', 'z'])
  })

  // BADGED FIRST: confidential hardware is the stronger option, so it leads.
  // Note what this also decides — `DialogPickerBody` commits the top result on
  // Enter while the user is narrowing via search, so a type-and-Enter on a split
  // model commits the PINNED variant.
  it('puts the badged twin ahead of the plain row', () => {
    const out = composePickerRows([row('m')], [row('m', true)])
    expect(out[0].teeAttestedOnly).toBe(true)
    expect(out[1].teeAttestedOnly).toBe(false)
  })

  // An all-attested model is ONE badged row, not a row and an identical copy.
  it('drops the twin when the plain partner is already attested-only', () => {
    const plain = row('m', true)
    expect(composePickerRows([plain], [row('m', true)]).map(uniqueRowKey)).toEqual([TEE_KEY('m')])
  })

  // The global-preference case falls out of the same rule with no special
  // handling, because `uniqueModelRowVariants` hands back the SAME array there.
  it('drops every twin when both lists are the same array', () => {
    const rows = [row('a', true), row('b', true)]
    expect(composePickerRows(rows, rows).map(uniqueRowKey)).toEqual([TEE_KEY('a'), TEE_KEY('b')])
  })

  // Twins are paired by any spelling the plain row covers, because a merged row
  // spans several and each pass picks its own cheapest default — so the attested
  // twin's `modelId` need not be the plain row's.
  it('pairs a twin whose model id is a non-default spelling of the plain row', () => {
    const plain = row('glm-5.2', false, ['glm-5.2', 'zai-org/GLM-5.2'])
    const out = composePickerRows([plain], [row('zai-org/GLM-5.2', true)])
    expect(out.map(uniqueRowKey)).toEqual([TEE_KEY('zai-org/GLM-5.2'), 'glm-5.2'])
  })

  // Adjacency is structural, so it survives any stable filter of the composed
  // list — which is what the pill / family / favorites filters apply.
  it('keeps twins adjacent through a filter of the composed list', () => {
    const out = composePickerRows([row('a'), row('m'), row('b')], [row('m', true)])
    const kept = out.filter((r) => r.modelId !== 'a')
    expect(kept.map(uniqueRowKey)).toEqual([TEE_KEY('m'), 'm', 'b'])
  })

  // Unreachable from correct input (the attested slice is a subset), so this
  // pins the DEGRADATION: a row that cannot be paired is appended, never
  // dropped. Losing it silently would take a model the user can route to off
  // the screen with nothing to see.
  it('appends an unpairable attested row rather than dropping it', () => {
    const out = composePickerRows([row('a')], [row('orphan', true)])
    expect(out.map(uniqueRowKey)).toEqual(['a', TEE_KEY('orphan')])
  })

  it('does not mutate the input list', () => {
    const rows = [row('a'), row('m')]
    composePickerRows(rows, [row('m', true)])
    expect(rows.map(uniqueRowKey)).toEqual(['a', 'm'])
  })
})
