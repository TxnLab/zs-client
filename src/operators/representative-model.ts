/**
 * The affordability-aware "representative model" picker shared by two seams:
 *
 *   1. Auto-mode dispatch — `resolveRoute` in `sync-active-binding.tsx` turns the
 *      chosen row into an `ActiveOperatorBinding` and dispatches against it.
 *   2. The composer's low-balance tier — in Auto the tier is measured against the
 *      `text-general` route representative, NOT the manual-override selection, so a
 *      $0 trial user (whose persisted default is a paid general model) isn't
 *      falsely gated.
 *
 * Both callers MUST resolve the same row for the same inputs, or the composer
 * would measure a different model than Auto dispatches. Factoring the pick here
 * (rather than hand-rolling a second comparator in the composer) is what keeps the
 * two from drifting. The affordability rules, including the free trial's
 * free-only restriction, are the SDK's
 * `rankFamilyCandidates`.
 */

import type { Affordability } from '../chat/model-affordability.ts'
import { ROUTE_BINDINGS, type Route } from '../router/config/routes.ts'
import { getMaxImagesPerRequest } from '../stream/image-tool-budget.ts'
import {
  type FamilyAffordability,
  type FamilyBalance,
  rankFamilyCandidates,
} from '@txnlab/zerosignal/catalog'
import { isTextRoute, rowMatchesRouteFamily } from './auto-mode-binding.ts'
import type { UniqueModelRow } from './catalog.ts'

export interface RepresentativeRowPick {
  /** The winning unique-model row; its `defaultModelInfo` carries rates/context. */
  row: UniqueModelRow
  /** True when the row came from the env-var exact-match override (step 1). */
  exactMatch: boolean
}

/**
 * Pick the representative `UniqueModelRow` for a route, or `null` when the family
 * has no usable row (an empty family, or a $0 user with no affordable free model
 * in it). Steps mirror the auto-mode resolver exactly:
 *
 *   1. Env exact-match on `ROUTE_BINDINGS[route].representativeModelId` — an
 *      operator-asserted override, trusted without re-validating capability.
 *   2. Family fallback: restrict to the route family and take the head of the
 *      SDK's `rankFamilyCandidates` — affordable rows if any, with FREE rows
 *      dropped for a funded account; else nothing at $0 (`freeOnly`), never a
 *      paid model and never a text model for an image request; else (funded but
 *      can't afford this family) the eligible PAID set; else (balance still
 *      loading) the full eligible set. Ranked by `compareUniqueModelRows`.
 *
 * The free-model exclusion for funded accounts lives HERE rather than at either
 * call site, so the composer's low-balance tier measures the same free-excluded
 * row Auto dispatches and the two seams cannot drift.
 */
export function resolveRepresentativeRow(
  route: Route,
  rows: readonly UniqueModelRow[],
  afford: Pick<Affordability, 'isAffordable' | 'freeOnly' | 'funded' | 'isFree'>,
): RepresentativeRowPick | null {
  const representativeModelId = ROUTE_BINDINGS[route].representativeModelId

  // Step 1: exact match on the route's configured representative model id
  // (env-var-driven, null by default). Skipped entirely when no override is
  // configured. Env-var pinning is an operator-asserted override — we trust it
  // even for the edit route without re-validating that it serves edits, because
  // the operator explicitly named this model for this surface.
  if (representativeModelId !== null) {
    const exact = rows.find((r) => r.modelId === representativeModelId)
    if (exact) {
      return { row: exact, exactMatch: true }
    }
  }

  // Step 2: family fallback — restrict the catalog to rows whose capabilities
  // match the route family, then rank them with the same `compareUniqueModelRows`
  // cold-start auto-pick uses, so a change to the formula reaches both. The edit
  // route applies a tighter filter than new-image: only rows whose probe serves
  // the edit route (rate or serves flag) qualify.
  const eligible = rows.filter((r) => rowMatchesRouteFamily(r, route))
  // The SDK's rankFamilyCandidates holds the affordability rules (free models
  // dropped for a funded account, a $0 trial kept to free ones), and the Auto
  // cascade in dispatch-candidates.ts ranks its fallbacks by the same rules. A
  // $0 trial with no affordable free model in the family gets null here, which
  // the listener turns into an add-funds block on an image route.
  //
  // Cross-model image-tool preference applies only to the text route — there a
  // chat model that also offers the in-loop image tools is worth preferring when
  // the user has them on. The image-generation routes pick among dedicated
  // /v1/images/* models (a different capability axis, like the lightbox), so they
  // stay price-ranked.
  const preferImageTools = isTextRoute(route) && getMaxImagesPerRequest() > 0
  const [row] = rankFamilyCandidates(eligible, familyAffordability(afford), preferImageTools)
  return row ? { row, exactMatch: false } : null
}

function familyAffordability(
  afford: Pick<Affordability, 'isAffordable' | 'freeOnly' | 'funded' | 'isFree'>,
): FamilyAffordability<UniqueModelRow> {
  return {
    isAffordable: (r) => afford.isAffordable(r.defaultModelInfo, r.defaultBuiltinTools),
    isFree: (r) => afford.isFree(r.defaultModelInfo),
    balance: familyBalance(afford),
  }
}

/**
 * The SDK's balance state from Affordability's two flags, which are never both
 * true (a balance is either $0 or positive); neither is a balance still loading.
 */
export function familyBalance(afford: { funded?: boolean; freeOnly?: boolean }): FamilyBalance {
  if (afford.freeOnly) return 'free-only'
  return afford.funded ? 'funded' : 'loading'
}
