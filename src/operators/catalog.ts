/**
 * Operator catalog: the tab's discovery (discovery.ts, the SDK's registry) as
 * rows the picker renders, one per node, rebuilt per published cycle.
 *
 * Selection state lives on the warm-session record's pub side
 * (`selectedOperatorId: bigint | null`). The setter goes through
 * SessionProvider so the React-side warmRecord state stays in sync with IDB.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import type { RegistrySnapshot, TEEStatus } from '@txnlab/zerosignal'

import { verboseLogsEnabled } from '../lib/verbose-logs.ts'
import type { RoutableNode } from '../algorand/operators.ts'
export type { RoutableNode } from '../algorand/operators.ts'
import {
  effectiveCoordinates,
  familyKey,
  modelInfoOffersImageTools,
  servesImageEdit,
  servesImageGen,
  type ModelInfo,
  type ZsBuiltinToolEntry,
} from '../stream/operator-details.ts'
import { useMaxImagesPerRequest } from '../stream/image-tool-budget.ts'
import {
  REACHABILITY_RANK,
  buildUniqueModelRows,
  uniqueModelRowVariants as sdkUniqueModelRowVariants,
  type Reachability,
  type UniqueModelDeps,
  type UniqueModelOptions,
  type UniqueModelRowOf,
} from '@txnlab/zerosignal/catalog'
import { MIN_SIGNER_SPENDABLE_MICROALGOS, type OperatorRef } from '@txnlab/zs-proto/selection'
import {
  favoriteOperatorRefs,
  favoriteSelectionConstraints,
  useAllowStaging,
  useFavoriteOperators,
  useOnlyFavorites,
  useRequireTee,
  useUnifyEquivalentModels,
} from './routing-prefs.ts'
import {
  catalogRowToSelectionOperator,
  filterAttested,
  filterSignerFunded,
  filterStaging,
  idToNumber,
  isRowSignerUnderfunded,
} from './selection-adapter.ts'
import {
  isTeeAttestedOrRechecking,
  recordTeeVerdicts,
  teeBindingFor,
  teeNodeRefFor,
  useTeeAttestationVersion,
  type TeeBinding,
  type TeeNodeRef,
} from './tee-attestation.ts'
import { useSession } from '../auth/session-provider.tsx'
import { isNodeExcluded } from './excluded-nodes.ts'
import { carryLapsesAt, catalogRowsOf } from './catalog-rows.ts'
import { discoveryState, discoveryTriedAt, subscribeDiscovery } from './discovery.ts'

/**
 * A row's verdict (catalog-rows.ts `reachabilityOf`). The distinction a caller
 * must keep: `incompatible` is a real answer carrying a wire-version major we
 * cannot speak, reachable but unspeakable, so it is filtered out of the picker
 * but still surfaced in the hover-card so the user sees WHY an expected peer is
 * missing; `failing` is a node we could not reach, which may be perfectly fine.
 *
 * The type and the pure row rules over it live in the SDK's catalog; this
 * module re-exports them so its importers don't change.
 */
export {
  compareUniqueModelRows,
  deriveWeightsConsensus,
  pickColdStartDefault,
  rowServesWireId,
  type Reachability,
} from '@txnlab/zerosignal/catalog'

/** Shared frozen empty builtin-tools list — a stable reference for "operator
 *  advertises none", so `SelectedModelView.builtinTools` doesn't hand a fresh
 *  `[]` to `useMemo` deps every render. Typed mutable so it satisfies
 *  `CatalogRow.builtinTools`. */
export const EMPTY_BUILTIN_TOOLS: ZsBuiltinToolEntry[] = []
Object.freeze(EMPTY_BUILTIN_TOOLS)

export interface CatalogRow {
  /** The routable node this row is for (operatorId + nodeId + the node's
   *  addresses, baseUrl, …). One CatalogRow per node. */
  operator: RoutableNode
  /** Model ids the operator advertises in /v1/zs/details (empty until probed). */
  models: string[]
  /** Full per-model capability envelope (modalities, context window, max output). */
  modelInfos: Map<string, ModelInfo>
  /** Built-in (`zs_*`) tools the operator advertises. */
  builtinTools: ZsBuiltinToolEntry[]
  reachability: Reachability
  /** Wire-protocol version the node last advertised (e.g. "1.0"), so the
   *  picker can label WHICH version is mismatching on 'incompatible'. Undefined
   *  before the first answer, or when the node omits it. */
  protoVersion?: string
  /** Anchor-VERIFIED ephemeral age recipient (age1…) — the ONLY recipient a
   *  request seals to. Forward secrecy is mandatory; there is no on-chain anchor
   *  fallback, so undefined here means the operator has no seal target at all
   *  and the SDK skips it. SPEC.md §8. */
  ephemeralRecipient?: string
  /** Unix-seconds expiry of `ephemeralRecipient`. The SDK re-checks it at
   *  REQUEST time, not just probe time, so a key that expired in between isn't
   *  used. */
  ephemeralExpiry?: number
  /** Unix-seconds mint time of `ephemeralRecipient`. Undefined whenever it is. */
  ephemeralIssuedAt?: number
  /** The registry's verdict on the node's TEE evidence, reached against
   *  `ephemeralRecipient` by the probe that brought it; undefined when the node
   *  advertises no TEE, no probe has reached it, or the row has no recipient.
   *  Read through `tee-attestation.ts`. */
  tee?: TEEStatus
  /** The node signing account's spendable ALGO (`amount − min-balance`) in
   *  microAlgos, from the registry's signer-balance pass. Undefined = never read,
   *  which the shared signer-funding gate treats as ELIGIBLE; 0 is a real
   *  reading and is not. */
  signerSpendableMicroAlgos?: number
  /** ms-epoch the registry last tried the node, answer or not, kept across the
   *  cycles that skip it. Absent before the first try this page load.
   *  `selectedOperatorAwaitingTeeVerdict` stops
   *  waiting on a node once it has been tried, whatever the outcome. */
  lastResolvedAt?: number
  /** ms-epoch of the node's last answer, which `models` is: the carry window
   *  runs from here. Absent when it has never answered. */
  reachableAsOf?: number
}

export interface OperatorCatalog {
  rows: CatalogRow[]
  /** True until discovery's boot (the saved catalog and one chain read) has
   *  finished. */
  isLoading: boolean
  /** True once boot has finished, with a fleet or without one. Stale-selection
   *  detection waits on this so a reload doesn't flag a still-loading catalog
   *  as "operator no longer in registry." */
  hasResolvedOnce: boolean
  /** True while some node has not been tried yet this page load, less the
   *  staging nodes the user hasn't allowed, which discovery never tries. Drives
   *  "loading more models…" once the first operator has populated the list. */
  isProbingOperators: boolean
  /** True once the rows' signer balances are this page load's own reading.
   *  A saved catalog keeps no balances, so any published snapshot has one or
   *  reads every signer as never read (eligible). */
  signerBalancesLive: boolean
  /** Why boot found no fleet, if it found none. Per-node failures surface as
   *  `reachability: 'failing'` on individual rows. */
  error: unknown
}

// Dedup key for the catalog diagnostics below, so the several components that
// consume useOperatorCatalog don't each re-emit the same snapshot.
let lastCatalogDiagSig: string | null = null

/**
 * One-line (operator, node)-keyed summary of the catalog whenever it changes —
 * the diagnostic for "the client shows fewer models than the proxy/TUI", which
 * it can because this tier drops literal private-host URLs and gates the picker
 * on reachability and signer funding.
 *
 * ids + baseUrl + reachability + proto version + model COUNT only. Never key
 * bytes, and never model content beyond ids.
 */
function logCatalogDiagnostics(rows: CatalogRow[]): void {
  const sig = rows
    .map(
      (r) =>
        `${r.operator.id}/${r.operator.nodeId}:${r.reachability}:${r.protoVersion ?? '-'}:${r.models.length}` +
        (isRowSignerUnderfunded(r) ? ':underfunded' : ''),
    )
    .join('|')
  if (sig === lastCatalogDiagSig) return
  lastCatalogDiagSig = sig
  if (rows.length === 0) return // empty fleet / nothing resolved — the registry logged the chain side

  const byReach = new Map<Reachability, number>()
  for (const r of rows) byReach.set(r.reachability, (byReach.get(r.reachability) ?? 0) + 1)
  const counts = [...byReach.entries()].map(([k, n]) => `${n} ${k}`).join(', ')
  // The picker only surfaces a model served by an 'ok' (reachable + wire-
  // compatible), funded node; everything else is in the hover-card list but
  // unpickable.
  const pickerModels = new Set<string>()
  for (const r of rows) {
    if (r.reachability === 'ok' && !isRowSignerUnderfunded(r)) {
      for (const m of r.models) pickerModels.add(m)
    }
  }
  // Named in the header because it is the one exclusion an operator can't see
  // from its own node: the node serves fine, it just can't pay the fees.
  const underfunded = rows.filter(isRowSignerUnderfunded).length
  console.info(
    `[zs/catalog] ${rows.length} node(s): ${counts}` +
      (underfunded > 0
        ? ` · ${underfunded} signer(s) below the ${MIN_SIGNER_SPENDABLE_MICROALGOS / 1_000_000} ALGO floor`
        : '') +
      ` · picker models (served by an 'ok' node): ` +
      (pickerModels.size ? [...pickerModels].sort().join(', ') : 'NONE'),
  )
  // The per-node breakdown re-emits all N rows on every transition (9 nodes ×
  // ~9 probing→ok flips at cold start ≈ 80 lines), so it's gated to the verbose
  // opt-in; the deduped one-line header above stays unconditional.
  if (!verboseLogsEnabled()) return
  for (const r of rows) {
    console.debug(
      `[zs/catalog]   op ${r.operator.id}/${r.operator.nodeId} ${r.operator.baseUrl} → ${r.reachability} ` +
        `proto=${r.protoVersion ?? '(none)'} models=${r.models.length}` +
        (r.signerSpendableMicroAlgos === undefined
          ? ''
          : ` signer_spendable=${r.signerSpendableMicroAlgos}`) +
        (r.reachability !== 'ok'
          ? ' — hidden from picker'
          : isRowSignerUnderfunded(r)
            ? ' — hidden from picker (signer underfunded)'
            : ''),
    )
  }
}

const NO_ROWS: CatalogRow[] = []
Object.freeze(NO_ROWS)

interface SnapshotRows {
  rows: CatalogRow[]
  /** When a carried node leaves the carry window and the rows go stale. */
  until: number
}

// One row set per published snapshot, shared by every mount, so a streaming
// chat's re-renders never rebuild them and each cycle's TEE verdicts are folded
// into the display grace once. A set is rebuilt only once a carried node ages
// out, which matters while the registry publishes nothing (its chain read is
// failing), and that rebuild folds no verdicts: they are no newer than before,
// and folding one again would extend the display grace on stale evidence.
const rowsBySnapshot = new WeakMap<RegistrySnapshot, SnapshotRows>()
const NO_SNAPSHOT_ROWS: SnapshotRows = Object.freeze({ rows: NO_ROWS, until: Infinity })

function snapshotRows(snapshot: RegistrySnapshot | undefined, now: number): SnapshotRows {
  if (snapshot === undefined) return NO_SNAPSHOT_ROWS
  let built = rowsBySnapshot.get(snapshot)
  if (built === undefined || now >= built.until) {
    const rows = catalogRowsOf(snapshot.operators, now, discoveryTriedAt)
    if (built === undefined) recordTeeVerdicts(rows)
    built = { rows, until: carryLapsesAt(snapshot.operators, now) }
    rowsBySnapshot.set(snapshot, built)
  }
  return built
}

/** The rows for one discovery snapshot, as of now. */
export function catalogRowsForSnapshot(
  snapshot: RegistrySnapshot | undefined,
  now: number = Date.now(),
): CatalogRow[] {
  return snapshotRows(snapshot, now).rows
}

export function useOperatorCatalog(): OperatorCatalog {
  const state = useSyncExternalStore(subscribeDiscovery, discoveryState, discoveryState)
  const [aged, setAged] = useState(0)
  const allowStaging = useAllowStaging()
  const { rows, until } = snapshotRows(state.snapshot, Date.now())

  // Re-render when a carried node ages out, since no snapshot may come to.
  // Re-armed on every tick too: a timer that fires a hair before the wall
  // clock reaches `until` rebuilds nothing and leaves `until` as it was.
  useEffect(() => {
    if (until === Infinity) return
    const t = setTimeout(() => setAged((n) => n + 1), Math.max(0, until - Date.now()))
    return () => clearTimeout(t)
  }, [until, aged])

  // In an effect, not render, so it never fires mid-render.
  useEffect(() => {
    logCatalogDiagnostics(rows)
  }, [rows])

  return useMemo(
    () => ({
      rows,
      isLoading: !state.settled,
      hasResolvedOnce: state.settled,
      isProbingOperators: filterStaging(rows, allowStaging).some(
        (r) => r.reachability === 'probing',
      ),
      signerBalancesLive: state.snapshot !== undefined,
      error: state.error,
    }),
    [rows, state, allowStaging],
  )
}

export interface SelectedOperatorView {
  /** Resolved CatalogRow when the persisted id matches a current row. */
  record: CatalogRow | null
  /** Persisted `selectedOperatorId` from the warm-session record (or null
   *  when the user has no selection). */
  selectedId: bigint | null
  /** True when an id is persisted but no row in the catalog matches —
   *  drives the banner-and-repick flow. */
  isStale: boolean
}

export function useSelectedOperator(): SelectedOperatorView {
  const session = useSession()
  const selectedId = session.warmRecord?.selectedOperatorId ?? null
  const { rows, hasResolvedOnce } = useOperatorCatalog()

  if (selectedId === null) {
    return { record: null, selectedId: null, isStale: false }
  }
  const match = rows.find((r) => r.operator.id === selectedId) ?? null
  if (match) {
    return { record: match, selectedId, isStale: false }
  }
  // Held until the chain-read resolved, or a reload race between
  // session-hydration and the first fetch flags every persisted selection stale.
  return { record: null, selectedId, isStale: hasResolvedOnce }
}

/**
 * Resolved view of the persisted `(selectedOperatorId, selectedModelId)` pair,
 * joined against the catalog. The pair commits atomically, but
 * the read path defends anyway: either-null reads as "no selection", and a pair
 * whose operator or model the catalog no longer carries reads as `isStale`.
 */
export interface SelectedModelView {
  /** Resolved operator (or null when selection is null/stale). */
  operator: RoutableNode | null
  /** Resolved per-model capability envelope (or null when missing). */
  modelInfo: ModelInfo | null
  /** Built-in (`zs_*`) tools the resolved node advertises, from the SAME
   *  aggregate as `modelInfo` so the composer can size tool-loop headroom in
   *  parity with `pipeline.ts` without a second fetch. */
  builtinTools: readonly ZsBuiltinToolEntry[]
  /** Persisted operator id (or null when no selection). */
  selectedOperatorId: bigint | null
  /** Persisted model id (or null when no selection). */
  selectedModelId: string | null
  /** The persisted attested-node pin for this selection (the picker's badged
   *  row). Surfaced here so `SyncActiveOperatorBinding` can put it on the
   *  ActiveOperatorBinding without reaching into the session record itself —
   *  the mirror is what every dispatch fallback and conversation compaction
   *  reads, so this is the field that carries the pin to them. */
  selectedRequireTee: boolean
  /** Fires the banner + auto-clear-and-reopen flow. */
  isStale: boolean
  /** When `isStale`, which arm decided it. Only `'favorites'` changes
   *  user-facing copy; the rest are split for the diagnostics journal, because
   *  a spurious auto-open report is un-diagnosable without knowing which arm
   *  fired. */
  staleReason?:
    'favorites' | 'operator-missing' | 'model-missing' | 'require-tee' | 'signer-underfunded'
  /** `useOperatorCatalog().hasResolvedOnce`, so consumers can hold bootstrap UI
   *  until the catalog has had a chance to verify the selection is real. */
  hasResolvedOnce: boolean
  /** Anchor-verified ephemeral recipient for the resolved operator, threaded so
   *  the sync component can put it on the ActiveOperatorBinding without
   *  re-resolving the row. */
  ephemeralRecipient?: string
  /** Unix-seconds expiry of `ephemeralRecipient`. Undefined whenever it is. */
  ephemeralExpiry?: number
}

/** ANY image capability for this model — dedicated image OUTPUT or the in-loop
 *  image TOOLS. Both axes are surfaced by the composer, so resolution must not
 *  drop either. */
function rowAdvertisesImage(info: ModelInfo | undefined): boolean {
  if (!info) return false
  return servesImageGen(info) || servesImageEdit(info) || modelInfoOffersImageTools(info)
}

/**
 * Pick the better of two of an operator's node rows as the representative for a
 * committed `(operator, model)` selection. The warm-session record pins only the
 * operator id, so resolution must re-pick a node — and it must be
 * capability-aware, because a multi-node operator can run heterogeneous nodes
 * and the rows list them nodeId-ascending. A plain find-by-operator-id
 * took the lowest-nodeId sibling and dropped the image factors, so the
 * composer's settings vanished while the picker's badge still showed them.
 *
 * Ordering, mirroring the serving-operators representative pick: serves the
 * model, then a funded signer, then reachability, then image capability, then
 * lowest nodeId. Image capability is preferred REGARDLESS of the current image
 * budget — gating on budget>0 strands a user who turned the budget off on the
 * text-only node. Funding ranks above reachability because a broke node is not
 * degraded but refused: binding to it when a funded sibling serves the model
 * would park the selection on a node every dispatch path turns away.
 */
function preferSelectedModelRow(a: CatalogRow, b: CatalogRow, modelId: string): CatalogRow {
  const aInfo = a.modelInfos.get(modelId)
  const bInfo = b.modelInfos.get(modelId)
  const aServes = aInfo !== undefined
  const bServes = bInfo !== undefined
  if (aServes !== bServes) return aServes ? a : b
  const aBroke = isRowSignerUnderfunded(a)
  const bBroke = isRowSignerUnderfunded(b)
  if (aBroke !== bBroke) return aBroke ? b : a
  const ar = REACHABILITY_RANK[a.reachability]
  const br = REACHABILITY_RANK[b.reachability]
  if (ar !== br) return ar < br ? a : b
  const aImg = rowAdvertisesImage(aInfo)
  const bImg = rowAdvertisesImage(bInfo)
  if (aImg !== bImg) return aImg ? a : b
  return a.operator.nodeId <= b.operator.nodeId ? a : b
}

/**
 * Does the SELECTED operator itself have a row serving this model that passes
 * the display predicate?
 *
 * Deliberately about the SELECTION and not about the model. The model-wide
 * question is the right one for the favorites arm and the wrong one here: an
 * unattested selection with an attested PEER serving the same model answers
 * yes, `useSelectedModel` then returns the unattested selection, and
 * `SyncActiveOperatorBinding` mirrors it — where every dispatch fallback reads
 * it, and where conversation compaction reads it without going through
 * `resolveDispatchCandidates` at all.
 *
 * The DISPLAY predicate, not the strict one: a node mid-ephemeral-rotation is
 * briefly unverifiable and must not be cleared out from under the user. The
 * strict predicate still guards dispatch. Exported for tests: the catalog query
 * path needs a real signed advertisement to build an attested row.
 */
export function selectedOperatorIsAttestedForDisplay(
  rows: CatalogRow[],
  selectedOperatorId: bigint | null,
  selectedModelId: string | null,
): boolean {
  if (selectedOperatorId === null || selectedModelId === null) return false
  return rows.some(
    (r) =>
      r.operator.id === selectedOperatorId &&
      r.modelInfos.has(selectedModelId) &&
      isTeeAttestedOrRechecking(teeNodeRefFor(r), teeBindingFor(r)),
  )
}

/**
 * Is a node of the selected operator still owed its first try in this tab?
 *
 * The display predicate above cannot tell "not attested" from "not checked
 * yet". A reopened tab boots from the saved catalog, which keeps no verdicts,
 * so until the registry's first cycle reaches a node it reads unattested once
 * its reload bridge (`DISPLAY_GRACE_MS`) has lapsed. Calling the selection
 * stale in that gap dropped every pinned selection on such a reopen.
 *
 * The wait ends when the registry first tries the node this page load,
 * whatever the outcome: one that learned nothing (no relay, a cycle cut short)
 * or an `unchecked` verdict (our outage) ends it too, and leaves the
 * pre-existing recovery to act, since holding on them would need a cap of its
 * own. A node not yet tried counts whatever it last served, because nothing
 * about it is known yet; it is filtered on the model only when it lists models,
 * because a saved row whose carry window has closed lists none.
 */
export function selectedOperatorAwaitingTeeVerdict(
  rows: CatalogRow[],
  selectedOperatorId: bigint | null,
  selectedModelId: string | null,
): boolean {
  if (selectedOperatorId === null || selectedModelId === null) return false
  return rows.some(
    (r) =>
      r.operator.id === selectedOperatorId &&
      r.lastResolvedAt === undefined &&
      (r.modelInfos.size === 0 || r.modelInfos.has(selectedModelId)),
  )
}

/**
 * The selected operator's node the selection binds to. NOT
 * `rows.find(by operator id)`: `rows` is one entry per node, so that takes the
 * lowest-nodeId sibling and can drop another node's image factors.
 *
 * UNDER AN ATTESTATION CONSTRAINT THE SIBLINGS ARE FILTERED FIRST, because
 * `selectedOperatorIsAttestedForDisplay` asks the question at OPERATOR
 * granularity ("does this operator have an attested node serving the model")
 * while the node actually bound is chosen by `preferSelectedModelRow`, whose
 * ordering has no attestation term. An operator running an attested node that is
 * merely `degraded` and an unattested sibling that is `ok` therefore passed the
 * arm and bound the unattested one — and the mirror that produces is read
 * DIRECTLY by conversation compaction, which never goes through
 * `resolveDispatchCandidates` and so has no strict gate to save it.
 * `(operatorId, nodeId)` is the routing key; the gate has to be asked at that
 * granularity too.
 *
 * Non-null whenever `selectedOperatorIsAttestedForDisplay` passed. Exported
 * for tests, as above.
 */
export function representativeRowFor(
  rows: CatalogRow[],
  selectedOperatorId: bigint,
  selectedModelId: string,
  requireTee: boolean,
): CatalogRow | null {
  let row: CatalogRow | null = null
  for (const r of rows) {
    if (r.operator.id !== selectedOperatorId) continue
    if (requireTee && !isTeeAttestedOrRechecking(teeNodeRefFor(r), teeBindingFor(r))) continue
    row = row === null ? r : preferSelectedModelRow(r, row, selectedModelId)
  }
  return row
}

/**
 * Is every node of the SELECTED operator that serves this model KNOWN to have a
 * signing account below the 5 ALGO spendable floor?
 *
 * "Every", not "any": a multi-node operator with one broke node and one funded
 * sibling is still usable (`preferSelectedModelRow` binds the funded one). And
 * "known": a never-read balance is eligible, so an operator whose serving nodes
 * have not been read yet answers false — as does one serving no row at all,
 * which the operator-/model-missing arms own.
 */
export function selectedOperatorSignerUnderfunded(
  rows: CatalogRow[],
  selectedOperatorId: bigint | null,
  selectedModelId: string | null,
): boolean {
  if (selectedOperatorId === null || selectedModelId === null) return false
  const serving = rows.filter(
    (r) => r.operator.id === selectedOperatorId && r.modelInfos.has(selectedModelId),
  )
  return serving.length > 0 && serving.every(isRowSignerUnderfunded)
}

export function useSelectedModel(): SelectedModelView {
  const session = useSession()
  const selectedOperatorId = session.warmRecord?.selectedOperatorId ?? null
  const selectedModelId = session.warmRecord?.selectedModelId ?? null
  const { rows, hasResolvedOnce, isProbingOperators, signerBalancesLive } = useOperatorCatalog()
  const onlyFavorites = useOnlyFavorites()
  const favorites = useFavoriteOperators()
  // The global preference and this selection's own pin are the same constraint
  // from two sources, so the arm below reads their OR. Not `effectiveRequireTee`
  // from routing-prefs: that one reads the store synchronously for the non-React
  // dispatch path, and this hook has to re-render when the PREFERENCE flips,
  // which only the hook can do.
  const selectedRequireTee = session.warmRecord?.selectedRequireTee === true
  const requireTee = useRequireTee() || selectedRequireTee
  // Subscribes this hook to attestation verdicts landing, so the require-tee
  // arm re-evaluates then rather than at the next catalog heartbeat.
  useTeeAttestationVersion()

  if (selectedOperatorId === null || selectedModelId === null) {
    return {
      operator: null,
      modelInfo: null,
      builtinTools: EMPTY_BUILTIN_TOOLS,
      selectedOperatorId,
      selectedModelId,
      selectedRequireTee,
      isStale: false,
      hasResolvedOnce,
    }
  }

  // Favorites-aware staleness (Settings → Model Routing): a selection no favorited
  // operator serves is unusable — the filtered picker dropped its row and
  // dispatch won't route around the restriction — so flag it stale and let the
  // recovery effect re-pick. An empty favorites set makes the setting a no-op,
  // so this never strands a user who hasn't favorited anything.
  if (
    onlyFavorites &&
    favorites.size > 0 &&
    hasResolvedOnce &&
    !isProbingOperators &&
    !rows.some((r) => favorites.has(r.operator.id) && r.modelInfos.has(selectedModelId))
  ) {
    return {
      operator: null,
      modelInfo: null,
      builtinTools: EMPTY_BUILTIN_TOOLS,
      selectedOperatorId,
      selectedModelId,
      selectedRequireTee,
      isStale: true,
      staleReason: 'favorites',
      hasResolvedOnce,
    }
  }

  // The `require_tee` twin of the arm above, and the reason it lives here
  // rather than only at dispatch: this hook feeds `SyncActiveOperatorBinding`,
  // which every dispatch FALLBACK reads. Gating only the candidate list left
  // the mirror pointing at an unattested node, so the several "no candidates,
  // use the selection" paths landed on a live unattested target — and `[]` is
  // this gate's ROUTINE answer, not an abnormality.
  //
  // `requireTee` here is the OR of the preference and the pin, so this arm also
  // owns the case where the badged row the user picked has stopped being
  // attested — the twin disappears from the picker and the selection has to come
  // down with it, or the pin points at a row that no longer exists.
  if (
    requireTee &&
    hasResolvedOnce &&
    !isProbingOperators &&
    !selectedOperatorIsAttestedForDisplay(rows, selectedOperatorId, selectedModelId)
  ) {
    // Unresolved rather than stale while the verdict is outstanding: stale makes
    // the recovery effect drop the pair. `operator` stays null either way, so
    // nothing binds an unattested node in the meantime.
    const awaiting = selectedOperatorAwaitingTeeVerdict(rows, selectedOperatorId, selectedModelId)
    return {
      operator: null,
      modelInfo: null,
      builtinTools: EMPTY_BUILTIN_TOOLS,
      selectedOperatorId,
      selectedModelId,
      selectedRequireTee,
      isStale: !awaiting,
      ...(awaiting ? {} : { staleReason: 'require-tee' as const }),
      hasResolvedOnce,
    }
  }

  // The signer-funding twin of the arm above: stale lets the recovery effect
  // re-point the model to a funded operator (the picker rows are already
  // funding-filtered) or clear it. Both of those rewrite the user's selection
  // for good, so the verdict must be confirmed first, on two axes:
  //   - a balance reading this page load made. The saved catalog keeps none,
  //     so this holds until discovery's boot publishes its chain read.
  //   - no probe in flight. "Every serving node is broke" counts serving nodes
  //     from their details, so a funded sibling still being probed is missing
  //     from the count, exactly as in the arms above.
  // Until then the arm stays quiet and the mirror may bind a node that reads
  // broke — which is safe, because every dispatch path refuses one on its own
  // (step 6c, the never-regress guard, and the listener fallbacks).
  if (
    hasResolvedOnce &&
    !isProbingOperators &&
    signerBalancesLive &&
    selectedOperatorSignerUnderfunded(rows, selectedOperatorId, selectedModelId)
  ) {
    return {
      operator: null,
      modelInfo: null,
      builtinTools: EMPTY_BUILTIN_TOOLS,
      selectedOperatorId,
      selectedModelId,
      selectedRequireTee,
      isStale: true,
      staleReason: 'signer-underfunded',
      hasResolvedOnce,
    }
  }
  const row = representativeRowFor(rows, selectedOperatorId, selectedModelId, requireTee)
  if (!row) {
    // `hasResolvedOnce`, not `true`: a reload race between session hydration
    // and discovery's boot would otherwise fire the banner and clear the
    // warm-session record before any rows exist.
    //
    // Under an attestation constraint `representativeRowFor` filters out every
    // node still owed its verdict, and the require-tee arm above is skipped while
    // ANY fleet node is probing — so this is where a pinned selection lands
    // during a reopen, and it must wait here too.
    const awaiting =
      requireTee && selectedOperatorAwaitingTeeVerdict(rows, selectedOperatorId, selectedModelId)
    return {
      operator: null,
      modelInfo: null,
      builtinTools: EMPTY_BUILTIN_TOOLS,
      selectedOperatorId,
      selectedModelId,
      selectedRequireTee,
      isStale: hasResolvedOnce && !awaiting,
      ...(awaiting ? {} : { staleReason: 'operator-missing' as const }),
      hasResolvedOnce,
    }
  }
  const modelInfo = row.modelInfos.get(selectedModelId) ?? null
  // Model unknown but the probe hasn't resolved: not stale, so the UI doesn't
  // flash a banner during the first refetch.
  if (modelInfo === null && row.reachability !== 'ok') {
    return {
      operator: row.operator,
      modelInfo: null,
      builtinTools: row.builtinTools,
      selectedOperatorId,
      selectedModelId,
      selectedRequireTee,
      isStale: false,
      hasResolvedOnce,
      ephemeralRecipient: row.ephemeralRecipient,
      ephemeralExpiry: row.ephemeralExpiry,
    }
  }
  return {
    operator: row.operator,
    modelInfo,
    builtinTools: row.builtinTools,
    selectedOperatorId,
    selectedModelId,
    selectedRequireTee,
    // Operator-known but model-unknown: only stale once the WHOLE catalog
    // has finished its first probe. A sibling node or another operator may
    // still be probing and about to advertise this model; flagging stale
    // now would clear the warm-session pair and auto-open the picker on
    // every login/refresh (the load-race banner flash).
    isStale: modelInfo === null && !isProbingOperators,
    staleReason: 'model-missing',
    hasResolvedOnce,
    ephemeralRecipient: row.ephemeralRecipient,
    ephemeralExpiry: row.ephemeralExpiry,
  }
}

/**
 * Hook returning a stable setter that persists the user's `(operator,
 * model)` pair to the warm-session record as one atomic write.
 * `useSelectedModel` / `useSelectedOperator` observe the change after
 * the write resolves — SessionProvider refreshes the cached warmRecord
 * at the same time. Pass nulls to drop the selection (failure-mode
 * (d) clear).
 */
export function useSetSelectedModel(): (args: {
  operatorId: bigint | null
  modelId: string | null
  autoMode?: boolean
  /** Pin this selection to attested nodes — what the picker's badged row
   *  commits. Omitted preserves the stored value; a null pair clears it (see
   *  `updateSelectedModel`). */
  requireTee?: boolean
}) => Promise<void> {
  return useSession().setSelectedModel
}

/**
 * Auto-mode posture for the current conversation, persisted alongside the
 * (operatorId, modelId) pair. When true the submit-time listener invokes
 * `CompositeRouter` and resolves the target from the catalog, keeping the
 * persisted pair as the one-click manual override; when false dispatch uses
 * the pair directly.
 */
export function useAutoMode(): boolean {
  const session = useSession()
  return session.warmRecord?.autoMode === true
}

// --- Unique-models view + deterministic default operator -----------------
//
// The derivation is the SDK's (`buildUniqueModelRows`); this file supplies the
// selection projection, the TEE verdicts and the candidate filters.
//
// The picker and dispatch must size the price sort identically: the SDK's
// `input_tokens: 0` / `max_output_tokens: 0` is mirrored verbatim in
// dispatch's `baseConstraints`. Sized differently, the picker would commit a
// default that dispatch ranks second wherever two rate cards cross, and the
// AFFINITY_PREFER pin would bury the disagreement.
//
// `preferImageTools` is a parameter, not a storage read, so the derivation
// stays pure and SSR/test-safe; only `useUniqueModels` injects the live
// setting.

/** The per-node TEE fields each serving entry of a unique-model row carries. */
export interface ServingTee {
  /** This node's confidential-mode binding. Carried so the detail card's badge
   *  can read the verdict for the VIEWED operator — attestation is a fact about
   *  the node answering, and `RoutableNode` alone cannot supply it because the
   *  verified ephemeral it binds to lives on the row. */
  teeBinding?: TeeBinding
  /** The same node, minus the rotating key — present whenever it advertises a
   *  TEE at all, so the display predicates have something to attach a grace
   *  to across a 20-minute rotation, and in the error case where the signed
   *  ephemeral expired before a successor was probed (leaving `teeBinding`
   *  undefined). Without it a badge and a picker row blink out on the
   *  rotation boundary. */
  teeNodeRef?: TeeNodeRef
}

/** A single deduplicated model row in the composer-bar dropdown; the fields are
 *  documented on the SDK's `UniqueModelRow`. What only this app relies on:
 *
 *  - `weightsConsensus` has no reader in the picker (the badge keys off
 *    `weightsMismatch`); it is kept for the `?expand=digest` drill-in
 *    (`useDeepWeightsDigest`, model-detail.tsx). Not dead code.
 *  - `defaultBuiltinTools` is per NODE: `useSelectedModel` resolves the
 *    operator's representative node via `preferSelectedModelRow`, so a
 *    multi-node operator advertising tools unevenly can differ between the two.
 *  - `teeAttestedOnly` is required, not optional: an optional boolean read as
 *    `=== true` defaults false for a row builder that forgets it, and a missing
 *    badge looks like an honestly unattested fleet. */
export type UniqueModelRow = UniqueModelRowOf<CatalogRow, ServingTee>

/** The client's half of the derivation: its selection projection, its display
 *  attestation predicate, and the TEE fields a serving entry carries.
 *
 *  `displayAttested` is the DISPLAY predicate, not the strict one: rendering a
 *  row sends no prompt, and the strict one drops a node for the ~minute its
 *  ephemeral rotates, blinking the badge off a genuinely attested fleet. That is
 *  safe because the picker's promise is backed by the per-selection pin, which
 *  every dispatch gate re-checks strictly. */
const UNIQUE_MODEL_DEPS: UniqueModelDeps<CatalogRow, ServingTee> = {
  toSelectionOperator: catalogRowToSelectionOperator,
  displayAttested: (row) => isTeeAttestedOrRechecking(teeNodeRefFor(row), teeBindingFor(row)),
  servingExtras: (row) => ({ teeBinding: teeBindingFor(row), teeNodeRef: teeNodeRefFor(row) }),
}

/** A family cluster over UniqueModelRow: one entry per distinct model family
 *  (keyed on the normalized effectiveCoordinates family), with its member rows
 *  beneath. Rows are NOT merged — each stays a concrete routing target (a model
 *  id); families just render as collapsible groups (`Gemma 4 26B`) with the
 *  base / finetunes / quants / orgs beneath. */
export interface ModelFamily {
  /** Normalized grouping key (e.g. "qwen/qwen2.5-7b"); never empty. */
  key: string
  /** Display label — the first member's family in its original case, or the
   *  model id for an unkeyed singleton. */
  displayName: string
  /** Member rows, in the input order (already price-first via
   *  compareUniqueModelRows), so the existing flat sort becomes the
   *  within-family sort. */
  rows: UniqueModelRow[]
}

/** Group unique model rows into families WITHOUT merging any ids. Keyed on
 *  effectiveCoordinates(...).family (declared-or-parsed) normalized via
 *  familyKey; a row with no resolvable family forms its own singleton keyed on
 *  its (lowercased) model id, so nothing is dropped. Family order follows first
 *  appearance in `rows` (preserving the price-first row order at the family
 *  level); within a family, row order is preserved. */
export function groupModelsByFamily(rows: UniqueModelRow[]): ModelFamily[] {
  const order: string[] = []
  const byKey = new Map<string, ModelFamily>()
  for (const row of rows) {
    const coords = effectiveCoordinates(row.defaultModelInfo ?? undefined, row.modelId)
    const key = familyKey(coords) || row.modelId.toLowerCase()
    let group = byKey.get(key)
    if (!group) {
      // Display the org-stripped base (a cross-org family has no single org),
      // preserving the first member's case; fall back to the model id.
      const fam = coords.family ?? ''
      const slash = fam.lastIndexOf('/')
      const displayName = (slash >= 0 ? fam.slice(slash + 1) : fam) || row.modelId
      group = { key, displayName, rows: [] }
      byKey.set(key, group)
      order.push(key)
    }
    group.rows.push(row)
  }
  return order.map((k) => byKey.get(k)!)
}

/** Rows for the picker; the derivation rules are `buildUniqueModelRows`'s. */
export function uniqueModelsFromCatalog(
  rows: CatalogRow[],
  // When true (image-tool budget > 0), the per-row default operator
  // prefers an image-tool-capable peer over a cheaper toolless one (the
  // shared primitive's step-7b partition). Defaults to false so non-React
  // callers (tests, tooling) keep the price-only ordering unless they opt in.
  preferImageTools = false,
  // Caller routing favorites (Settings → Model Routing). When `onlyFavorites` is set,
  // these become an `only` allowlist so a model served by no favorited operator
  // drops out of the picker entirely (its row gets no eligible default); when
  // unset they become `order` so a favorited operator wins the per-row default
  // tie. Empty refs / both defaults keep the prior behaviour, so non-React
  // callers (tests, tooling) are unaffected. The dispatch path applies the
  // identical fragment (see dispatch-candidates.ts), keeping picker ↔ dispatch
  // in agreement.
  favoriteRefs: OperatorRef[] = [],
  onlyFavorites = false,
  // When false (default), nodes flagged on-chain as `staging` are held out of
  // the picker entirely — a model served only by staging nodes disappears until
  // the user enables "allow staging". Two cooperating mechanisms, both gated on
  // this flag: filterStaging drops staging ROWS (keeping them out of the
  // user-clickable servingOperators summary), and `allow_staging` is threaded
  // into the default pick's selectTargets (`buildUniqueModelRows`) so the
  // shared step-6b gate matches —
  // which also means when ON, the projected staging ops aren't dropped by the
  // default-false gate. Mirrors the proxy's zs.allow_staging.
  allowStaging = false,
  // When true, rows whose operators agree on an identity — proven-identical
  // weights, or the same declared HF source when no digest is published —
  // collapse into ONE row spanning both spellings (see the SDK's
  // rowIdentityKey). Defaults to false so non-React callers (tests,
  // tooling) keep the strict one-row-per-wire-id behaviour; `useUniqueModels`
  // passes the user's (default-on) "Combine equivalent models" setting.
  unifyEquivalent = false,
  // When true, only nodes THIS BROWSER has attested survive — see filterAttested
  // and routing-prefs.ts. Unlike allowStaging, the row filter is the ONLY
  // gate: the default pick passes `require_tee: false` on purpose, since
  // `filterAttested` already decided eligibility with the laxer display
  // predicate, and dispatch re-checks strictly. Defaults
  // false so non-React callers keep today's behaviour; `useUniqueModels` passes
  // the user's (default-off) setting.
  requireTee = false,
): UniqueModelRow[] {
  return buildUniqueModelRows(
    rows,
    candidateRowsFor(rows, allowStaging, requireTee),
    uniqueModelOptions(
      preferImageTools,
      favoriteRefs,
      onlyFavorites,
      allowStaging,
      unifyEquivalent,
    ),
    UNIQUE_MODEL_DEPS,
  )
}

/** The shaping inputs both passes share. The favourites fragment is the one
 *  dispatch applies too (dispatch-candidates.ts), keeping picker ↔ dispatch in
 *  agreement. */
function uniqueModelOptions(
  preferImageTools: boolean,
  favoriteRefs: OperatorRef[],
  onlyFavorites: boolean,
  allowStaging: boolean,
  unifyEquivalent: boolean,
): UniqueModelOptions {
  return {
    preferImageTools,
    constraints: favoriteSelectionConstraints(favoriteRefs, onlyFavorites),
    allowStaging,
    unifyEquivalent,
  }
}

/**
 * Both views of the catalog the picker needs: every model, and the same models
 * restricted to nodes this browser has attested.
 *
 * TWO LISTS RATHER THAN ONE CONCATENATED LIST. `useUniqueModels().rows` has five
 * consumers beyond the picker — cold-start auto-pick, stale re-point, the
 * favorites re-point and Auto resolution in `sync-active-binding.tsx`, and the
 * image lightbox's binding pick — and every one of them either finds by model id
 * or feeds `compareUniqueModelRows`. Appending a twin to that list makes each of
 * them order-dependent, and `pickColdStartDefault` in particular would get two
 * candidates that tie on every comparator axis, so a fresh user could be handed
 * an attestation pin they never asked for. `rows` therefore keeps its exact
 * meaning and the twins are interleaved for DISPLAY only, by
 * `composePickerRows`.
 *
 * `attestedRows` is the attested view UNCONDITIONALLY, including when the global
 * `requireTee` preference is on — there it is the same computation, so it is the
 * same array. That is what lets every consumer read it as "the rows I may route
 * to under an attestation constraint" without asking which preference produced
 * it, and it is what makes the display dedupe in `composePickerRows` fall out
 * with no special case for the global toggle.
 */
export function uniqueModelRowVariants(
  rows: CatalogRow[],
  preferImageTools = false,
  favoriteRefs: OperatorRef[] = [],
  onlyFavorites = false,
  allowStaging = false,
  unifyEquivalent = false,
  requireTee = false,
): { rows: UniqueModelRow[]; attestedRows: UniqueModelRow[] } {
  return sdkUniqueModelRowVariants(
    rows,
    (tee) => candidateRowsFor(rows, allowStaging, tee),
    requireTee,
    uniqueModelOptions(
      preferImageTools,
      favoriteRefs,
      onlyFavorites,
      allowStaging,
      unifyEquivalent,
    ),
    UNIQUE_MODEL_DEPS,
  )
}

/**
 * The eligible slice of the catalog: which NODES may be rendered at all.
 *
 * Split out so the two passes of `uniqueModelRowVariants` can differ in exactly
 * one bit (`requireTee`) and in nothing else — a second copy of this expression is how the attested variant
 * would drift from the plain one.
 */
function candidateRowsFor(
  rows: CatalogRow[],
  allowStaging: boolean,
  requireTee: boolean,
): CatalogRow[] {
  // Also drop nodes proven to have handed a fraudulent settle group, so an
  // excluded operator leaves the user-clickable serving-operators summary (not
  // just dispatch selection). See excluded-nodes.ts.
  // And drop nodes whose signing account is known to be below the 5 ALGO
  // spendable floor — unconditionally, since no preference opts back into a node
  // that can't pay the fees of the group it would sign (filterSignerFunded).
  return filterSignerFunded(filterAttested(filterStaging(rows, allowStaging), requireTee)).filter(
    (r) => !isNodeExcluded(idToNumber(r.operator.id), idToNumber(r.operator.nodeId)),
  )
}

/** Hook returning the unique-models dropdown view derived from the
 *  current catalog snapshot. */
export function useUniqueModels(): {
  rows: UniqueModelRow[]
  /** The same models restricted to nodes this browser has attested — see
   *  `uniqueModelRowVariants`. The picker splices these in for display; the
   *  recovery paths use them to re-point a pinned selection. */
  attestedRows: UniqueModelRow[]
  isLoading: boolean
  hasResolvedOnce: boolean
  isProbingOperators: boolean
  error: unknown
} {
  const cat = useOperatorCatalog()
  // When the image-tool budget is on, prefer image-tool-capable operators
  // as the per-row default (see uniqueModelsFromCatalog). Re-derives when
  // the user flips the setting — useMaxImagesPerRequest re-renders on the
  // same-tab change event and the cross-tab storage event.
  const preferImageTools = useMaxImagesPerRequest() > 0
  // Caller routing favorites (Settings → Model Routing). The hooks re-render on the
  // same-tab change events + cross-tab storage events, so flipping a favorite or
  // the "only favorites" toggle re-derives the picker list immediately.
  const favorites = useFavoriteOperators()
  const onlyFavorites = useOnlyFavorites()
  // Hold staging nodes out of the picker unless the user opted in; the hook
  // re-renders on the same-tab change event + cross-tab storage event, so the
  // list re-derives immediately when the toggle flips.
  const allowStaging = useAllowStaging()
  // Collapse different spellings of the same model into one row (default on).
  // Re-renders on the same-tab change event + cross-tab storage event, so
  // flipping it re-derives the picker list immediately.
  const unifyEquivalent = useUnifyEquivalentModels()
  // Hold nodes this browser hasn't attested out of the picker when the user
  // asked for attested-only. Unlike every other preference here, this one is not
  // the whole input: `filterAttested` reads a store the memo below cannot see,
  // so the STORE needs a dep of its own. Without `teeVersion` the list recomputed
  // only when `cat.rows` moved — a 60s probe heartbeat — and the picker sat empty
  // from first paint while the verdicts it was waiting for had already landed.
  // The badges looked right the whole time, because they subscribe; a child's
  // re-render cannot recompute its parent's memo.
  const requireTee = useRequireTee()
  const teeVersion = useTeeAttestationVersion()
  const favoriteRefs = useMemo(() => favoriteOperatorRefs(favorites), [favorites])
  // ONE memo for both lists, deliberately. A second memo for `attestedRows`
  // would need its own `teeVersion` dep, and forgetting it reproduces exactly
  // the bug the comment above documents — except only on the attested half, so
  // the badges and the twins would disagree with each other rather than the
  // whole list sitting empty, which is harder to notice and harder to test.
  const { rows, attestedRows } = useMemo(
    () =>
      uniqueModelRowVariants(
        cat.rows,
        preferImageTools,
        favoriteRefs,
        onlyFavorites,
        allowStaging,
        unifyEquivalent,
        requireTee,
      ),
    [
      cat.rows,
      preferImageTools,
      favoriteRefs,
      onlyFavorites,
      allowStaging,
      unifyEquivalent,
      requireTee,
      // Not an argument — the store `filterAttested` reads. See above.
      teeVersion,
    ],
  )
  return {
    rows,
    attestedRows,
    isLoading: cat.isLoading,
    hasResolvedOnce: cat.hasResolvedOnce,
    isProbingOperators: cat.isProbingOperators,
    error: cat.error,
  }
}
