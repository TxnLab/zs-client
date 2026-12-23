// Resolves the (operator, model) binding to use for a lightbox image-edit
// turn. The lightbox composer is locked to image-edit modality regardless
// of the user's currently selected model or auto-mode posture. When
// the user submits a prompt from the lightbox we pick an edit-capable
// binding deterministically: prefer their current selection if it can
// edit, otherwise fall back to the cheapest edit-capable model in the
// catalog using the same comparator as `pickColdStartDefault`.

import type { ActiveOperatorBinding } from '../operators/active-binding'
import { bindingProducesImageEdit } from '../operators/auto-mode-binding'
import {
  compareUniqueModelRows,
  rowServesWireId,
  type SelectedModelView,
  type UniqueModelRow,
} from '../operators/catalog'
import { effectiveRequireTee } from '../operators/routing-prefs'

/**
 * Which catalog view the lightbox may choose an edit target from.
 *
 * ONE HELPER FOR TWO CALLERS ON PURPOSE. `pickEditBinding` uses it to choose,
 * and the thumbnail uses it to decide whether the Edit affordance appears at all.
 * Computed separately they drift into the worst pairing: a visible Edit button
 * whose submit finds no candidate and returns null, so the lightbox closes and
 * nothing is sent — a silent no-op with no refusal to read.
 *
 * Under an attestation constraint this is the attested view, because this whole
 * path dispatches its binding with no failover and therefore passes no strict
 * gate of its own.
 */
export function editCandidatePool(args: {
  selected: Pick<SelectedModelView, 'selectedRequireTee'>
  rows: readonly UniqueModelRow[]
  attestedRows: readonly UniqueModelRow[]
}): readonly UniqueModelRow[] {
  return effectiveRequireTee({ requireTee: args.selected.selectedRequireTee })
    ? args.attestedRows
    : args.rows
}

/** True when at least one row in the unique-models list publishes an
 *  image-output modality plus a served edit route (rate or serves flag). Drives
 *  the lightbox Edit button's visibility — when this returns false, the
 *  button hides itself rather than offering a dispatch path the catalog
 *  can't satisfy. */
export function hasAnyEditCapableModel(rows: readonly UniqueModelRow[]): boolean {
  for (const r of rows) {
    if (
      bindingProducesImageEdit(
        r.defaultModelInfo?.outputModalities,
        r.defaultModelInfo?.imageEditRateMicroUsdc ?? null,
        r.defaultModelInfo?.servesImageEdit,
      )
    ) {
      return true
    }
  }
  return false
}

/** Pick the binding to dispatch the lightbox edit against.
 *  1. If the user's current selection is edit-capable, prefer it — the
 *     warm-session pair already reflects their intent.
 *  2. Otherwise filter the unique-models catalog for edit-capable rows
 *     and pick the winner via `compareUniqueModelRows` (the same cost
 *     comparator that cold-start auto-pick uses).
 *  3. Return null when the catalog has no edit-capable row at all. The
 *     caller hides the Edit button in that case, so this branch should
 *     not be reachable in production; the null return is defense in
 *     depth against races between catalog refresh and submit. */
export function pickEditBinding(args: {
  selected: SelectedModelView
  rows: readonly UniqueModelRow[]
  /**
   * The attested view of the catalog (`useUniqueModels().attestedRows`), used in
   * place of `rows` whenever an attestation constraint is in force.
   *
   * THIS PATH HAS NO OTHER GATE. The listener sends the edit with the binding
   * returned here — "single explicit binding, no failover" — so
   * `resolveDispatchCandidates` and its strict `require_tee` never run, and the
   * SDK, which picks an edit's node itself, is held to attested nodes only by
   * the `requireTee` this binding carries. The
   * global preference happens to be safe without this, because it filters
   * `rows` upstream; the per-selection pin deliberately does NOT filter that
   * list, so under a pin branch 2 would pick the cheapest edit-capable node in
   * the whole fleet and send the seed image and prompt to it with nothing
   * refusing.
   *
   * Optional, and an omitted value FAILS CLOSED: a caller that forgets it makes
   * branch 2 find no candidate under a pin and return null, which hides the Edit
   * affordance. Wrong, but wrong in the direction that sends nothing.
   */
  attestedRows?: readonly UniqueModelRow[]
}): ActiveOperatorBinding | null {
  const { selected, rows, attestedRows = [] } = args
  // The same OR every dispatch gate applies. Read here rather than passed so the
  // two callers cannot disagree about it.
  const requireTee = effectiveRequireTee({ requireTee: selected.selectedRequireTee })
  const pool = editCandidatePool({ selected, rows, attestedRows })
  if (
    selected.operator &&
    selected.selectedModelId !== null &&
    !selected.isStale &&
    selected.modelInfo &&
    bindingProducesImageEdit(
      selected.modelInfo.outputModalities,
      selected.modelInfo.imageEditRateMicroUsdc ?? null,
      selected.modelInfo.servesImageEdit,
    )
  ) {
    return {
      operatorId: selected.operator.id,
      nodeId: selected.operator.nodeId,
      modelId: selected.selectedModelId,
      baseUrl: selected.operator.baseUrl,
      contextWindow: selected.modelInfo.contextWindow ?? null,
      maxOutputTokens: selected.modelInfo.maxOutputTokens ?? null,
      outputModalities: selected.modelInfo.outputModalities ?? [],
      inputModalities: selected.modelInfo.inputModalities ?? [],
      imageRateMicroUsdc: selected.modelInfo.imageRateMicroUsdc ?? null,
      imageEditRateMicroUsdc: selected.modelInfo.imageEditRateMicroUsdc ?? null,
      servesImageGen: selected.modelInfo.servesImageGen ?? false,
      servesImageEdit: selected.modelInfo.servesImageEdit ?? false,
      // Carried so this binding is indistinguishable from the mirror everywhere
      // downstream — the fallbacks and compaction both read `requireTee` off
      // whatever binding they are handed. The branch guard above already refuses
      // a stale selection, and a pinned selection whose operator is not attested
      // IS stale, so this cannot smuggle an unattested node through; it is what
      // keeps the constraint attached to the request the user is about to send.
      requireTee,
    }
  }
  // A DIFFERENT MODEL than the pinned one, so the pool is narrowed rather than
  // the posture merely copied: the user pinned attestation as a property of their
  // prompts, and this branch is choosing where an image and a prompt go. Empty
  // under a pin means no attested node can edit — return null, which hides the
  // affordance, rather than reaching for an unattested one.
  const eligible = pool.filter((r) =>
    bindingProducesImageEdit(
      r.defaultModelInfo?.outputModalities,
      r.defaultModelInfo?.imageEditRateMicroUsdc ?? null,
      r.defaultModelInfo?.servesImageEdit,
    ),
  )
  if (eligible.length === 0) return null
  const sorted = [...eligible].sort(compareUniqueModelRows)
  const winner = sorted[0]
  const info = winner.defaultModelInfo
  return {
    operatorId: winner.defaultOperator.id,
    nodeId: winner.defaultOperator.nodeId,
    modelId: winner.modelId,
    baseUrl: winner.defaultOperator.baseUrl,
    contextWindow: info?.contextWindow ?? null,
    maxOutputTokens: info?.maxOutputTokens ?? null,
    outputModalities: info?.outputModalities ?? [],
    inputModalities: info?.inputModalities ?? [],
    imageRateMicroUsdc: info?.imageRateMicroUsdc ?? null,
    imageEditRateMicroUsdc: info?.imageEditRateMicroUsdc ?? null,
    servesImageGen: info?.servesImageGen ?? false,
    servesImageEdit: info?.servesImageEdit ?? false,
    requireTee,
  }
}

/** The binding an edit made earlier runs again on: where a new one would go,
 *  still held to attested nodes if the first was (`requireTee`). */
export function pickRerunBinding(
  args: Parameters<typeof pickEditBinding>[0],
  requireTee: boolean,
): ActiveOperatorBinding | null {
  const { selected, attestedRows = [] } = args
  if (!requireTee || effectiveRequireTee({ requireTee: selected.selectedRequireTee })) {
    return pickEditBinding(args)
  }
  // Nothing has held the selected node to being attested, so it can't be the
  // pick: without an operator, only the attested pool is considered. The
  // selected model still comes first when an attested node serves it.
  const pick = (pool: readonly UniqueModelRow[]) =>
    pickEditBinding({
      ...args,
      selected: { ...selected, operator: null, selectedRequireTee: true },
      attestedRows: pool,
    })
  const wanted = selected.selectedModelId
  return (
    pick(attestedRows.filter((r) => wanted !== null && rowServesWireId(r, wanted))) ??
    pick(attestedRows)
  )
}
