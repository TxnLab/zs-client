/**
 * The catalog's rows, read off a discovery snapshot: one per node, in the
 * shapes the picker, the selection adapter and the spend previews already take.
 * Pure, so a test can build rows from SDK operators without running discovery.
 */

import type { ModelCapacity, Operator } from '@txnlab/zerosignal'
import type { Reachability } from '@txnlab/zerosignal/catalog'

import type { RoutableNode } from '../algorand/operators.ts'
import type {
  ZsBuiltinToolEntry,
  ModelCoordinates,
  ModelInfo,
  ModelReasoning,
} from '../stream/operator-details.ts'
import { protoVersionCompatible } from '../stream/proto-version.ts'
import type { CatalogRow } from './catalog.ts'
import { DISCOVERY_SETTINGS } from './discovery.ts'
import { operatorUrlAllowed } from './host-guard.ts'
import { catalogRowKey } from './selection-adapter.ts'

const EMPTY_TOOLS: ZsBuiltinToolEntry[] = []
Object.freeze(EMPTY_TOOLS)

/** The node as the chat path addresses it. */
export function routableNodeOf(op: Operator): RoutableNode {
  return {
    id: BigInt(op.id),
    nodeId: BigInt(op.nodeId),
    ownerAddr: op.ownerAddr,
    signingAddr: op.signingAddr,
    signingPubKey: op.ticketSigningKey,
    nfdAppId: BigInt(op.nfdAppId ?? 0),
    baseUrl: op.baseUrl,
    ttftEwmaMs: BigInt(Math.trunc(op.metrics.latencyEwmaMs)),
    tokensPerSecEwma: BigInt(Math.trunc(op.metrics.tokensPerSecEwma)),
    staging: op.staging ? 1 : 0,
  }
}

/**
 * The node's verdict as the picker shows it, by the rule the registry routes
 * on, less the staging and signer-funding terms, which the picker applies as
 * filters of its own. That rule is the SDK's `advertisable` (Go's
 * `advertisableAt`), which the SDK does not export, so the `ok` term here
 * mirrors it; the tests pin the carry-window edge.
 *
 * A node is `ok` while this cycle reached it or, unreached, while its last
 * answer is inside the carry window, so a reload offers what the saved catalog
 * carries before the first cycle lands, as the registry routes on it. A node
 * that has answered speaks our wire major or reads `incompatible`, an answer
 * with no version included, as the registry refuses one; a node that never has
 * is `probing` until first tried this page load (`triedAt`) and `failing`
 * after. A cycle without a relay to probe through is not told apart from a
 * down node: neither is evidence the node is up.
 */
export function reachabilityOf(
  op: Operator,
  nowMs: number,
  triedAt: number | undefined = op.lastRefreshAt,
): Reachability {
  if (op.reachableAsOf !== undefined && !protoVersionCompatible(op.protoVersion)) {
    return 'incompatible'
  }
  const carried =
    op.reachableAsOf !== undefined && nowMs - op.reachableAsOf < DISCOVERY_SETTINGS.maxCarryAge
  if (op.probed === true ? op.reachable : carried) return 'ok'
  return triedAt === undefined ? 'probing' : 'failing'
}

/**
 * When, after `nowMs`, the next carried node's answer leaves the carry window,
 * so rows built from these operators at `nowMs` stop being current:
 * `reachabilityOf` reads it as `failing` from then on. Infinity when none
 * will. The registry publishes nothing while its chain read fails, so the rows
 * must age on their own, as the registry's routing does.
 */
export function carryLapsesAt(operators: readonly Operator[], nowMs: number): number {
  let at = Infinity
  for (const op of operators) {
    if (op.probed === true || op.reachableAsOf === undefined) continue
    const lapse = op.reachableAsOf + DISCOVERY_SETTINGS.maxCarryAge
    if (lapse > nowMs) at = Math.min(at, lapse)
  }
  return at
}

const positive = (v: number | undefined) => (v !== undefined && v > 0 ? v : undefined)
const nonEmpty = (v: string) => (v !== '' ? v : undefined)

/**
 * One model as the client's readers take it. The SDK keeps an absent number as
 * 0 and an absent string as '', so both read back as undeclared here, which is
 * how this app's readers have always told "not advertised" apart. The
 * operator-level fields ride on every model, since the reserve previews and the
 * price gate receive a ModelInfo, not the node.
 *
 * Not carried: the weights-provenance fields only the per-model drill-in
 * returns, which the detail panel overlays itself.
 */
export function modelInfoOf(cap: ModelCapacity | undefined, op: Operator): ModelInfo {
  const info: ModelInfo = {
    inputModalities: cap?.inputModalities ?? [],
    outputModalities: cap?.outputModalities ?? [],
  }
  const set = <K extends keyof ModelInfo>(k: K, v: ModelInfo[K] | undefined) => {
    if (v !== undefined) info[k] = v
  }
  if (cap !== undefined) {
    info.inputUsdPer1m = cap.inputUsdPer1m
    info.outputUsdPer1m = cap.outputUsdPer1m
    set('contextWindow', positive(cap.contextWindow))
    set('maxOutputTokens', positive(cap.maxOutputTokens))
    set('cacheReadUsdPer1m', cap.cacheReadUsdPer1m)
    if (cap.longContextThresholdTokens > 0) {
      info.longContextThresholdTokens = cap.longContextThresholdTokens
      set('longContextInputUsdPer1m', cap.longContextInputUsdPer1m)
      set('longContextOutputUsdPer1m', cap.longContextOutputUsdPer1m)
      set('longContextCacheReadUsdPer1m', cap.longContextCacheReadUsdPer1m)
    }
    set('imageRateMicroUsdc', positive(cap.imageRateMicroUsdc))
    set('imageEditRateMicroUsdc', positive(cap.imageEditRateMicroUsdc))
    if (cap.advertisesImageGen) info.servesImageGen = true
    if (cap.advertisesImageEdit) info.servesImageEdit = true
    set('imageToolRateMicroUsdc', positive(cap.imageToolRateMicroUsdc))
    set('imageEditToolRateMicroUsdc', positive(cap.imageEditToolRateMicroUsdc))
    set('imageToolBaseMicroUsdc', positive(cap.imageToolBaseMicroUsdc))
    set('imageEditToolBaseMicroUsdc', positive(cap.imageEditToolBaseMicroUsdc))
    set('imageDefaultMicroUsdc', positive(cap.imageDefaultMicroUsdc))
    set('imageEditDefaultMicroUsdc', positive(cap.imageEditDefaultMicroUsdc))
    set('imageCapMicroUsdc', positive(cap.imageCapMicroUsdc))
    set('imageEditCapMicroUsdc', positive(cap.imageEditCapMicroUsdc))
    set('toolCallRatesMicroUsdc', cap.toolCallRatesMicroUsdc)
    set('vendorToolCatchAllMicroUsdc', positive(cap.vendorToolCatchAllMicroUsdc))
    set('vendorToolCallCap', positive(cap.vendorToolCallCap))
    set('vendorToolTokensPerCall', positive(cap.vendorToolTokensPerCall))
    if (cap.reasoning !== undefined) {
      const r: ModelReasoning = { supported: cap.reasoning.supported }
      if (cap.reasoning.allowed_efforts !== undefined)
        r.allowedEfforts = cap.reasoning.allowed_efforts
      if (cap.reasoning.default_effort !== undefined) r.defaultEffort = cap.reasoning.default_effort
      info.reasoning = r
    }
    set('toolUse', cap.toolUse)
    set('tags', cap.tags)
    if (cap.coordinates !== undefined) {
      const c = cap.coordinates
      const coords: ModelCoordinates = {
        family: c.family,
        quantization: c.quantization,
        variant: c.variant,
        parameters: positive(c.parameters),
        activeParameters: positive(c.active_parameters),
      }
      if (Object.values(coords).some((v) => v !== undefined)) info.coordinates = coords
    }
    set('source', nonEmpty(cap.source))
    set('canonicalId', nonEmpty(cap.canonicalId))
    set('retention', nonEmpty(cap.retention))
    set('weightsDigest', nonEmpty(cap.weightsDigest))
    if (cap.weightsUnverifiable) info.weightsUnverifiable = true
  }
  if (op.minChargeOutputTokens > 0 || op.minChargeMicroUsdc > 0) {
    info.minChargeOutputTokens = op.minChargeOutputTokens
    info.minChargeMicroUsdc = op.minChargeMicroUsdc
  }
  set('maxToolIterations', positive(op.maxToolIters))
  set('toolHeadroomPerIteration', positive(op.toolHeadroomPerIteration))
  set('protoVersion', nonEmpty(op.protoVersion))
  return info
}

/**
 * One node's row. `triedAt` is when this page load last tried the node, which
 * outlives the cycle: the registry stamps `lastRefreshAt` only on the nodes a
 * cycle tried, so a node a later cycle skips (outside the probe budget, or cut
 * off by the deadline) would otherwise read as never tried again.
 */
export function catalogRowOf(
  op: Operator,
  nowMs: number,
  triedAt: number | undefined = op.lastRefreshAt,
): CatalogRow {
  const modelInfos = new Map<string, ModelInfo>()
  for (const id of op.models) modelInfos.set(id, modelInfoOf(op.modelCapacities[id], op))
  // The registry sets the recipient only once it verified against the chain's
  // key, and drops it with the probe that brought it.
  const sealable = op.ephemeralRecipient !== undefined && op.ephemeralExpiry > 0
  return {
    operator: routableNodeOf(op),
    models: [...op.models],
    modelInfos,
    builtinTools:
      op.builtinTools.length === 0 ? EMPTY_TOOLS : op.builtinTools.map((t) => ({ type: t.type })),
    reachability: reachabilityOf(op, nowMs, triedAt),
    ...(op.protoVersion !== '' && { protoVersion: op.protoVersion }),
    // The verdict rides with the recipient it was reached against, or not at
    // all. The SDK still verifies a node whose ephemeral it could not take
    // (expired near a rotation, or absent), against no key, which fails the
    // key binding; that says nothing about the node's evidence, and shown as a
    // refusal it would end the display grace of an honest attested node.
    ...(sealable && {
      ephemeralRecipient: op.ephemeralRecipient,
      ephemeralExpiry: op.ephemeralExpiry,
      ephemeralIssuedAt: op.ephemeralIssuedAt,
      ...(op.tee !== undefined && { tee: op.tee }),
    }),
    ...(op.signerSpendableMicroAlgos !== undefined && {
      signerSpendableMicroAlgos: op.signerSpendableMicroAlgos,
    }),
    ...(triedAt !== undefined && { lastResolvedAt: triedAt }),
    ...(op.reachableAsOf !== undefined && { reachableAsOf: op.reachableAsOf }),
  }
}

const blockedLogged = new Set<string>()

/**
 * Every node's row, in the snapshot's order, less any node whose base URL the
 * localhost/SSRF guard refuses. The SDK's fetch refuses to dial one as well, so
 * it could only ever read as down; dropping it here keeps it out of the picker,
 * the dispatch set and the relay pool, as the guard always has.
 *
 * `tried` is when this page load last tried each node, keyed by
 * `catalogRowKey`; this call records the snapshot's tries into it. The catalog
 * passes one map for the page; the default forgets across calls.
 */
export function catalogRowsOf(
  operators: readonly Operator[],
  nowMs: number,
  tried: Map<string, number> = new Map(),
): CatalogRow[] {
  const rows: CatalogRow[] = []
  for (const op of operators) {
    if (!operatorUrlAllowed(op.baseUrl)) {
      // Once per URL: the rows rebuild every cycle. This is the one drop the
      // proxy and TUI don't make, so it explains a client-only shorter list.
      if (!blockedLogged.has(op.baseUrl)) {
        blockedLogged.add(op.baseUrl)
        console.info(
          `[zs/catalog] skip node ${op.id}/${op.nodeId}: base_url ${op.baseUrl} blocked by the localhost/SSRF guard — set VITE_ZS_ALLOW_LOCALHOST=1 for a localnet fleet`,
        )
      }
      continue
    }
    const key = catalogRowKey(op.id, op.nodeId)
    if (op.lastRefreshAt !== undefined) tried.set(key, op.lastRefreshAt)
    rows.push(catalogRowOf(op, nowMs, tried.get(key)))
  }
  return rows
}
