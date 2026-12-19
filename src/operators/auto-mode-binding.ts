/**
 * Module-level mirror of the user's auto-mode posture — the seam the
 * conversation-listener reads at submit time to decide whether to route
 * the prompt through `CompositeRouter` before dispatch.
 *
 * The React
 * surface (`SyncActiveOperatorBinding`) writes through both this mirror
 * and the `(operatorId, modelId)` binding from `useSelectedModel()`.
 * Non-React surfaces (the assistant-turn dispatch listener) read this
 * mirror synchronously.
 *
 * When `enabled` is true, the listener calls `resolveBinding(modelId)`
 * with the router's chosen representative model id — the mirror's
 * resolver picks an operator under the same deterministic-default rule
 * the picker uses (`UniqueModelRow.defaultOperator`). When the router's
 * picked model id has no operator serving it (catalog churn between
 * picker render and submit), the resolver returns `null`; the listener
 * then falls back to the persisted-pair binding so the turn still
 * dispatches.
 */

import type { ActiveOperatorBinding } from './active-binding.ts'
import type { UniqueModelRow } from './catalog.ts'
import type { Route } from '../router/config/routes.ts'
import type { ModelInfo } from '../stream/operator-details.ts'

export interface ResolvedRoute {
  /** The originating classifier route, threaded forward so the
   *  conversation-listener's dispatch tree can honour route intent for
   *  routes whose family resolution alone is ambiguous (e.g. an
   *  image-output binding could serve either `image-generation-new` or
   *  `image-generation-edit`; the route is the authoritative signal
   *  for which surface to dispatch). */
  route: Route
  /** The binding the listener should dispatch against. */
  binding: ActiveOperatorBinding
  /** True when the catalog had an exact match for the route's
   *  representative model id. False when the resolver fell back to a
   *  route-family match (centralized price-based comparison over the
   *  route's catalog family). Always false when the route has no
   *  representative model id configured.  Surfaces on the
   *  `router:decision` journal event so /debug can show
   *  whether the dispatch was an exact route hit or a family-match
   *  pick. */
  exactMatch: boolean
  /** The configured representative model id for the route (from the
   *  `VITE_ZS_ROUTE_<ROUTE>_MODEL` env var), or `null` when the
   *  env var is unset. Surfaced on the journal payload so the tester
   *  can see whether the dispatch matched a configured preference or
   *  fell through to family selection. */
  representativeModelId: string | null
}

export interface AutoModeMirror {
  /** Whether auto-mode is currently active for the user's conversation
   *  (mirrors `warmRecord.autoMode === true`). */
  enabled: boolean
  /** The user's spendable USDC resolved to $0 — a free-trial / unfunded
   *  account (mirrors `useAffordability().freeOnly`, i.e. spendable
   *  `!== null && <= 0n`, the resolved-0 state, NOT the still-loading
   *  `null`). The single source of truth both the dispatch cascade
   *  (`resolveDispatchCandidates`) and the auto-mode listener read to
   *  decide "free models only": at $0 the resolver/cascade drop the paid
   *  fallback, and an image route with no free model becomes an explicit
   *  add-funds block rather than a paid pick. Stays `false` while the
   *  balance is loading so a mid-load turn never blocks. Optional: a mirror
   *  set without it (older callers / tests) defaults to the safe not-free-only
   *  posture, so reads never over-block. */
  freeOnly?: boolean
  /** The user's spendable USDC resolved to a POSITIVE amount — a funded
   *  account (mirrors `useAffordability().funded`). Deliberately not the
   *  negation of `freeOnly`: while the balance loads BOTH are false, so a
   *  mid-load turn keeps the unrestricted candidate set. When true, the
   *  resolver and the dispatch cascade drop FREE models from the pool so Auto
   *  lands the cheapest PAID model — a funded account shouldn't spend its
   *  daily free-ticket allowance on a turn it didn't choose. Optional: a
   *  mirror set without it (older callers / tests) defaults to the
   *  pre-exclusion posture, so reads never over-restrict. */
  funded?: boolean
  /** Whether a model costs the user nothing to run — no token AND no
   *  per-image charge (mirrors `useAffordability().isFree`). Paired with
   *  `funded` to apply the exclusion above. Optional; absent means "exclude
   *  nothing", the safe pre-exclusion posture. */
  isFree?: (info: ModelInfo | null | undefined) => boolean
  /** Resolve a route to a concrete dispatch target using the live
   *  catalog. Resolution order per route family:
   *    1. Exact match on `ROUTE_BINDINGS[route].representativeModelId`.
   *    2. Family fallback — the `image-generation-new` route picks a row
   *       that both emits an image modality AND serves generation
   *       (`bindingProducesImageGen`); `image-generation-edit` picks one
   *       that emits an image modality AND serves edits
   *       (`bindingProducesImageEdit`); text routes pick any text-output
   *       row. The capability gate (not just the image modality) keeps an
   *       edit-only model off the new-image route and vice versa.
   *    3. Return `null` when no row in the route's family is in the
   *       catalog. The listener then falls back to the persisted-pair
   *       binding and emits a `router:catalog-miss` journal event so
   *       the gap is visible in /debug.
   *
   *  The text-route fallback prefers the persisted-pair model when it
   *  is itself a text model — keeps the per-message attribution stable
   *  for cases where every text route resolves to the same operator
   *  (today's catalog, where the route taxonomy outruns the available
   *  model variety). */
  resolveRoute(route: Route): ResolvedRoute | null
}

const DEFAULT_MIRROR: AutoModeMirror = {
  enabled: false,
  freeOnly: false,
  funded: false,
  resolveRoute: () => null,
}

let current: AutoModeMirror = DEFAULT_MIRROR

export function setAutoModeMirror(next: AutoModeMirror): void {
  current = next
}

export function getAutoModeMirror(): AutoModeMirror {
  return current
}

/** Test-only reset; production code uses `setAutoModeMirror(DEFAULT_MIRROR)`. */
export function __resetAutoModeMirrorForTests(): void {
  current = DEFAULT_MIRROR
}

/** True when the binding's probe declares an image output modality.
 *  Shared with the listener's image-vs-text dispatch branch. */
export function bindingProducesImage(
  outputModalities: readonly string[] | undefined | null,
): boolean {
  if (!outputModalities) return false
  for (const m of outputModalities) {
    if (m.toLowerCase() === 'image') return true
  }
  return false
}

/** True when the binding can serve `/v1/images/edits` for this model.
 *
 *  Two signals, both required: the model must declare an image output
 *  modality (the upstream surface accepts image outputs), AND the operator
 *  must serve the edit route — the explicit `serves_image_edit` flag
 *  (authoritative; covers a free 0-rate route) or a positive
 *  `image_edit_rate_micro_usdc`. Either signal alone is insufficient: an
 *  image-output model that doesn't serve edits can't size the reserve; a
 *  served edit route on a non-image model is ignored by the node.
 *
 *  Mirrors `bindingProducesImage`'s case-insensitive modality match. */
export function bindingProducesImageEdit(
  outputModalities: readonly string[] | undefined | null,
  imageEditRateMicroUsdc?: number | null | undefined,
  servesImageEdit?: boolean | null | undefined,
): boolean {
  if (!bindingProducesImage(outputModalities)) return false
  return (
    servesImageEdit === true ||
    (typeof imageEditRateMicroUsdc === 'number' && imageEditRateMicroUsdc > 0)
  )
}

/** True when the binding can serve `/v1/images/generations` for this model.
 *
 *  Symmetric with `bindingProducesImageEdit`: two signals, both required —
 *  the model must declare an image output modality AND the operator must
 *  serve the generation route, via the explicit `serves_image_gen` flag
 *  (authoritative; covers a free 0-rate route) or a positive
 *  `image_rate_micro_usdc`. The output modality alone is NOT sufficient: an
 *  edit-only image model (e.g. flux-edit — emits images via `/v1/images/edits`
 *  but declares `serves_image_gen: false` and no gen rate) produces image
 *  output yet cannot text-to-image generate. Gating the `image-generation-new`
 *  family on this mirrors the dispatch-time `servesImageGen` capability check
 *  (src/stream/operator-details.ts), so the resolver never commits the
 *  new-image route to a model whose dispatch would then fail closed.
 *
 *  Mirrors `bindingProducesImage`'s case-insensitive modality match. */
export function bindingProducesImageGen(
  outputModalities: readonly string[] | undefined | null,
  imageRateMicroUsdc?: number | null | undefined,
  servesImageGen?: boolean | null | undefined,
): boolean {
  if (!bindingProducesImage(outputModalities)) return false
  return (
    servesImageGen === true || (typeof imageRateMicroUsdc === 'number' && imageRateMicroUsdc > 0)
  )
}

/** True for the text routes (chat / code / reasoning) — i.e. any route that is
 *  not an image surface. Used to gate the cross-model image-tool preference,
 *  which applies only when picking among text models. */
export function isTextRoute(route: Route): boolean {
  return route !== 'image-generation-new' && route !== 'image-generation-edit'
}

/** Does this catalog row's default operator satisfy `route`'s capability
 *  family? image-edit → serves the edit route; image-new → declares an image
 *  output; text → does not declare an image output.
 *
 *  Single source of truth for both the auto-mode resolver's family fallback
 *  (`SyncActiveOperatorBinding.resolveRoute`) and the dispatch failover
 *  cascade (`resolveDispatchCandidates`), so the family predicate can't drift
 *  between the pick and the fallback. */
export function rowMatchesRouteFamily(row: UniqueModelRow, route: Route): boolean {
  const mods = row.defaultModelInfo?.outputModalities ?? []
  if (route === 'image-generation-edit') {
    const editRate = row.defaultModelInfo?.imageEditRateMicroUsdc ?? null
    return bindingProducesImageEdit(mods, editRate, row.defaultModelInfo?.servesImageEdit)
  }
  if (route === 'image-generation-new') {
    const genRate = row.defaultModelInfo?.imageRateMicroUsdc ?? null
    return bindingProducesImageGen(mods, genRate, row.defaultModelInfo?.servesImageGen)
  }
  return !bindingProducesImage(mods)
}
