import { afterEach, describe, expect, it } from 'vitest'

import type { RoutableNode } from '../algorand/operators'
import type { ModelInfo } from '../stream/operator-details'
import type { SelectedModelView, UniqueModelRow } from '../operators/catalog'
import { setRequireTee } from '../operators/routing-prefs'

import {
  editCandidatePool,
  hasAnyEditCapableModel,
  pickEditBinding,
  pickRerunBinding,
} from './lightbox-edit-binding'

function operator(id: bigint, suffix: string): RoutableNode {
  return {
    id,
    nodeId: 0n,
    ownerAddr: 'A'.padEnd(58, 'A'),
    signingAddr: 'B'.padEnd(58, 'B'),
    signingPubKey: new Uint8Array(32),
    nfdAppId: 0n,
    baseUrl: `http://op${suffix}.example`,
  }
}

function row(args: {
  operatorId: bigint
  suffix: string
  modelId: string
  edit: boolean
  inputPrice?: number
  outputPrice?: number
}): UniqueModelRow {
  const info: ModelInfo = {
    inputModalities: [],
    outputModalities: args.edit ? ['image'] : ['text'],
    inputUsdPer1m: args.inputPrice,
    outputUsdPer1m: args.outputPrice,
    imageEditRateMicroUsdc: args.edit ? 200_000 : undefined,
    servesImageEdit: args.edit ? true : undefined,
    imageRateMicroUsdc: args.edit ? 100_000 : undefined,
    servesImageGen: args.edit ? true : undefined,
  }
  return {
    modelId: args.modelId,
    displayModelId: args.modelId,
    identityBasis: 'id',
    defaultOperator: operator(args.operatorId, args.suffix),
    defaultModelInfo: info,
    defaultBuiltinTools: [],
    defaultReachability: 'ok',
    servingOperators: [],
    weightsMismatch: false,
    teeAttestedOnly: false,
  }
}

describe('hasAnyEditCapableModel', () => {
  it('returns false on an empty catalog', () => {
    expect(hasAnyEditCapableModel([])).toBe(false)
  })

  it('returns false when every row is text-only', () => {
    const rows = [
      row({ operatorId: 1n, suffix: 'a', modelId: 'gpt-4o', edit: false }),
      row({ operatorId: 2n, suffix: 'b', modelId: 'gpt-4o-mini', edit: false }),
    ]
    expect(hasAnyEditCapableModel(rows)).toBe(false)
  })

  it('returns true when at least one row publishes both image-output and the image-edit capability (servesImageEdit)', () => {
    const rows = [
      row({ operatorId: 1n, suffix: 'a', modelId: 'gpt-4o', edit: false }),
      row({ operatorId: 2n, suffix: 'b', modelId: 'flux-edit', edit: true }),
    ]
    expect(hasAnyEditCapableModel(rows)).toBe(true)
  })

  it('returns false for an image-output model that omits the image-edit capability (servesImageEdit / imageEditRateMicroUsdc)', () => {
    const r: UniqueModelRow = {
      modelId: 'flux-gen-only',
      displayModelId: 'flux-gen-only',
      identityBasis: 'id',
      defaultOperator: operator(3n, 'c'),
      defaultModelInfo: {
        inputModalities: [],
        outputModalities: ['image'],
        imageRateMicroUsdc: 100_000,
        servesImageGen: true,
        // no imageEditRateMicroUsdc / servesImageEdit
      },
      defaultBuiltinTools: [],
      defaultReachability: 'ok',
      servingOperators: [],
      weightsMismatch: false,
      teeAttestedOnly: false,
    }
    expect(hasAnyEditCapableModel([r])).toBe(false)
  })
})

function selectedFromRow(r: UniqueModelRow, isStale = false): SelectedModelView {
  return {
    operator: r.defaultOperator,
    modelInfo: r.defaultModelInfo,
    builtinTools: [],
    selectedOperatorId: r.defaultOperator.id,
    selectedModelId: r.modelId,
    selectedRequireTee: false,
    isStale,
    hasResolvedOnce: true,
  }
}

const noSelection: SelectedModelView = {
  operator: null,
  modelInfo: null,
  builtinTools: [],
  selectedOperatorId: null,
  selectedModelId: null,
  selectedRequireTee: false,
  isStale: false,
  hasResolvedOnce: true,
}

describe('pickEditBinding', () => {
  it('returns null when no row in the catalog is edit-capable', () => {
    const rows = [row({ operatorId: 1n, suffix: 'a', modelId: 'gpt-4o', edit: false })]
    expect(pickEditBinding({ selected: noSelection, rows })).toBeNull()
  })

  it('prefers the user-selected model when it can edit', () => {
    const selectedRow = row({
      operatorId: 9n,
      suffix: 'sel',
      modelId: 'flux-edit-pro',
      edit: true,
    })
    const otherRow = row({
      operatorId: 1n,
      suffix: 'a',
      modelId: 'flux-edit-cheap',
      edit: true,
      inputPrice: 0.01,
    })
    const binding = pickEditBinding({
      selected: selectedFromRow(selectedRow),
      rows: [otherRow, selectedRow],
    })
    expect(binding).not.toBeNull()
    expect(binding!.modelId).toBe('flux-edit-pro')
    expect(binding!.operatorId).toBe(9n)
    expect(binding!.imageEditRateMicroUsdc).toBe(200_000)
  })

  it('falls back to the catalog cheapest when the selected model cannot edit', () => {
    const textOnly = row({ operatorId: 5n, suffix: 'sel', modelId: 'gpt-4o', edit: false })
    const editCheap = row({
      operatorId: 2n,
      suffix: 'cheap',
      modelId: 'flux-edit-a',
      edit: true,
      inputPrice: 0.005,
    })
    const editExpensive = row({
      operatorId: 1n,
      suffix: 'pricy',
      modelId: 'flux-edit-b',
      edit: true,
      inputPrice: 0.05,
    })
    const binding = pickEditBinding({
      selected: selectedFromRow(textOnly),
      rows: [editExpensive, editCheap],
    })
    expect(binding).not.toBeNull()
    expect(binding!.modelId).toBe('flux-edit-a')
    expect(binding!.operatorId).toBe(2n)
  })

  it('falls back to the catalog when no model is selected at all', () => {
    const editRow = row({
      operatorId: 4n,
      suffix: 'only',
      modelId: 'flux-edit',
      edit: true,
      inputPrice: 0.01,
    })
    const binding = pickEditBinding({ selected: noSelection, rows: [editRow] })
    expect(binding).not.toBeNull()
    expect(binding!.modelId).toBe('flux-edit')
  })

  it('falls back when the selected model is stale (catalog removed it)', () => {
    const staleSelected = row({
      operatorId: 9n,
      suffix: 'sel',
      modelId: 'flux-edit-stale',
      edit: true,
    })
    const editFallback = row({
      operatorId: 2n,
      suffix: 'live',
      modelId: 'flux-edit-live',
      edit: true,
      inputPrice: 0.01,
    })
    const binding = pickEditBinding({
      selected: selectedFromRow(staleSelected, true),
      rows: [editFallback],
    })
    expect(binding).not.toBeNull()
    expect(binding!.modelId).toBe('flux-edit-live')
    expect(binding!.operatorId).toBe(2n)
  })
})

// THE PATH WITH NO OTHER GATE. The listener dispatches whatever binding comes
// back here straight at `runImageEditTurn` — one explicit binding, no failover —
// so `resolveDispatchCandidates` and its strict `require_tee` never run. Every
// other dispatch surface gets a second chance to refuse; this one gets none, so
// the constraint has to be honoured right here or the seed image and the prompt
// leave for an unattested node with nothing in the way.
describe('pickEditBinding under an attestation constraint', () => {
  /** `rows` carries the cheap unattested winner; `attestedRows` carries only the
   *  dearer attested one. Any code path that reads the wrong list picks a
   *  different model id, so the two are never confusable in a failure. */
  const cheapUnattested = row({
    operatorId: 2n,
    suffix: 'cheap',
    modelId: 'flux-edit-cheap',
    edit: true,
    inputPrice: 0.005,
  })
  const dearAttested: UniqueModelRow = {
    ...row({
      operatorId: 7n,
      suffix: 'tee',
      modelId: 'flux-edit-attested',
      edit: true,
      inputPrice: 0.05,
    }),
    teeAttestedOnly: true,
  }
  const textOnly = row({ operatorId: 5n, suffix: 'sel', modelId: 'gpt-4o', edit: false })

  afterEach(() => {
    setRequireTee(false)
  })

  function pinned(r: UniqueModelRow): SelectedModelView {
    return { ...selectedFromRow(r), selectedRequireTee: true }
  }

  it('narrows branch 2 to the attested view rather than the cheapest in the fleet', () => {
    const binding = pickEditBinding({
      selected: pinned(textOnly),
      rows: [cheapUnattested, dearAttested],
      attestedRows: [dearAttested],
    })
    expect(binding!.modelId).toBe('flux-edit-attested')
    expect(binding!.operatorId).toBe(7n)
  })

  // The global preference and the per-selection pin are ONE effective constraint
  // here, which is the whole reason `effectiveRequireTee` exists. The preference
  // is nearly safe without this — it filters `rows` upstream — so a reader could
  // talk themselves into reading the pin alone. Then this test fails.
  it('narrows the same way for the global preference with no pin', () => {
    setRequireTee(true)
    const binding = pickEditBinding({
      selected: selectedFromRow(textOnly),
      rows: [cheapUnattested, dearAttested],
      attestedRows: [dearAttested],
    })
    expect(binding!.modelId).toBe('flux-edit-attested')
  })

  // Returning null hides the Edit affordance, which is the honest outcome: no
  // attested node can edit. Reaching for `rows` here would be the defect — a
  // button that works by silently dropping the constraint the user set.
  it('returns null when nothing attested can edit, though the fleet can', () => {
    const binding = pickEditBinding({
      selected: pinned(textOnly),
      rows: [cheapUnattested],
      attestedRows: [],
    })
    expect(binding).toBeNull()
    // Same input without the pin still works, so the null above is the constraint
    // talking and not a broken fixture.
    expect(
      pickEditBinding({ selected: selectedFromRow(textOnly), rows: [cheapUnattested] })!.modelId,
    ).toBe('flux-edit-cheap')
  })

  // `attestedRows` is optional, so this pins the DIRECTION a forgetful caller
  // fails in: nothing sent, rather than an unattested dispatch.
  it('fails closed when a caller omits attestedRows entirely', () => {
    expect(pickEditBinding({ selected: pinned(textOnly), rows: [cheapUnattested] })).toBeNull()
  })

  // Branch 1 keeps the user's own selection, and the binding it returns must
  // still CARRY the pin: the listener's fallbacks and conversation compaction
  // both read `requireTee` off whatever binding they are handed, so dropping it
  // here launders the constraint out of everything downstream of this turn.
  it('carries the constraint on the preferred-selection branch', () => {
    const attestedSelection = pinned(dearAttested)
    const binding = pickEditBinding({
      selected: attestedSelection,
      rows: [cheapUnattested, dearAttested],
      attestedRows: [dearAttested],
    })
    expect(binding!.modelId).toBe('flux-edit-attested')
    expect(binding!.requireTee).toBe(true)
  })

  it('leaves the binding unconstrained when neither the pin nor the preference is set', () => {
    const binding = pickEditBinding({
      selected: selectedFromRow(dearAttested),
      rows: [cheapUnattested, dearAttested],
      attestedRows: [dearAttested],
    })
    expect(binding!.requireTee).toBe(false)
  })

  describe('running an earlier edit again', () => {
    const rows = [cheapUnattested, dearAttested]
    const attestedRows = [dearAttested]
    const rerun = (selected: SelectedModelView, requireTee: boolean) =>
      pickRerunBinding({ selected, rows, attestedRows }, requireTee)

    // Reopening the chat selects the model that did the edit, with no pin.
    it('keeps an attested-only edit off an unpinned selection that can edit', () => {
      expect(rerun(selectedFromRow(cheapUnattested), true)).toMatchObject({
        modelId: 'flux-edit-attested',
        requireTee: true,
      })
      expect(
        pickRerunBinding(
          { selected: selectedFromRow(cheapUnattested), rows, attestedRows: [] },
          true,
        ),
      ).toBeNull()
    })

    it('keeps the selected model when an attested node serves it, cheaper ones aside', () => {
      const dearer = row({
        operatorId: 8n,
        suffix: 'dearer',
        modelId: 'flux-edit-dearer',
        edit: true,
        inputPrice: 1,
      })
      expect(
        pickRerunBinding(
          {
            // Selected on another, unattested node.
            selected: selectedFromRow({ ...dearer, defaultOperator: operator(9n, 'other') }),
            rows,
            attestedRows: [dearAttested, dearer],
          },
          true,
        ),
      ).toMatchObject({ modelId: 'flux-edit-dearer', operatorId: 8n, requireTee: true })
    })

    it('goes where a new edit would when the first wasn’t held to attested nodes', () => {
      expect(rerun(selectedFromRow(cheapUnattested), false)).toMatchObject({
        modelId: 'flux-edit-cheap',
        requireTee: false,
      })
    })

    // Still held by the selection or the setting: the selected editor stands.
    it.each(['pin', 'setting'])('keeps the selected editor under the %s', (by) => {
      const selectedEditor = row({
        operatorId: 8n,
        suffix: 'mine',
        modelId: 'flux-edit-selected',
        edit: true,
        inputPrice: 1,
      })
      if (by === 'setting') setRequireTee(true)
      const selected = by === 'pin' ? pinned(selectedEditor) : selectedFromRow(selectedEditor)
      expect(rerun(selected, true)).toMatchObject({
        modelId: 'flux-edit-selected',
        requireTee: true,
      })
    })
  })

  // The button's visibility and the submit's choice read ONE helper. Asserted
  // directly because computing them separately produces the worst pairing there
  // is: a visible Edit button whose submit returns null, so the lightbox closes
  // and nothing is sent — a no-op with no refusal to read.
  it('offers the same pool to the affordance gate that the pick uses', () => {
    const args = {
      rows: [cheapUnattested],
      attestedRows: [dearAttested],
    }
    expect(editCandidatePool({ selected: pinned(textOnly), ...args })).toEqual([dearAttested])
    expect(editCandidatePool({ selected: selectedFromRow(textOnly), ...args })).toEqual([
      cheapUnattested,
    ])
  })
})
