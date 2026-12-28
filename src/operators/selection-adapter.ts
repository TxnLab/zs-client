/**
 * Adapter: client `CatalogRow` → shared `selection.Operator`.
 *
 * The shared selection primitive (`@txnlab/zs-proto/selection`, the TS
 * mirror of `proto/go/selection`) is the single source of truth for
 * operator/model eligibility and ordering, so the proxy and this client pick
 * identically. This module is the one boundary that projects the client's
 * catalog representation onto that descriptor — and the only place the
 * on-chain `bigint` operator id is narrowed to the `number` the shared
 * `Operator` uses (on-chain ids are a small monotonic counter, well within
 * `Number.MAX_SAFE_INTEGER`).
 *
 * Mirror of `proto/go/zs/operator.go::Selection()`.
 */

import {
  signerSpendableBelowFloor,
  type ModelCapacity,
  type Operator as SelectionOperator,
} from '@txnlab/zs-proto/selection'
import { bootstrapProtoVersion } from '@txnlab/zs-proto/wire'

import type { CatalogRow } from './catalog.ts'
import {
  isTeeAttested,
  isTeeAttestedOrRechecking,
  teeBindingFor,
  teeNodeRefFor,
} from './tee-attestation.ts'
import { servesImageEdit, servesImageGen } from '../stream/operator-details.ts'
import { idToNumber } from './ids.ts'

/** Re-exported from its leaf module so this stays its canonical import site —
 *  `tee-attestation.ts` needs it too, and importing it from here would close a
 *  cycle. See ids.ts. */
export { idToNumber }

/**
 * Project one `CatalogRow` onto the shared `selection.Operator` descriptor.
 *
 * - `reachable` collapses the client's 4-state reachability enum: only `'ok'`
 *   (probe resolved AND wire-compatible) counts as reachable. `'incompatible'`
 *   is reachable-but-unspeakable, so it must NOT seed the "empty model list ⇒
 *   serves everything" wildcard in `servesModel`, and `selectTargets`' own
 *   `ProtoVersionCompatible` step drops it anyway. `'probing'`/`'failing'`
 *   are not reachable.
 * - `tee_attested` is THIS BROWSER'S OWN VERDICT, never the node's claim. It is
 *   true only when `tee-attestation.ts` reached `teeMeasurementChecked`
 *   for the node's CURRENT binding — real Intel TDX silicon, a production dstack
 *   guest image, and a compose document matching a `zs-node` release we
 *   published, all bound to the ephemeral recipient this client would actually
 *   seal to. The node's advertised `tee.mode` and its `retention: tee_attested`
 *   are not consulted: both are node-authored strings, and routing on either
 *   would let an operator elect themselves into the attested set by editing a
 *   config file. Fail-closed in every other state, including the seconds after
 *   an ephemeral rotation when the previous verdict has stopped applying — see
 *   `isTeeAttested`.
 * - `staging` projects the node's on-chain `NodeRecord.staging` flag (nonzero ⇒
 *   staging, matching the Go side's `!= 0`). `selectTargets` drops staging nodes
 *   unless the caller passes `allow_staging` (step 6b), so EVERY `selectTargets`
 *   call site must thread the user's allow-staging preference into its
 *   constraints — otherwise the default (`allow_staging` absent ⇒ false) silently
 *   excludes staging even when the toggle is on. See dispatch-candidates.ts /
 *   catalog.ts (the picker).
 * - `signer_spendable_microalgos` projects the node signing account's
 *   spendable ALGO as the registry's signer-balance pass read it. ABSENT when never
 *   read — never defaulted to 0, which the shared gate reads as broke. There is
 *   no opt-in constraint to thread: step 6c is unconditional.
 * - Per-model rate fields (`input_usd_per_1m` / `output_usd_per_1m`), the
 *   dedicated-route image rates (`image_rate_micro_usdc` /
 *   `image_edit_rate_micro_usdc`), and the in-loop image-tool eligibility flags
 *   (`offers_image_gen_tool` / `offers_image_edit_tool`) ARE projected now:
 *   `selectTargets` price-sorts on the rates and prefers image-tool-capable
 *   operators, so the picker and failover order operators identically to the
 *   proxy. `0` is the "undeclared" sentinel on the TOKEN rate fields (sorts
 *   last); on the image rates `0` means free and sorts FIRST — see
 *   proto/go/selection.
 */
export function catalogRowToSelectionOperator(row: CatalogRow): SelectionOperator {
  const model_capacities: Record<string, ModelCapacity> = {}
  for (const [modelId, info] of row.modelInfos) {
    // selectTargets gates the dedicated image endpoints on the serves_image_gen
    // / serves_image_edit flags and ORDERS them by the projected image rates (an
    // image model's token rates are 0, so the token sort can't rank them). The
    // real per-image sizing still reads the rate off the binding. Mirrors the
    // proxy's Selection() projection.
    model_capacities[modelId] = {
      context_window: info.contextWindow ?? 0,
      max_output_tokens: info.maxOutputTokens ?? 0,
      serves_image_gen: servesImageGen(info),
      serves_image_edit: servesImageEdit(info),
      offers_image_gen_tool: (info.imageToolRateMicroUsdc ?? 0) > 0,
      offers_image_edit_tool: (info.imageEditToolRateMicroUsdc ?? 0) > 0,
      input_usd_per_1m: info.inputUsdPer1m ?? 0,
      output_usd_per_1m: info.outputUsdPer1m ?? 0,
      image_rate_micro_usdc: info.imageRateMicroUsdc ?? 0,
      image_edit_rate_micro_usdc: info.imageEditRateMicroUsdc ?? 0,
    }
  }
  return {
    id: idToNumber(row.operator.id),
    node_id: idToNumber(row.operator.nodeId),
    owner_addr: row.operator.ownerAddr,
    base_url: row.operator.baseUrl,
    proto_version: row.protoVersion ?? '',
    reachable: row.reachability === 'ok',
    tee_attested: isTeeAttested(teeBindingFor(row)),
    staging: (row.operator.staging ?? 0) !== 0, // nonzero ⇒ staging (mirrors Go's != 0)
    signer_spendable_microalgos: row.signerSpendableMicroAlgos,
    models: row.models,
    model_capacities,
    builtin_tools: row.builtinTools.map((t) => t.type),
  }
}

/** Project a `CatalogRow[]` onto `selection.Operator[]`, order preserved. */
export function catalogToSelectionOperators(rows: CatalogRow[]): SelectionOperator[] {
  return rows.map(catalogRowToSelectionOperator)
}

/**
 * Drop staging nodes from a candidate `CatalogRow[]` unless the caller opts in.
 *
 * A node whose on-chain `NodeRecord.staging` flag is set (`row.operator.staging`
 * nonzero) is held out of production target selection. `staging` is
 * optional/absent ⇒ production; any nonzero value is staging, matching the Go
 * side's `node.Staging != 0` (proxy fetcher.go) and the `catalogRowToSelectionOperator`
 * projection — the contract only writes 0/1 today, but both sides normalize the
 * same way so a future widening of the field can't make them disagree.
 *
 * This is for the PICKER, the relay pool (sync-active-binding.tsx) and the
 * "still probing" question (catalog.ts), not target eligibility: the shared
 * `selection.Constraints.allow_staging` gate (step 6b) is now what excludes
 * staging from the dispatch/failover order (see dispatch-candidates.ts), exactly
 * like the proxy. The picker keeps this row-level filter because its
 * `servingOperators` summary is a user-CLICKABLE list (model-detail.tsx
 * `onPickOperator`): a reachable staging node left in it would be selectable but
 * then refused by the dispatch never-regress guard, so a held-out staging node
 * must not appear in the picker at all. When `allowStaging` is on it keeps every
 * row (and the picker's own `selectTargets` is passed `allow_staging: true`).
 *
 * Callers read `allowStaging` from getAllowStaging()/useAllowStaging()
 * (operators/routing-prefs.ts).
 */
export function filterStaging(rows: CatalogRow[], allowStaging: boolean): CatalogRow[] {
  if (allowStaging) return rows
  return rows.filter((row) => (row.operator.staging ?? 0) === 0)
}

/**
 * Drop nodes this browser has not attested, when the user asked for attested
 * nodes only.
 *
 * The picker twin of `filterStaging`, and it exists for the identical reason:
 * the shared `selection.Constraints.require_tee` gate (which every
 * `selectTargets` call site threads) is what decides ROUTING eligibility, but
 * the picker's `servingOperators` summary is a user-CLICKABLE list, so a node
 * the gate will refuse must not be offered there. Without this, turning the
 * preference on would leave unattested operators selectable and then have
 * dispatch refuse them.
 *
 * **It asks `isTeeAttestedOrRechecking` about the NODE, not `isTeeAttested`
 * about the binding, and the difference is a bug report — twice.** A node
 * rotates its signed ephemeral every 20 minutes, and a row can lose its
 * recipient (an expired key, a cycle that did not reach the node) while its
 * verdict still says attested: no binding — and, on the first attempt at this
 * fix, which passed `teeBindingFor(row)`, no row either, because an absent
 * binding answered the same as an unattested one. Rendering a row sends no prompt, so the display
 * filter keeps a node that has attested recently and is between keys, bounded
 * by `DISPLAY_GRACE_MS`. The ROUTING gate (`catalogRowToSelectionOperator` →
 * `tee_attested`) stays strictly per-binding, so that row is visible but not
 * dispatchable until the new verdict lands, and any verdict that comes back
 * non-attested drops it at once.
 *
 * Callers pass `requireTee` in; they do not all compute it the same way, and the
 * difference is deliberate. A dispatch caller passes `effectiveRequireTee(...)` —
 * the global preference OR this selection's own pin — while the picker's
 * whole-list filter passes `getRequireTee()` alone, because ORing one model's pin
 * into the list would restrict every OTHER model's rows too. See
 * operators/routing-prefs.ts.
 */
export function filterAttested(rows: CatalogRow[], requireTee: boolean): CatalogRow[] {
  if (!requireTee) return rows
  return rows.filter((row) => isTeeAttestedOrRechecking(teeNodeRefFor(row), teeBindingFor(row)))
}

/** Is this node's signing account KNOWN to be below the routing floor? A
 *  never-read balance answers false. The row-level form of the shared
 *  `signerUnderfunded`, so the picker filter and dispatch guards can't drift
 *  from step 6c. */
export function isRowSignerUnderfunded(row: CatalogRow): boolean {
  return signerSpendableBelowFloor(row.signerSpendableMicroAlgos)
}

/**
 * Drop nodes whose signing account is known to be below the 5 ALGO spendable
 * floor.
 *
 * The picker twin of the shared step-6c gate, for the same reason as
 * `filterStaging`: the picker's `servingOperators` summary is user-clickable, so
 * a node dispatch will refuse must not be offered there, and a model served only
 * by such nodes must leave the list. Unconditional — unlike staging and TEE
 * there is no preference that opts back in, since a node that can't pay the
 * fees of the group it would sign can't serve the request at all.
 */
export function filterSignerFunded(rows: CatalogRow[]): CatalogRow[] {
  return rows.filter((row) => !isRowSignerUnderfunded(row))
}

/**
 * Build the **relay candidate pool** from the catalog. Identical to
 * `catalogToSelectionOperators` except it OPTIMISTICALLY seeds an empty
 * `proto_version` with `bootstrapProtoVersion()`.
 *
 * Why seed at all: privacy mode presupposes an all-relay-capable fleet (the
 * post-`proto_version`-bump precondition). Without the seed, discovery probes
 * deadlock at cold start — relay selection needs each candidate's
 * `proto_version`, which is learned only from a `/v1/zs/details` probe,
 * which is itself relayed through a candidate whose version isn't known yet.
 * Seeding unprobed operators (`proto_version === ''`) as relay-capable breaks
 * the cycle; a peer that turns out to be pre-relay simply 404s the forward and
 * that probe retries next cycle through a different (rotated) relay. Mirror of
 * the proxy's optimistic version seed (OPTION-A "Privacy-mode bootstrap").
 *
 * Why `bootstrapProtoVersion()` and NOT `PROTO_VERSION`: the seed is this
 * build's MAJOR with minor ZERO. Same major keeps the peer relay-ELIGIBLE
 * exactly as before (selection filters on major equality), while minor 0 keeps
 * it from claiming any minor-gated CAPABILITY it has never demonstrated.
 * Seeding the full version is a live trap — at 9.1 every never-probed relay
 * would read as RELAY_HOP_HEADER-capable, and its first code-less 5xx would be
 * charged to it for omitting a header nobody had established it could set. It
 * bites harder here than on the proxy: this pool feeds `resolveRelayDecision`
 * for DISPATCH, not just discovery.
 *
 * `selectRelay` still *prefers* known-reachable relays, so in steady state a
 * real probed peer wins over a seeded-but-unprobed one — the seed only changes
 * the cold-start pick.
 *
 * Deliberately NOT signer-funding-filtered: a relay forwards bytes and signs
 * nothing, so a node too broke to be a target is still a valid hop (the shared
 * relay policy ignores the field too).
 */
export function catalogToRelayPool(rows: CatalogRow[]): SelectionOperator[] {
  return rows.map((row) => {
    const op = catalogRowToSelectionOperator(row)
    if (op.proto_version === '') op.proto_version = bootstrapProtoVersion()
    return op
  })
}

/**
 * The map-back key for recovering a `CatalogRow` from a selected
 * `selection.Operator`: the (operator id, node id) pair, NOT id alone. Under
 * the operator/node split an operator runs many nodes (one CatalogRow each,
 * sharing operator id, distinct node id), so keying by operator id would
 * collapse them to whichever was inserted last — stranding every other node.
 * Mirror of the proxy's `nodeKey` in pickCandidates.
 */
export function catalogRowKey(id: number, nodeId: number): string {
  return `${id}:${nodeId}`
}

/**
 * Build a lookup from the (operator id, node id) pair back to the source
 * `CatalogRow`, so callers can recover the full client record (addresses, age
 * recipient, `modelInfos`) after the shared primitive returns an ordered
 * `selection.Operator[]`. Every node stays independently recoverable.
 */
export function catalogRowsByNode(rows: CatalogRow[]): Map<string, CatalogRow> {
  const byNode = new Map<string, CatalogRow>()
  for (const row of rows) {
    byNode.set(catalogRowKey(idToNumber(row.operator.id), idToNumber(row.operator.nodeId)), row)
  }
  return byNode
}
