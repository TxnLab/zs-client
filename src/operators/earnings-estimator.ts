// Operator earnings estimator — the pure math behind /dev/calculator.
//
// Everything here is a *projection* in float USD, deliberately separate from
// the settlement-path money math (`src/algorand/settlement-fee.ts`, bigint
// microUSDC): these figures multiply user-supplied what-if assumptions, so
// float precision is appropriate and nothing computed here is ever charged
// on chain.
//
// The earnings model mirrors the additive-fee settlement flow (see
// `src/chat/cost-summary.ts::computeRateSplit`): the rate an operator
// advertises in /v1/zs/details is its NET take — at settle the operator
// receives 100% of `amountCharged` while the payer pays the protocol fee
// (feeBps) on top, straight to the treasury. Projected operator revenue is
// therefore advertised-rate × volume with no split to subtract; feeBps only
// matters as payer-price context (a higher fee makes the same advertised
// rate cost payers more, which affects demand, not the operator's cut).

import { NODE_STATUS_ACTIVE, SECONDS_PER_DAY } from './analytics'
import type { NodeContractEntry } from '../algorand/operator-records'
import type { ModelInfo } from '../stream/operator-details'

export const HOURS_PER_DAY = 24
// "Month" matches the contract's 30-slot revenue ring (REVENUE_BUCKET_COUNT),
// so a projection lines up with the dashboard's 30d windows.
export const DAYS_PER_MONTH = 30

export interface EarningsInputs {
  /** Advertised input-token rate, USD per 1M tokens (operator-net). */
  inputUsdPer1m: number
  /** Advertised output-token rate, USD per 1M tokens (operator-net). */
  outputUsdPer1m: number
  /** Sustained decode throughput while busy, output tokens/sec. */
  tokensPerSec: number
  /** Fraction of each 24h day the node spends actively decoding, 0..1. */
  utilization: number
  /** Input (prefill) tokens billed per output token generated. */
  inputTokensPerOutput: number
  /** Share of billed input tokens that are cache reads (prefix-cache hits),
   *  0..1. Chat re-sends a mostly-unchanged conversation each turn and agent
   *  loops re-read the same context each step, so real workloads run high.
   *  Defaults to 0 (every input token billed at the full input rate). */
  cachedShareOfInput?: number
  /** Advertised cache-read rate, USD per 1M cached input tokens (operator-net)
   *  — the discounted rate the cached subset bills at, mirroring the details
   *  `cache_read_rate_usd_per_1m` / ticket `cache_read_rate` protocol fields.
   *  `null`/`undefined` = no discount advertised (cached reads bill at the
   *  full input rate); `0` = free cached reads (a real discount, distinct
   *  from no discount). */
  cacheReadUsdPer1m?: number | null
  /** What the upstream provider charges for the cached-input subset in
   *  passthrough mode, USD per 1M tokens (e.g. z.ai bills cached input at
   *  ~1/5 the fresh rate). `null`/`undefined` = provider gives no cache
   *  discount (cached input costs the full passthroughInputUsdPer1m);
   *  `0` = provider serves cached reads free. */
  passthroughCachedInputUsdPer1m?: number | null
  /** Fixed cost of keeping the node online (rental / power / depreciation),
   *  USD per hour — accrues 24/7 regardless of traffic. */
  costUsdPerHour: number
  /** API-passthrough upstream cost: what the operator pays the provider per 1M
   *  INPUT tokens served. Unlike costUsdPerHour this scales with volume (only
   *  billed on tokens actually served). Defaults to 0 (self-hosted, no
   *  passthrough). */
  passthroughInputUsdPer1m?: number
  /** API-passthrough upstream cost per 1M OUTPUT tokens served. Defaults to 0. */
  passthroughOutputUsdPer1m?: number
}

export interface EarningsEstimate {
  outputTokensPerDay: number
  inputTokensPerDay: number
  /** The cache-read subset of inputTokensPerDay (inputTokensPerDay × cached
   *  share) — billed at the cache-read rate when a discount is set. */
  cachedInputTokensPerDay: number
  /** Operator-net gross revenue at the assumed utilization. */
  revenuePerDay: number
  revenuePerMonth: number
  /** Revenue per hour of *busy* decode time — independent of utilization. */
  revenuePerBusyHour: number
  /** GROSS-CONTRIBUTION/day if the node decoded 24/7 — the ceiling the
   *  profit-vs-utilization curve climbs toward. This is
   *  (revenue − passthrough) per day at full utilization, so with passthrough
   *  the curve's slope shallows correctly:
   *  profit(u) = this × u − fixedCostPerDay. */
  revenuePerDayAtFullUtilization: number
  /** Per-token variable cost that scales with volume (upstream API passthrough).
   *  0 for self-hosted. Its day/month totals fold into cost{Day,Month}. */
  passthroughCostPerDay: number
  /** Blended upstream cost per 1M OUTPUT tokens (prefill folded in via the
   *  ratio, cache discount applied) — the unit-economics counterpart to
   *  netMarginUsdPer1mOutput. 0 when self-hosted. */
  passthroughUsdPer1mOutput: number
  /** All-in cost/day at the assumed utilization: fixed hourly (24/7) +
   *  volume-scaled passthrough. */
  costPerDay: number
  costPerMonth: number
  /** The fixed 24/7 slice of costPerDay alone (rental/power/depreciation),
   *  which the break-even math must isolate from the volume-scaled part. */
  fixedCostPerDay: number
  profitPerDay: number
  profitPerMonth: number
  /** profit / revenue, or null when there is no revenue to take a margin of. */
  margin: number | null
  /** What the operator nets per 1M output tokens served, AFTER upstream
   *  passthrough but BEFORE fixed hourly cost — the util-independent unit
   *  economics. null when no revenue rate is set. */
  netMarginUsdPer1mOutput: number | null
  /** Utilization (0..1 scale) at which contribution covers the FIXED cost.
   *  0 when there's no fixed cost, null when no utilization can produce
   *  positive contribution (zero/negative per-token margin); values above 1
   *  mean the node cannot break even, even decoding 24/7. */
  breakevenUtilization: number | null
}

function clampNonNegative(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0
}

/** The rate the cached-input subset bills at: the discounted rate when one is
 *  set (0 = free is a real discount), the full rate when none is (`null` /
 *  `undefined` — protocol semantics: no advertised discount means cached
 *  reads bill like any other input token). */
function cachedRateOrFull(rate: number | null | undefined, fullRate: number): number {
  return typeof rate === 'number' && Number.isFinite(rate) ? Math.max(rate, 0) : fullRate
}

export function deriveEarningsEstimate(inputs: EarningsInputs): EarningsEstimate {
  const tokensPerSec = clampNonNegative(inputs.tokensPerSec)
  const utilization = Math.min(clampNonNegative(inputs.utilization), 1)
  const ratio = clampNonNegative(inputs.inputTokensPerOutput)
  const inRate = clampNonNegative(inputs.inputUsdPer1m)
  const outRate = clampNonNegative(inputs.outputUsdPer1m)
  const costUsdPerHour = clampNonNegative(inputs.costUsdPerHour)
  const passInRate = clampNonNegative(inputs.passthroughInputUsdPer1m)
  const passOutRate = clampNonNegative(inputs.passthroughOutputUsdPer1m)
  const cachedShare = Math.min(clampNonNegative(inputs.cachedShareOfInput), 1)
  // The same cached tokens hit both sides of the ledger: the operator bills
  // them at its advertised cache-read rate AND (in passthrough) pays the
  // provider's cached price for them, so one share blends both rates.
  const cacheReadRate = cachedRateOrFull(inputs.cacheReadUsdPer1m, inRate)
  const passCachedRate = cachedRateOrFull(inputs.passthroughCachedInputUsdPer1m, passInRate)
  const effectiveInRate = (1 - cachedShare) * inRate + cachedShare * cacheReadRate
  const effectivePassInRate = (1 - cachedShare) * passInRate + cachedShare * passCachedRate

  // Per 1M *output* tokens, with prefill folded in via the input:output ratio —
  // the same blending on both sides so revenue and passthrough cost stay
  // comparable. `revUsdPer1mOutput` is what the payer pays the operator;
  // `passUsdPer1mOutput` is what the operator pays upstream (0 when self-hosted).
  const revUsdPer1mOutput = outRate + ratio * effectiveInRate
  const passUsdPer1mOutput = passOutRate + ratio * effectivePassInRate
  // Contribution margin per 1M output tokens: revenue minus the volume-scaled
  // upstream cost. This — not gross revenue — is what climbs with utilization
  // once passthrough is in play, so the profit curve's slope reads from it.
  const netUsdPer1mOutput = revUsdPer1mOutput - passUsdPer1mOutput

  const outputTokensPerDay = tokensPerSec * SECONDS_PER_DAY * utilization
  const inputTokensPerDay = outputTokensPerDay * ratio
  const revenuePerDay = (outputTokensPerDay / 1e6) * revUsdPer1mOutput
  const passthroughCostPerDay = (outputTokensPerDay / 1e6) * passUsdPer1mOutput
  const revenuePerBusyHour = ((tokensPerSec * 3_600) / 1e6) * revUsdPer1mOutput

  const fixedCostPerDay = costUsdPerHour * HOURS_PER_DAY
  const costPerDay = fixedCostPerDay + passthroughCostPerDay
  const profitPerDay = revenuePerDay - costPerDay
  const margin = revenuePerDay > 0 ? profitPerDay / revenuePerDay : null

  // The curve climbs at the CONTRIBUTION rate (revenue − passthrough), not gross
  // revenue — with passthrough the two diverge and using revenue would overstate
  // the slope. Full-utilization contribution is the ceiling the chart draws to.
  const contributionAtFullUtilization = ((tokensPerSec * SECONDS_PER_DAY) / 1e6) * netUsdPer1mOutput
  // Break-even is where daily contribution covers the FIXED cost only — the
  // passthrough cost is already netted out of contribution, so folding it in
  // again would double-count it. A non-positive contribution slope means every
  // token served loses money (or nets nothing), so no utilization ever recoups
  // even a zero fixed cost — that's `null` (unreachable), NOT 0. Only a
  // genuinely cost-free node with positive per-token margin breaks even at 0.
  const breakevenUtilization =
    contributionAtFullUtilization <= 0
      ? fixedCostPerDay === 0 && netUsdPer1mOutput === 0
        ? 0
        : null
      : fixedCostPerDay === 0
        ? 0
        : fixedCostPerDay / contributionAtFullUtilization

  return {
    outputTokensPerDay,
    inputTokensPerDay,
    cachedInputTokensPerDay: inputTokensPerDay * cachedShare,
    revenuePerDay,
    revenuePerMonth: revenuePerDay * DAYS_PER_MONTH,
    revenuePerBusyHour,
    revenuePerDayAtFullUtilization: contributionAtFullUtilization,
    passthroughCostPerDay,
    passthroughUsdPer1mOutput: passUsdPer1mOutput,
    costPerDay,
    costPerMonth: costPerDay * DAYS_PER_MONTH,
    fixedCostPerDay,
    profitPerDay,
    profitPerMonth: profitPerDay * DAYS_PER_MONTH,
    margin,
    netMarginUsdPer1mOutput: revUsdPer1mOutput > 0 ? netUsdPer1mOutput : null,
    breakevenUtilization,
  }
}

// --- Node cost breakdown ------------------------------------------------------

export interface NodeCostInputs {
  /** Upfront hardware price, USD — GPU, chassis, everything bought once. */
  hardwareUsd: number
  /** Years the hardware is written off over (straight-line). */
  depreciationYears: number
  /** Average wall power while serving, watts (blend of idle and load). */
  powerDrawWatts: number
  /** Electricity price, USD per kWh. */
  electricityUsdPerKwh: number
  /** Everything else per month — internet, colo space, static IP, spares. */
  otherMonthlyUsd: number
}

export interface NodeCostBreakdown {
  depreciationUsdPerHour: number
  energyUsdPerHour: number
  otherUsdPerHour: number
  totalUsdPerHour: number
}

/**
 * Fold an owned-hardware cost sheet down to the single $/hour figure the
 * earnings projection consumes: straight-line depreciation over the write-off
 * horizon, energy at the average draw, and flat monthly overhead. A zero
 * write-off horizon contributes no depreciation (rather than dividing by
 * zero) — the UI seeds a sensible default instead.
 */
export function deriveNodeCostPerHour(inputs: NodeCostInputs): NodeCostBreakdown {
  const hardwareUsd = clampNonNegative(inputs.hardwareUsd)
  const years = clampNonNegative(inputs.depreciationYears)
  const watts = clampNonNegative(inputs.powerDrawWatts)
  const usdPerKwh = clampNonNegative(inputs.electricityUsdPerKwh)
  const otherMonthlyUsd = clampNonNegative(inputs.otherMonthlyUsd)

  const depreciationUsdPerHour = years > 0 ? hardwareUsd / (years * 365 * HOURS_PER_DAY) : 0
  const energyUsdPerHour = (watts / 1_000) * usdPerKwh
  const otherUsdPerHour = otherMonthlyUsd / (DAYS_PER_MONTH * HOURS_PER_DAY)

  return {
    depreciationUsdPerHour,
    energyUsdPerHour,
    otherUsdPerHour,
    totalUsdPerHour: depreciationUsdPerHour + energyUsdPerHour + otherUsdPerHour,
  }
}

// --- Per-model market rollup ------------------------------------------------

/** The slice of a catalog row the market rollup reads. Structurally satisfied
 *  by `CatalogRow` (operators/catalog.ts) so the page passes catalog rows
 *  straight through, while tests construct minimal literals. One row per NODE
 *  (operator/node split) — the rollup collapses sibling nodes to one operator
 *  entry, mirroring `UniqueModelRow.servingOperators`. */
export interface MarketRow {
  operator: { id: bigint }
  models: string[]
  modelInfos: ReadonlyMap<
    string,
    Pick<ModelInfo, 'inputUsdPer1m' | 'outputUsdPer1m' | 'cacheReadUsdPer1m' | 'contextWindow'>
  >
}

export interface ModelMarketStats {
  modelId: string
  /** Distinct operators currently advertising the id. */
  operatorCount: number
  /** Lowest advertised rates across serving operators — what a new entrant
   *  must beat: selection is price-sorted, lowest input rate first (see
   *  catalog.ts `uniqueModelsFromCatalog`). Null when no operator declared
   *  the rate. */
  minInputUsdPer1m: number | null
  minOutputUsdPer1m: number | null
  medianInputUsdPer1m: number | null
  medianOutputUsdPer1m: number | null
  /** Lowest advertised cache-read rate across operators that ADVERTISE one —
   *  0 means someone serves cached reads free. Null when no serving operator
   *  advertises a cache discount (cached input bills at the full input rate);
   *  operators without a discount do not dilute the stat. */
  minCacheReadUsdPer1m: number | null
  medianCacheReadUsdPer1m: number | null
  /** Largest advertised context window, null when none declared. */
  contextWindow: number | null
}

function finiteOrUndefined(n: number | undefined): number | undefined {
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

interface OperatorModelQuote {
  inputUsdPer1m?: number
  outputUsdPer1m?: number
  cacheReadUsdPer1m?: number
  contextWindow?: number
}

/**
 * Roll the live catalog up into one market row per model id: how many
 * operators serve it and the min/median of their advertised rates. Sibling
 * nodes of one operator collapse to a single quote (first node with a
 * declared rate wins per field), so multi-node operators don't skew the
 * medians. Sorted most-served first, then by id, so the busiest market
 * leads the picker.
 */
export function deriveModelMarkets(rows: readonly MarketRow[]): ModelMarketStats[] {
  // modelId → operatorId(decimal string) → merged quote across that operator's nodes.
  const quotes = new Map<string, Map<string, OperatorModelQuote>>()

  for (const row of rows) {
    const operatorKey = row.operator.id.toString()
    for (const modelId of row.models) {
      const info = row.modelInfos.get(modelId)
      let byOperator = quotes.get(modelId)
      if (!byOperator) {
        byOperator = new Map()
        quotes.set(modelId, byOperator)
      }
      let quote = byOperator.get(operatorKey)
      if (!quote) {
        quote = {}
        byOperator.set(operatorKey, quote)
      }
      quote.inputUsdPer1m ??= finiteOrUndefined(info?.inputUsdPer1m)
      quote.outputUsdPer1m ??= finiteOrUndefined(info?.outputUsdPer1m)
      // `??=` keeps an already-merged 0 (free cached reads) — 0 is not nullish.
      quote.cacheReadUsdPer1m ??= finiteOrUndefined(info?.cacheReadUsdPer1m)
      const ctx = finiteOrUndefined(info?.contextWindow)
      if (ctx !== undefined && (quote.contextWindow === undefined || ctx > quote.contextWindow)) {
        quote.contextWindow = ctx
      }
    }
  }

  const out: ModelMarketStats[] = []
  for (const [modelId, byOperator] of quotes) {
    const inputs: number[] = []
    const outputs: number[] = []
    const cacheReads: number[] = []
    let contextWindow: number | null = null
    for (const quote of byOperator.values()) {
      if (quote.inputUsdPer1m !== undefined) inputs.push(quote.inputUsdPer1m)
      if (quote.outputUsdPer1m !== undefined) outputs.push(quote.outputUsdPer1m)
      if (quote.cacheReadUsdPer1m !== undefined) cacheReads.push(quote.cacheReadUsdPer1m)
      if (quote.contextWindow !== undefined) {
        contextWindow =
          contextWindow === null
            ? quote.contextWindow
            : Math.max(contextWindow, quote.contextWindow)
      }
    }
    out.push({
      modelId,
      operatorCount: byOperator.size,
      minInputUsdPer1m: inputs.length > 0 ? Math.min(...inputs) : null,
      minOutputUsdPer1m: outputs.length > 0 ? Math.min(...outputs) : null,
      medianInputUsdPer1m: median(inputs),
      medianOutputUsdPer1m: median(outputs),
      minCacheReadUsdPer1m: cacheReads.length > 0 ? Math.min(...cacheReads) : null,
      medianCacheReadUsdPer1m: median(cacheReads),
      contextWindow,
    })
  }
  return out.sort((a, b) => b.operatorCount - a.operatorCount || a.modelId.localeCompare(b.modelId))
}

// --- Network-observed defaults -----------------------------------------------

/** Network-observed input:output token ratio — seeds the prefill assumption
 *  from what the network actually bills. Rounded to 1dp (it seeds a
 *  user-editable field, not a settlement figure). Null before any output
 *  tokens have been served. */
export function networkInputPerOutput(
  totalInputTokens: bigint,
  totalOutputTokens: bigint,
): number | null {
  if (totalOutputTokens <= 0n) return null
  return Math.round((Number(totalInputTokens) / Number(totalOutputTokens)) * 10) / 10
}

/** Median of the positive per-node decode EWMAs — seeds the throughput
 *  assumption from hardware actually live on the network. Null when no node
 *  has a recorded EWMA yet. */
export function medianTokensPerSec(ewmas: readonly bigint[]): number | null {
  const positive = ewmas.filter((v) => v > 0n).map((v) => Number(v))
  return median(positive)
}

/** Median decode rate over the nodes a payer could actually be routed to.
 *
 *  The population matters as much as the statistic. `listNodeContractRecords`
 *  is an unfiltered box walk, so it returns nodes the contract has marked
 *  inactive and nodes flagged `staging` — which normal target selection holds
 *  back (see `dispatch-candidates`). Their last recorded rate persists in the
 *  box forever, and on a network of this size one of them can BE the median,
 *  so a figure presented as "the network" would describe hardware nobody
 *  reaches.
 *
 *  Zero rates are dropped by `medianTokensPerSec`: the contract writes 0 for
 *  "no qualifying sample yet", so a node that has never settled a token
 *  request has no rate, which is not a rate of zero.
 *
 *  Both routing surfaces derive this the same way — keep the filter here
 *  rather than at the call sites, or the two will drift the first time one is
 *  changed. */
export function medianNodeDecodeTokensPerSec(entries: readonly NodeContractEntry[]): number | null {
  return medianTokensPerSec(
    entries
      .filter(
        (e) =>
          Number(e.record.status) === NODE_STATUS_ACTIVE && Number(e.record.staging ?? 0) === 0,
      )
      .map((e) => e.record.tokensPerSecEwma),
  )
}

// --- Display -------------------------------------------------------------------

/** Format a float USD projection: 2dp for dollar-scale figures, more digits
 *  for sub-dollar ones so small daily projections don't collapse to $0.00. */
export function formatUsdEstimate(usd: number): string {
  if (!Number.isFinite(usd)) return '—'
  const abs = Math.abs(usd)
  const maxDigits = abs >= 1 || abs === 0 ? 2 : abs >= 0.01 ? 3 : 5
  return `${usd < 0 ? '-' : ''}$${abs.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: maxDigits,
  })}`
}
