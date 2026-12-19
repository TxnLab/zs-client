/**
 * Turns the user's one `(operator, model)` pick into an ordered failover list,
 * with the proxy's rules: the shared `selectTargets`, then the SDK's
 * `orderCandidates` post-passes.
 *
 * **Equivalent-spelling pooling** (opt-out via `routing-prefs.ts`'s
 * `unifyEquivalentModels`, default on): operators advertising a DIFFERENT model
 * id for the same model — identified by published digest, else declared HF
 * source, else the node's curated frontier canonical, and never by a
 * client-side name-parser guess — are pooled into the candidate list.
 *
 * They are MERGED BY PRICE rather than appended as a tail, which is what lets
 * the Optimize-for preference apply across providers: a tail would permanently
 * rank behind every exact-id candidate. This is the dispatch half of the
 * picker's merged row (`buildUniqueModelRows` in `@txnlab/zerosignal/catalog`) and uses the same tier
 * order, but dispatch rechecks each operator instead of inheriting a row-wide
 * vote, so a silent peer shown in the row may be omitted from cross-spelling
 * failover. Each attempt still reserves against that operator's own literal id.
 */

import {
  type CandidateOrderInput,
  equivalentSpellingLists as sdkEquivalentSpellingLists,
  mergeOrderedByCost,
  orderCandidates,
  selectTargetsForOperator,
  withSelectedCandidate,
} from '@txnlab/zerosignal/routing'
import { AFFINITY_NONE, ENDPOINT_RESPONSES, requestCost } from '@txnlab/zs-proto/selection'
import type { Constraints, Operator as SelectionOperator } from '@txnlab/zs-proto/selection'

import { getMaxImagesPerRequest } from '../stream/image-tool-budget.ts'
import type { ActiveOperatorBinding } from './active-binding.ts'
import { getAutoModeMirror, rowMatchesRouteFamily } from './auto-mode-binding.ts'
import { rankFamilyCandidates } from '@txnlab/zerosignal/catalog'
import { familyBalance } from './representative-model.ts'
import { uniqueModelsFromCatalog } from './catalog.ts'
import type { CatalogRow, UniqueModelRow } from './catalog.ts'
import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details.ts'
import type { Route } from '../router/config/routes.ts'
import { targetLatencyStat } from './latency-store.ts'
import {
  favoriteOperatorRefs,
  favoriteSelectionConstraints,
  getAllowStaging,
  getUnifyEquivalentModels,
  getFavoriteOperators,
  getOnlyFavorites,
  effectiveRequireTee,
  getRoutingSort,
  type RoutingSort,
} from './routing-prefs.ts'
import { isTeeAttested, teeBindingFor } from './tee-attestation.ts'
import {
  catalogRowKey,
  catalogRowsByNode,
  catalogToSelectionOperators,
  idToNumber,
  isRowSignerUnderfunded,
} from './selection-adapter.ts'
import { isNodeExcluded } from './excluded-nodes.ts'
import { targetBackedOff } from './target-backoff.ts'
import { contradictedWeightsCheck } from './weights-trust.ts'

import { getCatalogSnapshot } from './catalog-snapshot.ts'

export { getCatalogSnapshot, setCatalogSnapshot } from './catalog-snapshot.ts'

/**
 * Is the binding's exact node KNOWN (in the mirrored catalog) to have a signing
 * account below the 5 ALGO spendable floor?
 *
 * For the dispatch fallbacks that skip `resolveDispatchCandidates` and hand the
 * turn to the raw selection when it returned nothing. Under this gate an empty
 * candidate list is a routine answer — the selection is broke and no funded
 * peer serves the model — so those fallbacks must ask this before sending. A
 * node absent from the snapshot, or never read, answers false: unknown is
 * eligible, the same fail-open the shared gate applies.
 */
export function selectedSignerUnderfunded(binding: ActiveOperatorBinding): boolean {
  return getCatalogSnapshot().some(
    (r) =>
      r.operator.id === binding.operatorId &&
      r.operator.nodeId === binding.nodeId &&
      isRowSignerUnderfunded(r),
  )
}

/**
 * Under "attested nodes only", which of the two causes emptied the list: no
 * attested node serves `modelId` at all ('none'), or every one that does has a
 * signing account known to be below the funding floor ('all-underfunded').
 * 'some-funded' means neither explains it. For the refusal copy only — naming
 * the wrong cause sends the user to the wrong fix.
 */
export function attestedServingFunding(
  modelId: string,
): 'none' | 'all-underfunded' | 'some-funded' {
  const attested = getCatalogSnapshot().filter(
    (r) => r.modelInfos.has(modelId) && isTeeAttested(teeBindingFor(r)),
  )
  if (attested.length === 0) return 'none'
  return attested.every(isRowSignerUnderfunded) ? 'all-underfunded' : 'some-funded'
}

// Affordability predicate mirrored for the non-React Auto failover cascade so it
// stays in agreement with the resolver (sync-active-binding): at $0 USDC Auto
// only cascades among free models. Null = unknown (treat everything affordable).
// The second argument carries the candidate row's advertised builtin tools, so
// the cascade prices the same tool-loop headroom / image budget the picker and
// the composer gate do (see chat/model-affordability.ts).
type AffordabilityPredicate = (
  info: ModelInfo | null | undefined,
  builtinTools?: readonly ZsBuiltinToolEntry[],
) => boolean

let affordabilitySnapshot: AffordabilityPredicate | null = null

export function setAffordabilitySnapshot(pred: AffordabilityPredicate | null): void {
  affordabilitySnapshot = pred
}

/** Build the `ActiveOperatorBinding` for one operator serving `modelId`. */
function bindingFor(row: CatalogRow, modelId: string): ActiveOperatorBinding {
  const info = row.modelInfos.get(modelId)
  return {
    operatorId: row.operator.id,
    nodeId: row.operator.nodeId,
    modelId,
    baseUrl: row.operator.baseUrl,
    contextWindow: info?.contextWindow ?? null,
    maxOutputTokens: info?.maxOutputTokens ?? null,
    outputModalities: info?.outputModalities ?? [],
    inputModalities: info?.inputModalities ?? [],
    imageRateMicroUsdc: info?.imageRateMicroUsdc ?? null,
    imageEditRateMicroUsdc: info?.imageEditRateMicroUsdc ?? null,
    servesImageGen: info?.servesImageGen ?? false,
    servesImageEdit: info?.servesImageEdit ?? false,
  }
}

/**
 * Orders an already price-ordered list through the SDK's orderCandidates (Go's
 * twin pinned by shared vectors): responsiveness bands with price order within a
 * band, then contradicted weights to the tail, then unusable nodes to the tail.
 * This adapter supplies each binding's inputs: the per-tab RTT store, the
 * catalog row's on-chain TTFT, tokens/sec and served models, the weights vote
 * over `rows`, and `isUsableRow`.
 *
 * The EXACT preferred node — the single `(operatorId, nodeId)` the
 * AFFINITY_PREFER pass placed first — leads the banding regardless of score.
 * That one node only, NOT the whole operator: a SIBLING node bands on its own
 * merits, so it can't jump ahead of a faster other-operator peer or pull the
 * operator's toolless node past a tool-capable competitor. This does not violate
 * `resolveDispatchCandidates`'s operator-level invariant — which node wins is
 * still recomputed each turn; we pin whichever node that recompute chose.
 *
 * It is NOT exempt from either demotion, unlike the proxy's tool-affinity pin,
 * which holds a KV cache and keeps its place through the backoff pass. This
 * pin is the user's CURRENT selection, a never-regress stickiness seed rather
 * than a session-correctness pin, because this client is stateless (full history
 * re-sent each turn, no previous_response_id; see the INVARIANT in
 * resolveDispatchCandidates). So a selected node that just failed or is marked
 * down yields to its peers, and one whose weights are contradicted loses its
 * place for the payer already bound to it, who is exactly who is paying for the
 * substituted model.
 *
 * A node with no signal at all lands in the MEDIAN band, neither promoted nor
 * buried. When NO node has signal, or `mode` is price, banding keeps the price
 * order and only the demotions move anything.
 */
function orderDispatchCandidates(
  list: ActiveOperatorBinding[],
  preferredKey: string | undefined,
  byNode: Map<string, CatalogRow>,
  rows: CatalogRow[],
  mode: RoutingSort,
): ActiveOperatorBinding[] {
  const contradicted = contradictedWeightsCheck(byNode, rows)
  return orderCandidates(
    list,
    (b): CandidateOrderInput => {
      const key = catalogRowKey(idToNumber(b.operatorId), idToNumber(b.nodeId))
      const row = byNode.get(key)
      return {
        rtt: targetLatencyStat(idToNumber(b.operatorId), idToNumber(b.nodeId)),
        ttftEwmaMs: row ? Number(row.operator.ttftEwmaMs ?? 0n) : 0,
        tokensPerSecEwma: row ? Number(row.operator.tokensPerSecEwma ?? 0n) : 0,
        catalog: row?.models.map((id) => row.modelInfos.get(id)?.outputModalities),
        pinned: preferredKey !== undefined && key === preferredKey,
        contradicted: contradicted(b),
        backedOff: !isUsableRow(b, byNode),
      }
    },
    mode,
  )
}

// A target is reachable when the catalog's live probe hasn't marked it down —
// 'ok' (confirmed) or 'probing' (a just-loaded row, treated as unknown-not-down
// so it doesn't lose its place while its first probe is in flight). An operator
// absent from the snapshot is likewise left in place (row === undefined).
function isReachableRow(b: ActiveOperatorBinding, byNode: Map<string, CatalogRow>): boolean {
  const row = byNode.get(catalogRowKey(idToNumber(b.operatorId), idToNumber(b.nodeId)))
  return row === undefined || row.reachability === 'ok' || row.reachability === 'probing'
}

// A target is "usable" (preferred tier) when the catalog hasn't marked it down
// AND it isn't in a dispatch-failure backoff window (target-backoff.ts). The
// backoff is a *direct* observation that THIS browser's last dispatch to the
// node failed — a stronger, exponentially-escalating signal than the catalog's
// (possibly relayed, possibly stale) probe verdict — so a node we just watched
// fail is demoted even while its catalog row still reads 'ok'/'probing'. Like
// the reachability verdict, the demotion is *never a drop*: a backed-off node
// stays at the tail as a last resort, and its window lapsing floats it back into
// the usable tier so real traffic re-probes it.
function isUsableRow(b: ActiveOperatorBinding, byNode: Map<string, CatalogRow>): boolean {
  return (
    isReachableRow(b, byNode) && !targetBackedOff(idToNumber(b.operatorId), idToNumber(b.nodeId))
  )
}

/**
 * Another operator serving this row's model that IS strictly attested, or
 * undefined when none is.
 *
 * The auto-mode cascade needs this because its `defaultOperator` comes from
 * the deliberately LAX display filter, so the default can be a node that is
 * merely between ephemeral keys while a sibling holds a current verdict.
 * Dropping the row there costs auto mode a fallback model for a reason that
 * has nothing to do with the model.
 *
 * Only `reachability === 'ok'` peers are considered. `servingOperators`
 * deliberately includes ineligible ones so the picker can say WHY a peer is
 * unavailable, and this is a dispatch path — 'probing' is excluded too, since
 * a peer being promoted here was not chosen by `selectTargets` and has no
 * ranking behind it. The order is the row's own, so the first hit is the
 * best-ranked attested peer rather than an arbitrary one.
 */
function attestedServingOperator(
  row: UniqueModelRow,
  byNode: Map<string, CatalogRow>,
): { row: CatalogRow; modelId: string } | undefined {
  for (const s of row.servingOperators) {
    if (s.reachability !== 'ok') continue
    const peer = byNode.get(catalogRowKey(idToNumber(s.operator.id), idToNumber(s.operator.nodeId)))
    if (!peer) continue
    if (!isTeeAttested(teeBindingFor(peer))) continue
    if (!peer.modelInfos.has(s.modelId)) continue
    return { row: peer, modelId: s.modelId }
  }
  return undefined
}

/**
 * Operators serving the SAME model as `selected` under a DIFFERENT wire id, one
 * price-ordered list per such spelling: the dispatch half of the picker's row
 * merge, gated on the same "Combine equivalent models" setting. The SDK's
 * `equivalentSpellingLists` takes the layered identity vote (digest, else
 * declared HF source, else frontier canonical) and re-runs `selectTargets` per
 * spelling; this binds each result under ITS OWN wire id, the id that operator
 * is reserved under (`reserve()` rejects a differing ticket model).
 *
 * The vote falls back to cached rows when no reachable server has an opinion,
 * which works here because TanStack Query retains an operator's last successful
 * `data` across a probe error, so a just-downed operator's own previously
 * verified identity is still in the catalog.
 */
function equivalentSpellingLists(
  selected: ActiveOperatorBinding,
  rows: CatalogRow[],
  byNode: Map<string, CatalogRow>,
  ops: SelectionOperator[],
  alreadyTried: ActiveOperatorBinding[],
  baseConstraints: Omit<Constraints, 'model' | 'affinity_policy'>,
): ActiveOperatorBinding[][] {
  return sdkEquivalentSpellingLists(
    selected.modelId,
    rows,
    (op) => byNode.get(catalogRowKey(op.id, op.node_id)),
    ops,
    alreadyTried.map((b) => ({ id: idToNumber(b.operatorId), node_id: idToNumber(b.nodeId) })),
    baseConstraints,
  ).map((list) => list.map(({ row, modelId }) => bindingFor(row, modelId)))
}

/**
 * A down or recently failed selection is tried after its reachable peers, so
 * the client stops paying a round trip to a node it knows is down.
 *
 * Sizing is relaxed (`input_tokens: 0`) because each attempt's own
 * context-window gate is authoritative; a candidate that can't fit just fails
 * its attempt. Must match the picker's sizing (see catalog.ts).
 *
 * `[selected]` when no usable snapshot rows remain, unless it is excluded or
 * under the TEE gate (below). `endpoint` picks `selectTargets`' eligibility
 * filter: image turns pass `ENDPOINT_IMAGES` / `ENDPOINT_IMAGE_EDITS` so peers
 * are pre-filtered to the matching image factor.
 */
export function resolveDispatchCandidates(
  selected: ActiveOperatorBinding,
  endpoint: string = ENDPOINT_RESPONSES,
  // When present, the turn was dispatched by the auto-mode router. After the
  // same-model peer list (and the cross-spelling tail) is built, extend the
  // candidates into the rest of the resolved route's capability family,
  // next-cheapest-first — so a busy single-seat operator can fall through to a
  // different model the user delegated the system to pick. Absent (manual
  // mode): the returned list is byte-identical to same-model-peers-only.
  autoModeRoute?: Route,
): ActiveOperatorBinding[] {
  // Hard-drop nodes proven to have handed a fraudulent settle group (see
  // excluded-nodes.ts) — a permanent, per-tab DROP, unlike the reachability /
  // backoff demote. Filtered up front, before catalogToSelectionOperators and the
  // never-regress affinity seed below, so an excluded node can't be resurrected by
  // the affinity pin.
  const rows = getCatalogSnapshot().filter(
    (r) => !isNodeExcluded(idToNumber(r.operator.id), idToNumber(r.operator.nodeId)),
  )
  // The `selected` binding bypasses the row filter above (it's the caller's
  // active pin, returned verbatim in the fallbacks below). But a node the user
  // was just talking to is the PRIMARY thing this exclusion must catch — the
  // active binding still points at it until the next catalog refresh (~30s),
  // and markNodeExcluded doesn't trigger a React recompute. So if the selection
  // itself is excluded, it must never be returned as a candidate.
  const selectedExcluded = isNodeExcluded(
    idToNumber(selected.operatorId),
    idToNumber(selected.nodeId),
  )
  // Nothing left in the catalog: return the selection only if it's still trusted;
  // an excluded selection with no healthy peer yields no candidate (the failover
  // loop's single-attempt fallback handles the orphaned-model case) rather than
  // routing back to the proven-malicious node.
  //
  // "Still trusted" now includes the attestation gate, which this early return
  // used to sit in front of. `selected` is an ActiveOperatorBinding and carries
  // no `tee` advertisement, so with no snapshot there is no binding to verify
  // and no verdict to read — under "attested nodes only" that is not a licence
  // to send, it is the definition of unattested. A cold tab therefore has no
  // candidate until the catalog mirrors, which is the cost of a fail-closed
  // gate and the whole reason someone turns it on.
  if (rows.length === 0) return selectedExcluded || effectiveRequireTee(selected) ? [] : [selected]

  // Hold staging nodes out of selection unless the user opted in (Model Routing
  // "allow staging"). Now expressed through the SHARED policy, identical to the
  // proxy (zs.allow_staging): project every row — staging included — and pass
  // `allow_staging` into the constraints so selectTargets' step 6b does the
  // exclusion. selectedIsStaging is still needed below: selectTargets drops the
  // staging node from the candidate list, but it does NOT filter the
  // caller-supplied `preferred`, and the never-regress guard must not re-add the
  // user's held-out selection.
  const allowStaging = getAllowStaging()
  const selectedIsStaging = rows.some(
    (r) =>
      r.operator.id === selected.operatorId &&
      r.operator.nodeId === selected.nodeId &&
      (r.operator.staging ?? 0) !== 0, // nonzero ⇒ staging (mirrors the Go side's != 0)
  )
  // The twin of selectedIsStaging for "attested nodes only", and it has to be
  // asked in the POSITIVE ("is it attested") rather than as a negation of a
  // catalog field: an unattested node and one whose row has fallen out of the
  // catalog are both "not attested", and the never-regress guard below must
  // refuse to resurrect either. `some` over an empty match therefore yields
  // false, which is the fail-closed answer.
  const selectedIsAttested = rows.some(
    (r) =>
      r.operator.id === selected.operatorId &&
      r.operator.nodeId === selected.nodeId &&
      isTeeAttested(teeBindingFor(r)),
  )
  // The signer-funding twin, asked in the NEGATIVE on purpose: unlike
  // attestation, an unknown balance is eligible, so only a node KNOWN to be
  // below the floor is refused. The shared step 6c drops it from the list, but
  // like staging it does not filter the caller-supplied seed, and the
  // never-regress guard below must not re-add it.
  const selectedIsUnderfunded = rows.some(
    (r) =>
      r.operator.id === selected.operatorId &&
      r.operator.nodeId === selected.nodeId &&
      isRowSignerUnderfunded(r),
  )

  const ops = catalogToSelectionOperators(rows)
  const byNode = catalogRowsByNode(rows)

  // In-loop image tools live only on the /v1/responses text path; budget them
  // there (gen + edit both from the single setting → OR-of-budgeted-tools, so
  // failover prefers the same image-tool-capable peers the picker chose). Image
  // routes (ENDPOINT_IMAGES/IMAGE_EDITS) use the dedicated serves_image_gen /
  // serves_image_edit filter instead, so leave their budgets at 0.
  const imgBudget = endpoint === ENDPOINT_RESPONSES ? getMaxImagesPerRequest() : 0
  // Caller routing preferences (Settings → Model Routing). Favorites flow through the
  // shared policy as only/order Constraints (so the picker and this path agree
  // on which operators are eligible); the sort preference is honoured app-side
  // in orderDispatchCandidates below. Read once so both selectTargets passes and
  // the post-pass + fallback guard see the same values.
  const favorites = getFavoriteOperators()
  const onlyFavorites = getOnlyFavorites()
  const favoriteRefs = favoriteOperatorRefs(favorites)
  const sort = getRoutingSort()
  // "Combine equivalent models" (default ON). Read here with the other routing
  // preferences because BOTH halves of this function need the same answer: the
  // same-model pooling below, and the Auto cascade's picker-view rebuild, which
  // must see the identical row set the picker does or the two disagree about
  // what "the next model" even is.
  const unifyEquivalent = getUnifyEquivalentModels()
  // "Attested nodes only". Read here with the other routing preferences and
  // threaded into the shared gate below, so this path and the picker apply the
  // identical constraint to the identical descriptors — the descriptor's
  // `tee_attested` is this browser's own verdict, never the node's claim (see
  // selection-adapter.ts).
  //
  // The global preference OR this selection's own pin — the badged picker row.
  // THIS ONE LOCAL ARMS FIVE GATES below (the shared constraint, the
  // never-regress prefer seed, the never-regress yield, the Auto cascade's row
  // rebuild, and the attested-peer swap), which is why the per-selection
  // constraint needed no new gate: it only needed this read to stop being
  // preference-only.
  const requireTee = effectiveRequireTee(selected)
  const baseConstraints = {
    model: selected.modelId,
    // Relaxed on BOTH axes, matching the picker's constraint shape exactly, and
    // both halves must stay that way: `lessByPrice` orders by expected COST, so
    // a sizing input is a pricing WEIGHT. Passing a real max_output here while
    // the picker passes 0 weights the output rate ~4x more, and on operators
    // whose rate cards cross the two rank the same pool in opposite orders —
    // committing the user to the operator dispatch itself considers dearer.
    //
    // Nothing is lost on eligibility: the per-attempt context gate in
    // runZsStream, against each candidate's OWN window, is authoritative.
    input_tokens: 0,
    max_output_tokens: 0,
    endpoint,
    require_tee: requireTee,
    allow_staging: allowStaging,
    requested_tools: null,
    image_tool_gen_budget: imgBudget,
    image_tool_edit_budget: imgBudget,
    ...favoriteSelectionConstraints(favoriteRefs, onlyFavorites),
  }

  // The picker pin is operator-level; the SDK seeds AFFINITY_PREFER with that
  // operator's TOP-ranked node for this request, and still floats it when the
  // first pass filtered it out, but never past staging or require_tee.
  //
  // INVARIANT — the pin stays keyed on OPERATOR id, recomputed every turn, not a
  // persisted node id, so a conversation may land on different nodes of one
  // operator across turns. Safe ONLY because the client is stateless: it
  // re-sends full history each turn (no previous_response_id / store:true), and
  // within a turn the binding is fixed across tool-loop rounds. Adding
  // server-side session continuation would make this have to pin the exact node,
  // the way the proxy's affinity does.
  const { result, preferred } = selectTargetsForOperator(
    ops,
    baseConstraints,
    idToNumber(selected.operatorId),
  )

  const exactId: ActiveOperatorBinding[] = []
  for (const op of result.operators) {
    const row = byNode.get(catalogRowKey(op.id, op.node_id))
    if (row) exactId.push(bindingFor(row, selected.modelId))
  }

  // Pin the EXACT node the prefer pass chose (recomputed above), not the whole
  // operator — so a sibling node of the selected operator bands on its own merits
  // instead of being dragged to the front (which would undo the image-tool
  // partition). Matches the proxy's (operatorId, nodeId) affinity pin.
  const preferredKey =
    preferred !== null ? catalogRowKey(preferred.id, preferred.node_id) : undefined

  // Pool in operators serving the SAME model under a different wire id (opt-out
  // via "Combine equivalent models"), each bound to ITS OWN id. They are MERGED
  // into the one candidate pool by price rather than appended as a tail, so the
  // Optimize-for preference applies across providers: `orderDispatchCandidates`
  // below sorts by price within a responsiveness band (and, under SORT_PRICE,
  // doesn't band at all), which a tail would permanently sit behind.
  // This is the dispatch half of the picker's merged row. It follows the same
  // evidence precedence but rechecks identity per operator, so it may be a
  // strict subset of the row's serving-operator summary during rollout.
  let bindings = exactId
  if (unifyEquivalent) {
    const equivalent = equivalentSpellingLists(
      selected,
      rows,
      byNode,
      ops,
      exactId,
      baseConstraints,
    )
    if (equivalent.length > 0) {
      // Lift the pinned binding out BEFORE merging, then put it back on top.
      // AFFINITY_PREFER parks the pin at the head of the exact-id list, which is
      // therefore not price-ordered; merging it as-is would let the pin block a
      // cheaper exact-id peer behind it. Removing it leaves every input list
      // purely price-ordered (what the merge assumes), and re-prepending keeps
      // the user's own pick first — the only thing holding that under SORT_PRICE,
      // where the banding is a no-op (under the others it keeps the pin first).
      const pinAt =
        preferredKey === undefined
          ? -1
          : exactId.findIndex(
              (b) => catalogRowKey(idToNumber(b.operatorId), idToNumber(b.nodeId)) === preferredKey,
            )
      const pinned = pinAt >= 0 ? exactId[pinAt] : undefined
      const exactRest =
        pinAt >= 0 ? [...exactId.slice(0, pinAt), ...exactId.slice(pinAt + 1)] : exactId
      // Price each candidate with the SHARED primitive, under this request's own
      // constraints and that candidate's own spelling — `requestCost` is what
      // `lessByPrice` ranks by inside each of the lists being merged, so the merge
      // and its inputs stay one comparator. An operator missing from `ops` (the
      // catalog moved under us) is unpriceable, not free: +Infinity sorts it last
      // rather than to the front.
      const opByKey = new Map(ops.map((o) => [catalogRowKey(o.id, o.node_id), o]))
      const costOf = (b: ActiveOperatorBinding): number => {
        const op = opByKey.get(catalogRowKey(idToNumber(b.operatorId), idToNumber(b.nodeId)))
        // affinity_policy is required by Constraints but inert here: requestCost
        // prices a request and never looks at the pin. baseConstraints leaves the
        // field out on purpose so each selectTargets caller has to state its own.
        return op
          ? requestCost(op, {
              ...baseConstraints,
              model: b.modelId,
              affinity_policy: AFFINITY_NONE,
            })
          : Infinity
      }
      // The exact-id list goes first so it wins a price tie.
      const merged = mergeOrderedByCost([exactRest, ...equivalent], costOf)
      bindings = pinned ? [pinned, ...merged] : merged
    }
  }

  // Unusable (`isUsableRow`) is *demoted, never dropped*: a 'failing' verdict
  // can be 30s stale or a relayed-probe false negative, and dropping it could
  // strand a model nobody else serves. Only known-bad demotes: 'probing' is
  // unknown, so a selection in its first probe window keeps its place.
  const ordered = orderDispatchCandidates(bindings, preferredKey, byNode, rows, sort)

  // Auto-mode route-family cascade: extend the candidate list past same-model
  // peers into the rest of the resolved route's capability family, each model
  // represented by its cheapest-eligible operator, in the SAME
  // `compareUniqueModelRows` order the resolver used for the first pick. So
  // "what Auto falls back to" and "what Auto would have picked had the first
  // choice not existed" are the same answer by construction. Manual mode skips
  // this entirely.
  //
  // The weights demerit above does NOT apply here and must not be bolted on:
  // reordering by digest trust would break that invariant, since the resolver
  // orders by `compareUniqueModelRows` alone. The cascade gets its trust
  // ordering one level down, in catalog.ts's default-operator walk.
  if (autoModeRoute != null) {
    // Every restriction the same-model path used has to be threaded through
    // here too, and the two that default to OFF are the dangerous ones because
    // omitting them compiles fine:
    //
    // - `unifyEquivalent` ships ON, so omitting it ranks UNMERGED rows against
    //   a picker ranking MERGED ones — a different defaultOperator per row and
    //   both spellings queued as separate entries, breaking the invariant above.
    // - `requireTee` omitted once ROUTED PAST A SAFETY GATE, because each entry is
    //   built from its row's `defaultOperator`. It no longer does: the strict
    //   per-binding gate below catches that, and a test proves it (remove the gate
    //   and the mid-rotation cases fail; omit this argument and they pass). What
    //   this argument still owns is PRICE and AVAILABILITY, which is why it stays.
    //   Price: `defaultOperator` / `defaultModelInfo` come from whatever set is
    //   passed here and feed `compareUniqueModelRows`, `affordablePred` and the
    //   free/paid split — so the unfiltered set orders the cascade by an
    //   unattested node's rate card and then dispatches to a dearer attested one.
    //   Availability: the row filter is the LAX predicate with no reachability
    //   condition, while `attestedServingOperator` below is strict AND demands
    //   `reachability === 'ok'` — so a model whose only attested server is
    //   momentarily unreachable survives this filter and would be dropped without
    //   it.
    const preferImageTools = imgBudget > 0
    const familyEligible = uniqueModelsFromCatalog(
      rows,
      preferImageTools,
      favoriteRefs,
      onlyFavorites,
      allowStaging,
      unifyEquivalent,
      requireTee,
    ).filter((r) => rowMatchesRouteFamily(r, autoModeRoute))
    // Ranked by the same rules the resolver (representative-model.ts) picks by,
    // so the cascade can't hand back the free model the resolver just excluded,
    // nor a paid pick to a $0 trial user. A null affordability snapshot means no
    // predicate has been published yet, and every row then counts as affordable.
    const affordablePred = affordabilitySnapshot
    const mirror = getAutoModeMirror()
    const { isFree } = mirror
    const familyRows = rankFamilyCandidates(
      familyEligible,
      {
        isAffordable: affordablePred
          ? (r) => affordablePred(r.defaultModelInfo, r.defaultBuiltinTools)
          : undefined,
        isFree: isFree ? (r) => isFree(r.defaultModelInfo) : undefined,
        balance: familyBalance(mirror),
      },
      preferImageTools,
    )

    // Dedupe against everything already queued — the exact-id set (which
    // includes selected.modelId) plus any cross-spelling tail entries — so we
    // only append the *remaining* unique models. Keying on modelId is the right
    // "remaining unique models" grain; a family model already reached via cross-
    // spelling keeps its more-specific digest-matched operator.
    const seenModelIds = new Set(ordered.map((b) => b.modelId))
    for (const row of familyRows) {
      if (seenModelIds.has(row.modelId)) continue
      const catRow = byNode.get(
        catalogRowKey(idToNumber(row.defaultOperator.id), idToNumber(row.defaultOperator.nodeId)),
      )
      if (!catRow) continue // defensive: defaultOperator is always in the full byNode
      // The STRICT gate, on top of the row filter above: this path sends a
      // prompt, so it asks the dispatch question rather than the display one.
      //
      // But of the MODEL, not of one operator. Dropping the whole row when its
      // `defaultOperator` failed discarded models another operator was serving
      // under a current attested verdict — the default having been picked by
      // the lax display filter. The gate narrows WHERE a prompt may go; it must
      // not shrink what auto mode can fall back to.
      let dispatchRow = catRow
      let wireModelId = row.modelId
      if (requireTee && !isTeeAttested(teeBindingFor(dispatchRow))) {
        const alt = attestedServingOperator(row, byNode)
        if (!alt) continue
        dispatchRow = alt.row
        // THIS operator's own spelling of the model — its reserve id.
        // `reserve()` hard-fails when `ticket.model !== expected.model`, so a
        // merged row's peer must not be sent the row's id.
        wireModelId = alt.modelId
      }
      seenModelIds.add(row.modelId)
      // Rebuild off the live row (like the same-model path) so the candidate
      // carries the fresher catalog ephemeral, not the UniqueModelRow copy.
      ordered.push(bindingFor(dispatchRow, wireModelId))
    }
  }

  // Never regress below today's single attempt: the SDK prepends the selected
  // pick when `ordered` lacks it entirely (e.g. an incompatible version on the
  // selected op the user committed before churn), matching operatorId AND
  // modelId so a cross-spelling entry can't stand in for it. Unless one of the
  // user's own restrictions holds it out, since re-adding it would route around
  // that restriction; the list then goes back as is, possibly empty (the
  // failover loop's single-attempt fallback and the favorites-aware picker
  // recovery in useSelectedModel handle the orphaned-model case):
  const heldOut =
    // "only favorites", when the selection isn't one;
    (onlyFavorites && favoriteRefs.length > 0 && !favorites.has(selected.operatorId)) ||
    // a staging node the toggle holds out;
    (!allowStaging && selectedIsStaging) ||
    // "attested nodes only", the second of the two places the never-regress
    // guarantee yields to it (the seed is the first). Missing either one would
    // send the prompt to the user's OWN previously-selected unattested node,
    // precisely the one a payer who just turned this on wants re-examined;
    (requireTee && !selectedIsAttested) ||
    // a node proven to have handed a fraudulent settle group, the one that
    // just defrauded them;
    selectedExcluded ||
    // or a node whose signing account can't pay the fees of the group it would
    // sign, where re-adding it only moves the failure to open-submit time.
    selectedIsUnderfunded
  return withSelectedCandidate(
    ordered,
    selected,
    (b) => b.operatorId === selected.operatorId && b.modelId === selected.modelId,
    heldOut,
  )
}
