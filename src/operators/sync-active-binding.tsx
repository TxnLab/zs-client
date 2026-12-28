import { useEffect } from 'react'

import {
  setActiveOperatorBinding,
  setEditRerunResolver,
  setRelayOperators,
  type ActiveOperatorBinding,
} from './active-binding.ts'
import { setAutoModeMirror, type ResolvedRoute } from './auto-mode-binding.ts'
import {
  rowServesWireId,
  useAutoMode,
  useOperatorCatalog,
  useSelectedModel,
  useUniqueModels,
} from './catalog.ts'
import { setAffordabilitySnapshot, setCatalogSnapshot } from './dispatch-candidates.ts'
import { usePrivacyEnabled } from './privacy-config.ts'
import { resolveRepresentativeRow } from './representative-model.ts'
import { useAllowStaging, useOnlyFavorites } from './routing-prefs.ts'
import { pickRerunBinding } from '../chat/lightbox-edit-binding.ts'
import { useAffordability } from '../chat/model-affordability.ts'
import { catalogToRelayPool, filterStaging } from './selection-adapter.ts'
import { ROUTE_BINDINGS, type Route } from '../router/config/routes.ts'
import type { UniqueModelRow } from './catalog.ts'

/**
 * Mirrors the React-side `useSelectedModel()` resolution into the
 * module-level binding the pipeline and listeners read at request-compose
 * time. Mounted once inside `ChatView` (the picker-bearing
 * surface). On unmount, clears the binding so a tab that switches to a
 * non-picker route doesn't leak a stale destination into a future
 * request.
 *
 * Also threads the auto-mode posture + a catalog-aware binding resolver
 * into the auto-mode mirror so the submit-time listener can map the
 * router's route → representative model id → a concrete dispatch target
 * without crossing the React/non-React boundary at request time.
 */
export function SyncActiveOperatorBinding() {
  const sel = useSelectedModel()
  const autoMode = useAutoMode()
  const { rows, attestedRows } = useUniqueModels()
  const catalog = useOperatorCatalog()
  const onlyFavorites = useOnlyFavorites()
  // Runtime privacy toggle (Settings → IP Privacy). Drives whether the relay
  // pool is populated; a runtime flip re-runs the pool sync below.
  const privacyEnabled = usePrivacyEnabled()
  const allowStaging = useAllowStaging()
  // Restrict Auto's picks to models the user can afford (free-only at $0).
  const afford = useAffordability()

  // Mirror the catalog to the module-level seams the non-React dispatch path
  // reads:
  //   - the catalog snapshot, for the text failover loop's candidate list
  //     (always — failover is independent of privacy mode); and
  //   - the relay operator pool, for the relay sites (privacy-gated; off ⇒
  //     cleared so no hop is ever computed, fully dormant).
  // Both MUST be the full set (catalog.rows is one row per node,
  // including not-yet-probed / incompatible ones) so failover can reach any
  // peer and selectRelay's cold-start fallback can pick a relay before any
  // probe lands. The one exception is the relay pool's staging nodes, left out
  // unless the user allows them, as the SDK leaves them out of its own pool.
  // Both toggles are in the deps so a flip re-fills or clears the pool
  // immediately, rather than waiting on the next catalog tick.
  useEffect(() => {
    setCatalogSnapshot(catalog.rows)
    setRelayOperators(
      privacyEnabled ? catalogToRelayPool(filterStaging(catalog.rows, allowStaging)) : [],
    )
  }, [catalog.rows, privacyEnabled, allowStaging])

  // Keep the non-React Auto failover cascade's affordability filter in sync with
  // the resolver's (both restrict Auto to free models at $0).
  useEffect(() => {
    setAffordabilitySnapshot(afford.isAffordable)
  }, [afford])

  useEffect(() => {
    if (sel.operator === null || sel.selectedModelId === null || sel.isStale) {
      setActiveOperatorBinding(null)
      return
    }
    // Under "only favorites" the active binding MUST target a favorited operator.
    // The persisted selection's operator can predate the favorites filter (a
    // non-favorite that still serves the model) — but the favorites-aware picker
    // row (`useUniqueModels` applies the same only/order Constraints as dispatch)
    // already resolves a favorited default operator for this model, so source the
    // binding from it. This preserves the selected MODEL while re-pointing only
    // the operator. A model no favorite serves is `sel.isStale` (handled above),
    // so a row is normally guaranteed here — but NOT under a pin, where the pool
    // below is the attested view and the staleness arm asked the question of the
    // unrestricted list. Hence the `if (favRow)` rather than a non-null assertion:
    // no attested favorite serves this model, and falling through to the
    // selection's own operator is right, because `useSelectedModel` has already
    // refused to resolve one that is unattested. This keeps EVERY binding source the dispatch
    // fallback reads favorites-correct — this mirror AND the auto-mode override,
    // which `resolveRoute` derives from the same favorites-filtered rows — so the
    // length<=1 single-attempt fallback in listeners.ts can't route around the
    // restriction (selectTargets' `only` filter in resolveDispatchCandidates is
    // not consulted on that legacy path).
    if (onlyFavorites) {
      // rowServesWireId, not `r.modelId === …`: a merged row spans several
      // spellings, and the persisted selection may name any of them. Its
      // favorited default operator then binds under ITS own wire id
      // (bindingFromRow uses row.modelId), which is the id that operator
      // reserves under.
      //
      // Sourced from `attestedRows` when the selection is PINNED: the re-point
      // rewrites the operator, and picking it out of the unrestricted list binds
      // an unattested favorite that conversation compaction and the
      // single-attempt fallback read directly — neither goes through
      // `resolveDispatchCandidates`, so the pin's strict gates never see it.
      // `sel.selectedRequireTee` alone is the right test even though the global
      // preference is the other source: with the preference on, `rows` IS the
      // attested list.
      const wanted = sel.selectedModelId
      const pool = sel.selectedRequireTee ? attestedRows : rows
      const favRow = wanted === null ? undefined : pool.find((r) => rowServesWireId(r, wanted))
      if (favRow) {
        setActiveOperatorBinding(bindingFromRow(favRow, sel.selectedRequireTee))
        return
      }
    }
    const binding: ActiveOperatorBinding = {
      operatorId: sel.operator.id,
      nodeId: sel.operator.nodeId,
      modelId: sel.selectedModelId,
      baseUrl: sel.operator.baseUrl,
      contextWindow: sel.modelInfo?.contextWindow ?? null,
      maxOutputTokens: sel.modelInfo?.maxOutputTokens ?? null,
      outputModalities: sel.modelInfo?.outputModalities ?? [],
      inputModalities: sel.modelInfo?.inputModalities ?? [],
      imageRateMicroUsdc: sel.modelInfo?.imageRateMicroUsdc ?? null,
      imageEditRateMicroUsdc: sel.modelInfo?.imageEditRateMicroUsdc ?? null,
      servesImageGen: sel.modelInfo?.servesImageGen ?? false,
      servesImageEdit: sel.modelInfo?.servesImageEdit ?? false,
      modelInfo: sel.modelInfo ?? null,
      // The pin travels with the mirror because the mirror is what the paths
      // that never build a candidate list read — the single-attempt fallbacks
      // and conversation compaction. Left off here, a pinned selection would be
      // honoured by `resolveDispatchCandidates` and ignored by exactly the paths
      // that reach a node without it.
      requireTee: sel.selectedRequireTee,
    }
    setActiveOperatorBinding(binding)
  }, [
    sel.operator,
    sel.selectedModelId,
    sel.selectedRequireTee,
    sel.isStale,
    sel.modelInfo,
    onlyFavorites,
    // Stands for both lists — they come from one memo in `useUniqueModels`, so
    // neither moves without the other. See the matching note in
    // use-model-selection.ts for why a second array dep is a hazard here.
    rows,
  ])

  useEffect(() => {
    setEditRerunResolver((requireTee) =>
      pickRerunBinding({ selected: sel, rows, attestedRows }, requireTee),
    )
    // `rows` stands for both lists, as above.
  }, [sel.operator, sel.selectedModelId, sel.selectedRequireTee, sel.isStale, sel.modelInfo, rows])

  useEffect(() => {
    // Favorites-aware by construction: every candidate below is drawn from
    // `rows` (`useUniqueModels`), which applies the same favorites only/order
    // Constraints as the dispatch path. So under "only favorites" both the exact
    // match and the family fallback can only resolve to a favorited operator's
    // default (a model no favorite serves isn't in `rows` at all → returns null,
    // and the listener falls back to the also-favorites-correct active binding).
    // No separate favorites filter is needed here.
    const resolveRoute = (route: Route): ResolvedRoute | null => {
      // The affordability-aware representative pick (env exact-match → family
      // fallback ranked by the SDK's rankFamilyCandidates)
      // lives in the shared `resolveRepresentativeRow` helper so the composer's
      // low-balance tier measures the exact same row Auto dispatches — the two
      // seams can't drift. `bindingFromRow` then hydrates the full binding.
      const pick = resolveRepresentativeRow(route, rows, afford)
      if (!pick) {
        return null
      }
      return {
        route,
        binding: bindingFromRow(pick.row),
        exactMatch: pick.exactMatch,
        representativeModelId: ROUTE_BINDINGS[route].representativeModelId,
      }
    }

    setAutoModeMirror({
      enabled: autoMode,
      freeOnly: afford.freeOnly,
      funded: afford.funded,
      isFree: afford.isFree,
      resolveRoute,
    })
  }, [autoMode, rows, afford])

  // Preload was previously fired here on autoMode false→true so the
  // cold load happened during the picker-close + typing window. That
  // effect also fired on warm-record hydration when autoMode was
  // persisted true from a prior session, which saturated the main
  // thread (WASM init + ~165-exemplar embedding pass on the main
  // thread, ~3 s total) during PRF unlock and blocked the chat
  // sidebar's hydration. Trade-off: the first auto-mode submit per
  // session now pays the cold load instead of hiding it behind the
  // picker gesture. Combined with the pre-dispatch shim in
  // listeners.ts (assistantMessageStarted({model: null}) fires before
  // the router call), the user sees the pending indicator
  // immediately — the gap reads as "the assistant is taking a
  // moment" rather than "the app is broken." Two named follow-ups
  // would shave or hide that cold load further: (a) move the router
  // to a Web Worker so the main thread never feels the WASM init,
  // (b) pre-compute exemplar embeddings at build time so the runtime
  // skips the 165-exemplar pass.

  useEffect(() => {
    return () => {
      setActiveOperatorBinding(null)
      setEditRerunResolver(null)
      setRelayOperators([])
      setCatalogSnapshot([])
      setAutoModeMirror({
        enabled: false,
        freeOnly: false,
        funded: false,
        resolveRoute: () => null,
      })
    }
  }, [])

  return null
}

/**
 * `requireTee` defaults OFF and the Auto path deliberately leaves it there: Auto
 * picks its target per prompt from the router, so there is no badged row the user
 * chose and the global preference is the whole constraint. Only a binding derived
 * from the user's own model selection carries the pin.
 */
function bindingFromRow(row: UniqueModelRow, requireTee = false): ActiveOperatorBinding {
  const info = row.defaultModelInfo
  return {
    requireTee,
    operatorId: row.defaultOperator.id,
    nodeId: row.defaultOperator.nodeId,
    modelId: row.modelId,
    baseUrl: row.defaultOperator.baseUrl,
    contextWindow: info?.contextWindow ?? null,
    maxOutputTokens: info?.maxOutputTokens ?? null,
    outputModalities: info?.outputModalities ?? [],
    inputModalities: info?.inputModalities ?? [],
    imageRateMicroUsdc: info?.imageRateMicroUsdc ?? null,
    imageEditRateMicroUsdc: info?.imageEditRateMicroUsdc ?? null,
    servesImageGen: info?.servesImageGen ?? false,
    servesImageEdit: info?.servesImageEdit ?? false,
    modelInfo: info ?? null,
  }
}
