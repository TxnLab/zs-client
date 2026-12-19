/* @vitest-environment jsdom */
import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useModelSelection } from './use-model-selection'
import type { ModelPickerHandle } from './model-picker'
import type { CatalogRow, SelectedModelView, UniqueModelRow } from '../operators/catalog'

// The conversation-continuity effect is the only Redux reader in the hook and is
// orthogonal to stale-pair recovery; by default pin it to "this conversation has
// no prior assistant turn" so it never writes a pair of its own. The continuity
// suite below sets it.
let fakeLastAssistantModel: { operatorId: bigint; modelId: string } | null = null
vi.mock('react-redux', () => ({ useSelector: () => fakeLastAssistantModel }))

// Only the catalog *hooks* are stubbed — `rowServesWireId` and
// `pickColdStartDefault` stay real, since the recovery path's correctness is
// exactly "does the picker's own membership test agree with the stale verdict".
let fakeSel: SelectedModelView
let fakeAutoMode = false
let fakeRows: UniqueModelRow[] = []
// Module-level, not an inline `[]` in the mock below: the real `useUniqueModels`
// returns both lists out of ONE `useMemo`, so their identities are stable across a
// no-op render. A fresh array per call is not a faithful double — it makes every
// effect that deps on the list re-fire forever, which is a hang or an
// out-of-memory worker rather than a readable failure.
let fakeAttestedRows: UniqueModelRow[] = []
let fakeCatalogRows: CatalogRow[] = []
const setSel = vi.fn(
  (_args: { operatorId: bigint | null; modelId: string | null; autoMode?: boolean }) =>
    Promise.resolve(),
)

vi.mock('../operators/catalog', async () => {
  const actual =
    await vi.importActual<typeof import('../operators/catalog')>('../operators/catalog')
  return {
    ...actual,
    useSelectedModel: () => fakeSel,
    useAutoMode: () => fakeAutoMode,
    useSetSelectedModel: () => setSel,
    useUniqueModels: () => ({
      rows: fakeRows,
      attestedRows: fakeAttestedRows,
      isLoading: false,
      hasResolvedOnce: true,
      isProbingOperators: false,
      error: null,
    }),
    useOperatorCatalog: () => ({
      rows: fakeCatalogRows,
      isLoading: false,
      hasResolvedOnce: true,
      isProbingOperators: false,
      signerBalancesLive: true,
      error: null,
    }),
  }
})

// The diagnostics journal is the whole point of the recovery breadcrumb; spy on
// the emission rather than standing up the hybrid store.
const recordJournalEvent = vi.fn()
vi.mock('../diagnostics/journal', () => ({
  recordJournalEvent: (e: unknown) => recordJournalEvent(e),
}))

// Onboarding: only `expanded` matters here — whether the "Fund your account"
// modal currently owns the screen.
let fakeOnboardingExpanded = false
vi.mock('../onboarding/onboarding-context', () => ({
  useOnboarding: () => ({ expanded: fakeOnboardingExpanded }),
}))

// Affordability: default "everything affordable", so tests that aren't about the
// $0 case behave like a funded account.
let fakeAffordable = true
vi.mock('./model-affordability', () => ({
  useAffordability: () => ({
    spendableMicroUsdc: null,
    feeBps: null,
    isAffordable: () => fakeAffordable,
    freeOnly: !fakeAffordable,
  }),
}))

/** A unique-models row carrying only the fields the recovery path reads. */
function row({
  modelId,
  operatorId,
  alsoServes = [],
}: {
  modelId: string
  operatorId: bigint
  /** Extra wire ids this row's operators serve — the merged-spelling case. */
  alsoServes?: string[]
}): UniqueModelRow {
  const operator = { id: operatorId, nodeId: 0n, baseUrl: `https://op${operatorId}.example` }
  return {
    modelId,
    defaultOperator: operator,
    defaultModelInfo: null,
    servingOperators: [{ operator, modelIds: [modelId, ...alsoServes] }],
  } as unknown as UniqueModelRow
}

function selection(overrides: Partial<SelectedModelView> = {}): SelectedModelView {
  return {
    operator: null,
    modelInfo: null,
    builtinTools: [],
    selectedOperatorId: 1n,
    selectedModelId: 'gpt-oss-120b',
    isStale: false,
    hasResolvedOnce: true,
    ...overrides,
  } as SelectedModelView
}

/**
 * Mount with a healthy selection, attach a picker handle (the real one arrives
 * via `<ModelPicker ref={dropdownRef}>` after mount), then transition into the
 * state under test — the same order the app goes through.
 */
function mountThenGoStale(next: SelectedModelView) {
  const open = vi.fn()
  fakeSel = selection()
  const { result, rerender } = renderHook(() =>
    useModelSelection({ currentConversationId: 'conv-1' }),
  )
  result.current.dropdownRef.current = { open, isOpen: () => false } as ModelPickerHandle
  fakeSel = next
  rerender()
  return { open, result, rerender }
}

/** The payloads of every `selection:stale-recovery` breadcrumb emitted so far. */
function journalPayloads(): Record<string, unknown>[] {
  return recordJournalEvent.mock.calls
    .map(([e]) => e as { type: string; payload: Record<string, unknown> })
    .filter((e) => e.type === 'selection:stale-recovery')
    .map((e) => e.payload)
}

beforeEach(() => {
  recordJournalEvent.mockClear()
  setSel.mockClear()
  fakeAutoMode = false
  fakeRows = []
  fakeAttestedRows = []
  fakeCatalogRows = []
  fakeLastAssistantModel = null
  fakeOnboardingExpanded = false
  fakeAffordable = true
})

describe('useModelSelection — stale-pair recovery', () => {
  it('re-points to a surviving operator instead of clearing and nagging', () => {
    // The bound operator (1) lost the model; operator 2 still serves it. The
    // picker would list this model, so demanding a re-pick is nonsense.
    fakeRows = [row({ modelId: 'gpt-oss-120b', operatorId: 2n })]
    const { open } = mountThenGoStale(
      selection({ isStale: true, selectedOperatorId: 1n, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(setSel).toHaveBeenCalledWith({ operatorId: 2n, modelId: 'gpt-oss-120b' })
    // Crucially NOT the clear — the pair survives, and with it auto-mode's
    // manual-override fallback.
    expect(setSel).not.toHaveBeenCalledWith({ operatorId: null, modelId: null })
    expect(open).not.toHaveBeenCalled()
  })

  it('re-points across a merged row that serves the selection under another spelling', () => {
    fakeRows = [row({ modelId: 'glm-5.2', operatorId: 7n, alsoServes: ['zai-org/GLM-5.2'] })]
    const { open } = mountThenGoStale(
      selection({ isStale: true, selectedOperatorId: 1n, selectedModelId: 'zai-org/GLM-5.2' }),
    )

    // The row's own id is what the default operator reserves under.
    expect(setSel).toHaveBeenCalledWith({ operatorId: 7n, modelId: 'glm-5.2' })
    expect(open).not.toHaveBeenCalled()
  })

  it('omits autoMode on the re-point so the posture is preserved', () => {
    fakeRows = [row({ modelId: 'gpt-oss-120b', operatorId: 2n })]
    mountThenGoStale(selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }))

    expect('autoMode' in setSel.mock.calls[0][0]).toBe(false)
  })

  it('clears, banners and opens when no row serves the model any more', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, result } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(setSel).toHaveBeenCalledWith({ operatorId: null, modelId: null })
    expect(result.current.staleBanner).toContain('gpt-oss-120b')
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('falls through to the banner when a re-point does not resolve the staleness', () => {
    fakeRows = [row({ modelId: 'gpt-oss-120b', operatorId: 2n })]
    const { open, rerender, result } = mountThenGoStale(
      selection({ isStale: true, selectedOperatorId: 1n, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(open).not.toHaveBeenCalled()
    // The re-point write lands (operator 1 → 2) but the pair reads stale anyway.
    // One attempt per model id, then fall through.
    fakeSel = selection({ isStale: true, selectedOperatorId: 2n, selectedModelId: 'gpt-oss-120b' })
    rerender()

    expect(setSel).toHaveBeenCalledWith({ operatorId: null, modelId: null })
    expect(open).toHaveBeenCalledTimes(1)
    // The banner is raised and then immediately taken back down by the existing
    // "the model is in the list after all" backstop, since a survivor row does
    // exist here — so this degenerate case opens the dialog with the model
    // listed and no banner, which is the right end state to leave the user in.
    expect(result.current.staleBanner).toBeNull()
  })

  it('stays silent in Auto mode — the pinned pair is only a fallback', () => {
    fakeAutoMode = true
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, result } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    // Still cleared, so the composer pill stops naming a model that is gone.
    expect(setSel).toHaveBeenCalledWith({ operatorId: null, modelId: null })
    // But no "Pick another" nag — the user never picked it, and Auto routes per
    // prompt regardless.
    expect(result.current.staleBanner).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('still re-points in Auto mode, preserving the manual-override fallback', () => {
    fakeAutoMode = true
    fakeRows = [row({ modelId: 'gpt-oss-120b', operatorId: 2n })]
    const { open } = mountThenGoStale(
      selection({ isStale: true, selectedOperatorId: 1n, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(setSel).toHaveBeenCalledWith({ operatorId: 2n, modelId: 'gpt-oss-120b' })
    expect(setSel).not.toHaveBeenCalledWith({ operatorId: null, modelId: null })
    expect(open).not.toHaveBeenCalled()
  })

  // A drained signer is the operator's to fix and clears on a top-up, so the
  // copy must not say the model is gone.
  it('names the funding cause, not "no longer available", for a signer-underfunded verdict', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { result } = mountThenGoStale(
      selection({
        isStale: true,
        staleReason: 'signer-underfunded',
        selectedModelId: 'gpt-oss-120b',
      }),
    )

    expect(result.current.staleBanner).toContain('gpt-oss-120b')
    expect(result.current.staleBanner).toContain('network fees')
    expect(result.current.staleBanner).not.toContain('no longer available')
  })

  it('leaves an empty catalog alone — no banner, no open', () => {
    fakeRows = []
    const { open, result } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(setSel).toHaveBeenCalledWith({ operatorId: null, modelId: null })
    expect(result.current.staleBanner).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })
})

describe('useModelSelection — auto-open deferral', () => {
  it('does not stack over the onboarding modal, then opens once it collapses', () => {
    fakeOnboardingExpanded = true
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, rerender, result } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    // The banner is raised so the picker explains itself when it does appear,
    // but the dialog stays shut while "Fund your account" owns the screen.
    expect(result.current.staleBanner).toContain('gpt-oss-120b')
    expect(open).not.toHaveBeenCalled()

    fakeOnboardingExpanded = false
    rerender()

    // Deferred, not dropped.
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('does not ask for a pick when every row is locked, then opens once funded', () => {
    fakeAffordable = false
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, rerender } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(open).not.toHaveBeenCalled()

    fakeAffordable = true
    rerender()

    expect(open).toHaveBeenCalledTimes(1)
  })

  it('opens exactly once for a given model, even if the stale state recurs', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, rerender } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )
    expect(open).toHaveBeenCalledTimes(1)

    // Cold-start re-picks and the pair goes stale again — the user dismissed the
    // dialog once and must not have it reopened under them.
    fakeSel = selection({ isStale: false, selectedOperatorId: 2n, selectedModelId: null })
    rerender()
    fakeSel = selection({ isStale: true, selectedOperatorId: 3n, selectedModelId: 'gpt-oss-120b' })
    rerender()

    expect(open).toHaveBeenCalledTimes(1)
  })

  it('opens immediately when nothing is blocking and the model is genuinely gone', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, result } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(result.current.staleBanner).toContain('gpt-oss-120b')
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe('useModelSelection — recovery diagnostics', () => {
  it('records which staleness arm fired and what the recovery did', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    mountThenGoStale(
      selection({
        isStale: true,
        staleReason: 'model-missing',
        selectedOperatorId: 1n,
        selectedModelId: 'gpt-oss-120b',
      }),
    )

    // This is the fact a screenshot of a spurious auto-open can't carry.
    expect(journalPayloads()).toContainEqual(
      expect.objectContaining({
        modelId: 'gpt-oss-120b',
        operatorId: '1',
        reason: 'model-missing',
        disposition: 'opened',
      }),
    )
  })

  it('names the blocker when an auto-open is deferred, and the release', () => {
    fakeOnboardingExpanded = true
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { rerender } = mountThenGoStale(
      selection({
        isStale: true,
        staleReason: 'operator-missing',
        selectedModelId: 'gpt-oss-120b',
      }),
    )

    expect(journalPayloads()).toContainEqual(
      expect.objectContaining({
        reason: 'operator-missing',
        disposition: 'deferred',
        blockedBy: 'onboarding',
      }),
    )

    fakeOnboardingExpanded = false
    rerender()

    expect(journalPayloads()).toContainEqual(expect.objectContaining({ disposition: 'released' }))
  })

  it('records a silent re-point, which is otherwise invisible', () => {
    fakeRows = [row({ modelId: 'gpt-oss-120b', operatorId: 2n })]
    mountThenGoStale(
      selection({ isStale: true, selectedOperatorId: 1n, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(journalPayloads()).toContainEqual(
      expect.objectContaining({ disposition: 'repointed', toOperatorId: '2' }),
    )
  })

  it('records Auto-mode suppression, so a silent clear is still accountable', () => {
    fakeAutoMode = true
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    mountThenGoStale(selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }))

    expect(journalPayloads()).toContainEqual(
      expect.objectContaining({ disposition: 'suppressed-auto-mode', autoMode: true }),
    )
  })

  it('does not flood the journal when the effect re-runs on the same verdict', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { rerender } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )
    const first = journalPayloads().length
    rerender()
    rerender()

    expect(journalPayloads().length).toBe(first)
  })
})

describe('useModelSelection — conversation continuity', () => {
  /** A catalog row carrying only what the continuity check reads. */
  function catalogRow(operatorId: bigint, modelId: string, spendable?: number): CatalogRow {
    return {
      operator: { id: operatorId, nodeId: 0n },
      modelInfos: new Map([[modelId, {}]]),
      ...(spendable === undefined ? {} : { signerSpendableMicroAlgos: spendable }),
    } as unknown as CatalogRow
  }

  function openConversation(): void {
    fakeSel = selection({
      operator: {} as SelectedModelView['operator'],
      selectedOperatorId: 1n,
      selectedModelId: 'model-a',
    })
    fakeLastAssistantModel = { operatorId: 2n, modelId: 'model-b' }
    renderHook(() => useModelSelection({ currentConversationId: 'conv-old' }))
  }

  // Writing the old pair would trip the funding arm, whose recovery clears the
  // pair — taking the user's current, perfectly good selection with it.
  it('keeps the current selection when the conversation’s model is served only by a broke node', () => {
    fakeCatalogRows = [catalogRow(2n, 'model-b', 0)]
    openConversation()

    expect(setSel).not.toHaveBeenCalled()
  })

  // The control, so the case above can't pass because the sync never runs.
  it('preloads the conversation’s model when its node is funded or unread', () => {
    fakeCatalogRows = [catalogRow(2n, 'model-b')]
    openConversation()

    expect(setSel).toHaveBeenCalledWith({
      operatorId: 2n,
      modelId: 'model-b',
      requireTee: false,
    })
  })

  // THE ONLY WRITER HERE THAT CHANGES THE MODEL. `updateSelectedModel` preserves
  // the attestation pin on an omitted argument — correct for the cold-start pick
  // and the stale re-point, which keep the model — so an omission here would
  // carry a pin the user set on one model's badged row onto whatever model this
  // conversation last used. That model is usually unattested, which makes the
  // written pair stale, clears it, and raises a banner naming a model the user
  // never pinned, taking their real selection with it.
  it('clears the pin when the conversation preloads a different model', () => {
    fakeCatalogRows = [catalogRow(2n, 'model-b')]
    fakeSel = selection({
      operator: {} as SelectedModelView['operator'],
      selectedOperatorId: 1n,
      selectedModelId: 'model-a',
      selectedRequireTee: true,
    })
    fakeLastAssistantModel = { operatorId: 2n, modelId: 'model-b' }
    renderHook(() => useModelSelection({ currentConversationId: 'conv-old' }))

    expect(setSel).toHaveBeenCalledWith({
      operatorId: 2n,
      modelId: 'model-b',
      requireTee: false,
    })
  })

  // Keyed on the model, not written unconditionally: reopening a conversation
  // that used the SAME model under a different operator is an operator move, and
  // the pin is a property of the model selection. `undefined` is how
  // `updateSelectedModel` is told to preserve it.
  it('keeps the pin when only the operator changes', () => {
    fakeCatalogRows = [catalogRow(2n, 'model-a')]
    fakeSel = selection({
      operator: {} as SelectedModelView['operator'],
      selectedOperatorId: 1n,
      selectedModelId: 'model-a',
      selectedRequireTee: true,
    })
    fakeLastAssistantModel = { operatorId: 2n, modelId: 'model-a' }
    renderHook(() => useModelSelection({ currentConversationId: 'conv-old' }))

    expect(setSel).toHaveBeenCalledWith({
      operatorId: 2n,
      modelId: 'model-a',
      requireTee: undefined,
    })
  })
})

describe('useModelSelection — legitimate auto-open', () => {
  it('opens immediately when nothing is blocking and the model is genuinely gone', () => {
    fakeRows = [row({ modelId: 'some-other-model', operatorId: 2n })]
    const { open, result } = mountThenGoStale(
      selection({ isStale: true, selectedModelId: 'gpt-oss-120b' }),
    )

    expect(result.current.staleBanner).toContain('gpt-oss-120b')
    expect(open).toHaveBeenCalledTimes(1)
  })
})
