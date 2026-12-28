// Caller routing preferences — the client adoption of the OpenRouter-style
// provider selection the proxy already exposes. Two concerns,
// three persisted values, all set in Settings → Model Routing:
//
//   - sort: how the picker + dispatch/failover path order the candidate
//     operators for a model. '' (Balanced) keeps today's combined first-token
//     ordering (network RTT + on-chain TTFT + a decode term); the SORT_* axes
//     bias it (price = pure price, latency = first-token only, throughput =
//     decode only). Carried APP-SIDE only — it sorts by vantage-specific
//     signals (client-observed RTT + the node's on-chain metrics) that are
//     deliberately kept out of the golden-vectored selection.Constraints, so
//     dispatch-candidates.ts honours it in orderDispatchCandidates exactly the way
//     the proxy honours prefs.Sort.
//
//   - favorites + onlyFavorites: a user-curated set of operators (owner-level)
//     and a toggle. onlyFavorites ON ⇒ the favorites become an `only` allowlist
//     (hard filter — only favorited operators serve); OFF ⇒ they become `order`
//     (a soft preference — favorites first, others still eligible). Unlike sort
//     these DO flow through the shared selectTargets via Constraints, so the
//     picker (catalog.ts) and the dispatch path (dispatch-candidates.ts) apply
//     them identically. An empty favorites set makes onlyFavorites a no-op
//     (never an empty `only`, which would block every operator).
//
// Per-profile (credentialId-keyed) like the other settings modules
// (image-tool-budget, inactivity) — registered in src/auth/settings-rekey.ts so
// account-to-account migration carries them. Each value is a string in
// localStorage; a custom event fires on `set` so the active tab re-reads
// without waiting on the cross-tab `storage` event. Garbage / out-of-range
// values fall back to the default — the same safe-default posture as the other
// settings modules.

import { useEffect, useState } from 'react'

import type { Constraints, OperatorRef } from '@txnlab/zs-proto/selection'
import { SORT_LATENCY, SORT_PRICE, SORT_THROUGHPUT } from '@txnlab/zs-proto/selection'

import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

// --- sort ------------------------------------------------------------------

/** The empty string is "Balanced" — the default combined ordering. The three
 *  named axes are the shared SORT_* constants so the value round-trips into the
 *  selection layer unchanged. */
export type RoutingSort = '' | typeof SORT_PRICE | typeof SORT_THROUGHPUT | typeof SORT_LATENCY

const SORT_STORAGE_KEY = 'hayai:routingSort'
export const ROUTING_SORT_STORAGE_KEY = SORT_STORAGE_KEY
const SORT_CHANGE_EVENT = 'zs:routing-sort-changed'

const VALID_SORTS: ReadonlySet<string> = new Set([SORT_PRICE, SORT_THROUGHPUT, SORT_LATENCY])

export function getRoutingSort(credentialId?: string): RoutingSort {
  const raw = readKeyedSetting(SORT_STORAGE_KEY, credentialId)
  return raw !== null && VALID_SORTS.has(raw) ? (raw as RoutingSort) : ''
}

export function setRoutingSort(sort: RoutingSort, credentialId?: string): void {
  writeKeyedSetting(SORT_STORAGE_KEY, sort, credentialId)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SORT_CHANGE_EVENT))
}

export function useRoutingSort(): RoutingSort {
  const [sort, setSort] = useState<RoutingSort>(() => getRoutingSort())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setSort(getRoutingSort())
    const onStorage = (e: StorageEvent) => {
      if (storageEventMatches(e, SORT_STORAGE_KEY)) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(SORT_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(SORT_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return sort
}

// --- favorite operators ----------------------------------------------------

const FAVORITES_STORAGE_KEY = 'hayai:favoriteOperators'
export const FAVORITE_OPERATORS_STORAGE_KEY = FAVORITES_STORAGE_KEY
const FAVORITES_CHANGE_EVENT = 'zs:favorite-operators-changed'

/** Stored as a JSON array of base-10 operator-id strings — JSON can't carry
 *  bigints natively (same shape rationale as pub-side-persist). Bad entries are
 *  skipped, a malformed blob falls back to an empty set. */
export function getFavoriteOperators(credentialId?: string): Set<bigint> {
  const raw = readKeyedSetting(FAVORITES_STORAGE_KEY, credentialId)
  if (raw === null) return new Set()
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return new Set()
    const out = new Set<bigint>()
    for (const v of parsed) {
      if (typeof v === 'string' && v.length > 0) {
        try {
          out.add(BigInt(v))
        } catch {
          // skip a non-numeric id rather than dropping the whole set
        }
      }
    }
    return out
  } catch {
    return new Set()
  }
}

export function setFavoriteOperators(favorites: Set<bigint>, credentialId?: string): void {
  const payload = JSON.stringify([...favorites].map((id) => id.toString()))
  writeKeyedSetting(FAVORITES_STORAGE_KEY, payload, credentialId)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(FAVORITES_CHANGE_EVENT))
}

/** Add the operator if absent, remove it if present. Reads-modifies-writes the
 *  current set so concurrent toggles in the same tab compose. */
export function toggleFavoriteOperator(operatorId: bigint, credentialId?: string): void {
  const favorites = getFavoriteOperators(credentialId)
  if (favorites.has(operatorId)) favorites.delete(operatorId)
  else favorites.add(operatorId)
  setFavoriteOperators(favorites, credentialId)
}

export function useFavoriteOperators(): Set<bigint> {
  const [favorites, setFavorites] = useState<Set<bigint>>(() => getFavoriteOperators())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setFavorites(getFavoriteOperators())
    const onStorage = (e: StorageEvent) => {
      if (storageEventMatches(e, FAVORITES_STORAGE_KEY)) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(FAVORITES_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(FAVORITES_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return favorites
}

// --- only-favorites toggle -------------------------------------------------

const ONLY_FAVORITES_KEY = 'hayai:onlyFavorites'
export const ONLY_FAVORITES_STORAGE_KEY = ONLY_FAVORITES_KEY
const ONLY_FAVORITES_CHANGE_EVENT = 'zs:only-favorites-changed'

export function getOnlyFavorites(credentialId?: string): boolean {
  return readKeyedSetting(ONLY_FAVORITES_KEY, credentialId) === '1'
}

export function setOnlyFavorites(on: boolean, credentialId?: string): void {
  writeKeyedSetting(ONLY_FAVORITES_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ONLY_FAVORITES_CHANGE_EVENT))
}

export function useOnlyFavorites(): boolean {
  const [on, setOn] = useState<boolean>(() => getOnlyFavorites())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getOnlyFavorites())
    const onStorage = (e: StorageEvent) => {
      if (storageEventMatches(e, ONLY_FAVORITES_KEY)) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(ONLY_FAVORITES_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(ONLY_FAVORITES_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return on
}

// --- allow-staging toggle --------------------------------------------------

// Default false: staging nodes (RoutableNode.staging nonzero — the on-chain
// NodeRecord.staging flag) are held out of target selection. When on, the
// picker + dispatch candidate filters keep them. Eligibility runs through the
// SHARED selection policy, identical to the proxy's `zs.allow_staging`: this
// flag is threaded into `selection.Constraints.allow_staging`, and
// `selectTargets` step 6b drops staging nodes (`op.staging`) unless it's set —
// see the call sites in dispatch-candidates.ts / catalog.ts. Discovery takes it
// as well (discovery.ts): a node held out is listed, and never probed.
//
// filterStaging (selection-adapter.ts) is not that gate. It is for what never
// reaches the policy: the picker's `servingOperators`, a list the user clicks;
// the relay pool of the bound operator (sync-active-binding.tsx); and whether
// any node is still being probed (catalog.ts), which one held out always is.
const ALLOW_STAGING_KEY = 'hayai:allowStaging'
export const ALLOW_STAGING_STORAGE_KEY = ALLOW_STAGING_KEY
export const ALLOW_STAGING_CHANGE_EVENT = 'zs:allow-staging-changed'

export function getAllowStaging(credentialId?: string): boolean {
  return readKeyedSetting(ALLOW_STAGING_KEY, credentialId) === '1'
}

export function setAllowStaging(on: boolean, credentialId?: string): void {
  writeKeyedSetting(ALLOW_STAGING_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(ALLOW_STAGING_CHANGE_EVENT))
}

export function useAllowStaging(): boolean {
  const [on, setOn] = useState<boolean>(() => getAllowStaging())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getAllowStaging())
    const onStorage = (e: StorageEvent) => {
      if (storageEventMatches(e, ALLOW_STAGING_KEY)) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(ALLOW_STAGING_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(ALLOW_STAGING_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return on
}

// --- require-TEE toggle ------------------------------------------------------

// Route only to nodes THIS BROWSER has attested — real confidential hardware,
// on a production guest image, running a `zs-node` release we published, bound
// to the ephemeral key this client would seal to. Threaded into
// `selection.Constraints.require_tee` (the shared gate, identical to the
// proxy's) at every selectTargets call site, and paired with the picker-side
// `filterAttested` row filter for the same reason allow-staging is paired with
// `filterStaging`: the picker's serving-operator summary is clickable, so an
// ineligible node must not appear in it at all.
//
// **Default OFF, and that is not timidity.** Confidential mode is rare on the
// fleet, so on for everyone would empty most users' pickers — the shared gate
// drops every non-attested node, and `Diagnostics.tee_blocked` is the only
// thing that would say why. It is an opt-in a payer takes knowing the cost, and
// the settings copy has to state that cost rather than sell the feature.
//
// **The verdict it gates on is ours, never the node's.** A node advertises
// `tee.mode` and can advertise `retention: tee_attested`; both are strings an
// operator writes. This reads `tee-attestation.ts`, which fetched the evidence
// and checked the quote to Intel's root — see selection-adapter.ts.
const REQUIRE_TEE_KEY = 'hayai:requireTee'
export const REQUIRE_TEE_STORAGE_KEY = REQUIRE_TEE_KEY
const REQUIRE_TEE_CHANGE_EVENT = 'zs:require-tee-changed'

// Refusal copy tells the user which switch to flip, so it must name the switch
// exactly as Settings renders it. A hand-copied literal drifted once already.
export const REQUIRE_TEE_SETTING_LABEL = 'Only use attested nodes'
export const ROUTING_SETTINGS_LABEL = 'Model Routing'

export function getRequireTee(credentialId?: string): boolean {
  return readKeyedSetting(REQUIRE_TEE_KEY, credentialId) === '1'
}

export function setRequireTee(on: boolean, credentialId?: string): void {
  writeKeyedSetting(REQUIRE_TEE_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(REQUIRE_TEE_CHANGE_EVENT))
}

/**
 * The attestation constraint in force for ONE selection: the global preference
 * above, OR that selection's own pin (the picker's badged row).
 *
 * THE DISPATCH GATES READ THIS, NEVER `getRequireTee` DIRECTLY. Two sources, one
 * answer: a payer can constrain every model with the preference, or one model by
 * picking its badged row, and a gate that consulted only the preference would let
 * a pinned selection fail over to an unattested node — a badge on screen that
 * routing does not keep. Anything reachable from dispatch is in scope, including
 * the paths that run with no catalog snapshot at all.
 *
 * `selection` is STRUCTURAL rather than an `ActiveOperatorBinding`, so this
 * module does not import the binding module (which imports this one). Absent or
 * pin-less — an Auto-resolved binding, a null mirror — falls back to the
 * preference, which is the right reading: there is no user-picked row to honour.
 *
 * NOT for the picker's whole-list filter (`useUniqueModels`). The pin belongs to
 * one selection; ORing it into the list filter would make pinning one model
 * restrict EVERY other model's rows to attested nodes and empty the picker.
 */
export function effectiveRequireTee(selection?: { requireTee?: boolean } | null): boolean {
  return getRequireTee() || selection?.requireTee === true
}

export function useRequireTee(): boolean {
  const [on, setOn] = useState<boolean>(() => getRequireTee())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getRequireTee())
    const onStorage = (e: StorageEvent) => {
      if (storageEventMatches(e, REQUIRE_TEE_KEY)) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(REQUIRE_TEE_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(REQUIRE_TEE_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return on
}

// --- unify-equivalent-models toggle -----------------------------------------

// Treat the same model served under different wire ids / providers as ONE
// model. Two operators can spell the same model differently — a hosted API's
// short alias ("glm-5.2") vs the HuggingFace repo id ("zai-org/GLM-5.2") — so
// this governs the whole unification:
//
//   - the picker collapses them into one row (uniqueModelsFromCatalog), and
//   - dispatch pools every operator of that identity into the one
//     responsiveness-banded candidate set (resolveDispatchCandidates), each
//     bound to ITS OWN wire id, so the Optimize-for preference applies across
//     providers rather than stopping at the spelling the user happened to pick.
//
// Identity is layered (see modelIdentityKey in stream/operator-details.ts):
// `weights_digest` when present (cryptographic proof), else the declared HF
// `source` repo (operator-attested, compared case-insensitively), else the node's
// curated frontier `canonicalId`, else the raw wire id. The canonical tier is a
// whitelist lookup supplied by the node, never a client-side name-parser guess.
//
// Default ON: an absent setting reads as on, so the duplicate rows collapse out
// of the box. An existing explicit '0' still reads off, so a user who opted out
// stays opted out. The storage key keeps its original name for back-compat (it
// is already registered for per-profile rekeying in auth/settings-rekey.ts);
// only the concept it names has widened beyond weights digests.
const UNIFY_EQUIVALENT_MODELS_KEY = 'hayai:crossSpellingFailover'
export const UNIFY_EQUIVALENT_MODELS_STORAGE_KEY = UNIFY_EQUIVALENT_MODELS_KEY
const UNIFY_EQUIVALENT_MODELS_CHANGE_EVENT = 'zs:unify-equivalent-models-changed'

export function getUnifyEquivalentModels(credentialId?: string): boolean {
  return readKeyedSetting(UNIFY_EQUIVALENT_MODELS_KEY, credentialId) !== '0'
}

export function setUnifyEquivalentModels(on: boolean, credentialId?: string): void {
  writeKeyedSetting(UNIFY_EQUIVALENT_MODELS_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined')
    window.dispatchEvent(new Event(UNIFY_EQUIVALENT_MODELS_CHANGE_EVENT))
}

export function useUnifyEquivalentModels(): boolean {
  const [on, setOn] = useState<boolean>(() => getUnifyEquivalentModels())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getUnifyEquivalentModels())
    const onStorage = (e: StorageEvent) => {
      if (storageEventMatches(e, UNIFY_EQUIVALENT_MODELS_KEY)) apply()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(UNIFY_EQUIVALENT_MODELS_CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(UNIFY_EQUIVALENT_MODELS_CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return on
}

// --- selection-layer bridge ------------------------------------------------

/** Favorites are operator-level (the user favourites a provider, not one of its
 *  nodes) so each ref matches every node of the operator (`match_all_nodes`).
 *  Operator ids are the contract's small monotonic counter, well within a JS
 *  safe integer, so the bigint→number narrowing is lossless. */
export function favoriteOperatorRefs(favorites: Iterable<bigint>): OperatorRef[] {
  return [...favorites].map((id) => ({
    operator_id: Number(id),
    node_id: 0,
    match_all_nodes: true,
  }))
}

/**
 * Translate favorites + onlyFavorites into the shared Constraints fragment the
 * picker and the dispatch path both merge into their `selectTargets` call:
 *   - onlyFavorites ON  → `only` allowlist (hard filter).
 *   - onlyFavorites OFF → `order` preference (favorites first, others eligible).
 *
 * Empty when there are no favorites — "only favorites" with an empty set must
 * stay a no-op (an empty `only` would exclude every operator). `allow_fallbacks`
 * is set explicitly: the TS selection reader treats an absent `allow_fallbacks`
 * as strict, which would turn `order` into a hard pin (the golden-vector gotcha
 * documented in proto extract.ts).
 */
export function favoriteSelectionConstraints(
  refs: OperatorRef[],
  onlyFavorites: boolean,
): Partial<Pick<Constraints, 'only' | 'order' | 'allow_fallbacks'>> {
  if (refs.length === 0) return {}
  return onlyFavorites
    ? { only: refs, allow_fallbacks: true }
    : { order: refs, allow_fallbacks: true }
}
