// Per-message cost summary line shown in the assistant footer. When the
// proxy-usage frame reports `algo_fees_microalgos === 0` (atomic-settle happy path,
// operator pre-signed the over-fees), the "+ N ALGO fees" segment and
// the trailing "(ALGO @ $...)" rate suffix are suppressed.
//
// Authority order for the inference base amount: receipt > proxy. The
// receipt's `microUsdcCharged` is operator-signed; the proxy frame's
// `inference.amount` is the unsigned fallback. ALGO-fee fields ride
// from the proxy frame only — they're advisory, not signed.
//
// Additive-fee context: the receipt's
// `microUsdcCharged` is the operator's *net* take; the payer
// additionally pays `netFee = microUsdcCharged × feeBps / 10000` on top
// (the HAY fee discount is retired, so netFee == grossFee). The headline
// returned here is the payer-net total (`base + netFee`) whenever fee
// context is supplied; when fee context is null (e.g. globals haven't
// loaded yet, or the resolver failed), the function falls back to the
// operator-net headline — same shape as before this change.

import { computeNetFee } from '../algorand/settlement-fee'

// Proxy-frame-sourced cost fields. The receipt does not carry these;
// they're advisory and ride exclusively from the unsigned proxy frame.
// Only turns made before the SDK took over have them; a turn now has the
// receipt alone.
export interface ProxyUsageCost {
  inference: {
    amount: number
    currency: string
    decimals: number
    amountUsd: number
  }
  algoFeesMicroalgos: number
  algoFeesUsd: number
  algoUsdRate: number
}

export interface CostSummaryInput {
  // Receipt-authoritative microUSDC. When present, overrides the
  // proxy frame's inference.amount. Null if no verified receipt.
  microUsdcCharged: number | null
  // Proxy-frame cost fields. Null on every SDK turn, and on older turns
  // where the proxy didn't emit a usage frame (or the frame was
  // malformed). When null and microUsdcCharged is present, we still render
  // the short form using receipt + zero fees defaults.
  proxyCost: ProxyUsageCost | null
  // Protocol-fee context for payer-net display. When non-null the
  // headline shifts to payer-net (`base + netFee`) and the tooltip
  // splits it into operator base + protocol fee. When null the function
  // falls back to the operator-net headline with no tooltip — graceful
  // degradation while globals load or on resolver failure.
  feeBps?: number | null
}

export interface CostSummary {
  /** Payer-facing total for the footer, to 3 significant figures, e.g. `$0.0174`. */
  headline: string
  /** The receipt for the hover, each at the full 6 decimals so the mono column
   *  lines up and nothing the headline rounded is hidden. `null` when fee
   *  context is unavailable (matches pre-additive-fee behaviour). */
  tooltip: {
    /** Operator base portion, e.g. `$0.000500`. */
    base: string
    /** Protocol fee portion, e.g. `$0.000050`. */
    fee: string
    /** The proxy's advisory ALGO network fees in USD, or null when none were
     *  reported — without it the rows above wouldn't add up to the total. */
    network: string | null
    /** What the payer paid, e.g. `$0.000550`. */
    total: string
  } | null
}

// Returns the rendered summary, or null when there's nothing to render
// (no receipt, no proxy frame).
//
// v0.5 message-rendering cycle: short-form USD-first display for the
// per-message footer. Crypto-native breakdown (USDC base + ALGO fees +
// rate suffix) suits a terminal; for the web client the footer
// leads with the dollar value (`$0.00064`) since most users aren't
// thinking in microUSDC. The verbose breakdown is recoverable from the
// pinned message fields if a future surface wants to expose it.
export function formatCostSummary(input: CostSummaryInput): CostSummary | null {
  const { microUsdcCharged, proxyCost, feeBps } = input

  let microUsdc: number | null = null
  if (microUsdcCharged !== null) {
    microUsdc = microUsdcCharged
  } else if (proxyCost) {
    microUsdc = proxyCost.inference.amount
  }
  if (microUsdc === null) return null

  const inferenceUsd = proxyCost ? proxyCost.inference.amountUsd : 0
  const algoFeesUsd = proxyCost ? proxyCost.algoFeesUsd : 0
  // Receipt-only path (proxy frame absent): we have microUSDC but no
  // signed USD figure. Treat USDC as 1:1 to render a dollar value
  // rather than fall back to the verbose microUSDC form.
  const decimals = proxyCost && proxyCost.inference.decimals > 0 ? proxyCost.inference.decimals : 6
  const operatorBaseUsd = inferenceUsd > 0 ? inferenceUsd : microUsdc / Math.pow(10, decimals)

  // Apply additive-fee context only when both bps values are present
  // *and* there is a receipt-anchored amount to fee against. Pre-receipt
  // proxy-only frames don't carry the operator-signed microUSDC the
  // contract used at settle, so we keep them on the prior shape.
  const haveFeeContext = typeof feeBps === 'number' && feeBps > 0 && microUsdcCharged !== null

  if (haveFeeContext) {
    const { netFeeMicroUsdc } = computeNetFee({
      amountChargedMicroUsdc: microUsdcCharged,
      feeBps,
    })
    const netFeeUsd = netFeeMicroUsdc / Math.pow(10, 6)
    const payerTotalUsd = operatorBaseUsd + netFeeUsd + algoFeesUsd
    return {
      headline: `$${headlineUsd(payerTotalUsd)}`,
      tooltip: {
        base: `$${operatorBaseUsd.toFixed(6)}`,
        fee: `$${netFeeUsd.toFixed(6)}`,
        network: algoFeesUsd > 0 ? `$${algoFeesUsd.toFixed(6)}` : null,
        total: `$${payerTotalUsd.toFixed(6)}`,
      },
    }
  }

  const totalUsd = inferenceUsd + algoFeesUsd
  if (totalUsd <= 0) {
    return {
      headline: `$${headlineUsd(operatorBaseUsd)}`,
      tooltip: null,
    }
  }
  return {
    headline: `$${headlineUsd(totalUsd)}`,
    tooltip: null,
  }
}

// The footer's figure: 3 significant figures below a dollar (`0.0174`), cents
// from a dollar up (`13.46`, not a 3-figure `13.5` that would read as cents),
// never fewer than 2 decimals (`0.40`, `0.00`). The receipt keeps all 6.
function headlineUsd(usd: number): string {
  if (usd >= 1) return usd.toFixed(2)
  if (usd <= 0) return '0.00'
  return trimTrailingZeros(Number(usd.toPrecision(3)).toFixed(6))
}

// Projection-side rate display for the model picker. The operator-
// advertised rates in `ModelInfo.inputUsdPer1m` / `outputUsdPer1m`
// come from `/v1/zs/details` and are the operator's *net* take
// under the additive-fee model — so a raw display undercounts payer
// cost by `netFee`. This helper grosses each per-1M-tokens rate up
// to the payer-net figure so the picker headline lands on the same
// basis as the per-turn settled meter (`formatCostSummary`).
//
// Posture (confirmed in the additive-fee-display plan): **graceful
// degrade**. `feeBps === null` or `0` falls back to the operator-net
// headline with no tooltip — while escrow globals load, or when the
// contract has the fee disabled.
//
// The per-rate gross-up uses the same fee identity as the per-turn
// meter — `netFee = amountCharged × feeBps / 10000` (the HAY fee
// discount is retired) — applied to the rate rather than a settled
// amount. We use floating-point math here because the inputs are
// USD-per-1M floats, not on-chain microUSDC integers; the per-turn meter
// still uses `computeNetFee`'s bigint floor-division for the receipt-
// anchored headline so the on-chain number is faithful.

export interface RateLineSummary {
  /** Payer-net rate line, e.g. `$1.65/1M in · $6.60/1M out`. Falls
   *  back to operator-net when fee context is unavailable, and to
   *  `'rate not declared'` when either rate is missing. */
  headline: string
  /** Operator-base + protocol-fee per-rate split for the hover
   *  tooltip. `null` when the headline is already operator-net (no
   *  fee context) or when neither rate is declared. */
  tooltip: {
    /** Operator base portion of the input rate, e.g. `$1.50/1M in`. */
    baseIn: string
    /** Operator base portion of the output rate. */
    baseOut: string
    /** Protocol-fee portion of the input rate, e.g. `+$0.15/1M in`. */
    feeIn: string
    /** Protocol-fee portion of the output rate. */
    feeOut: string
  } | null
}

export interface RateLineInput {
  inputUsd: number | undefined
  outputUsd: number | undefined
  feeBps: number | null
  /** Discounted USD/1M rate for the cache-read subset of input tokens, when
   *  the operator advertises a discount (details `cache_read_rate_usd_per_1m`).
   *  `undefined` = no discount (no cache line); `0` = free cached reads. Only
   *  consumed by `formatRateBreakdown` (the fee-table surface), grossed up on
   *  the same payer-net basis as the input rate. */
  cacheReadUsd?: number
  /** Long-context (surcharge) tier: the threshold (in input tokens) plus the high
   *  input/output/cache-read USD rates that apply once a prompt reaches it. Only
   *  consumed by `formatRateBreakdown` (the fee-table surface), each grossed up on
   *  the same payer-net basis as the base rates. A `longContextThresholdTokens` of
   *  0/undefined ⇒ no tier (no "above threshold" row); `longContextCacheReadUsd`
   *  follows `cacheReadUsd`'s undefined=no-discount / 0=free rule. */
  longContextThresholdTokens?: number
  longContextInputUsd?: number
  longContextOutputUsd?: number
  longContextCacheReadUsd?: number
  /** Operator-level minimum charge in microUSDC (details `min_charge_microusdc`).
   *  A positive value bills a per-request floor even at a $0 rate, so it's the
   *  sole disqualifier for the "truly free" badge (see `formatRateCells`).
   *  `undefined`/`0` = no minimum. Consumed only by the free-rate detection. */
  minChargeMicroUsdc?: number
}

/** Shared per-1M-tokens fee math — the single identity behind every
 *  projection-side rate surface (one-line row cells, fee table, and
 *  the legacy headline). Discriminated so callers can't accidentally
 *  render an operator-net figure as payer-net. */
export type RateSplit =
  /** One or both rates missing from the operator's ModelInfo. */
  | { kind: 'undeclared' }
  /** No usable fee context (escrow globals loading, or fee disabled):
   *  operator-net figures only, no split available. */
  | { kind: 'operator-net'; inputUsd: number; outputUsd: number }
  /** Full payer-net split. */
  | {
      kind: 'payer-net'
      inputUsd: number
      outputUsd: number
      inputFee: number
      outputFee: number
      inputPayer: number
      outputPayer: number
      /** Effective fee percentage, e.g. `10` for 1000 bps. */
      effectiveFeePct: number
    }

export function computeRateSplit(input: RateLineInput): RateSplit {
  const { inputUsd, outputUsd, feeBps } = input

  if (typeof inputUsd !== 'number' || typeof outputUsd !== 'number') {
    return { kind: 'undeclared' }
  }

  if (typeof feeBps !== 'number' || feeBps <= 0) {
    return { kind: 'operator-net', inputUsd, outputUsd }
  }

  const feeFactor = feeBps / 10_000
  const inputFee = inputUsd * feeFactor
  const outputFee = outputUsd * feeFactor

  return {
    kind: 'payer-net',
    inputUsd,
    outputUsd,
    inputFee,
    outputFee,
    inputPayer: inputUsd + inputFee,
    outputPayer: outputUsd + outputFee,
    effectiveFeePct: feeFactor * 100,
  }
}

export function formatRateLineSummary(input: RateLineInput): RateLineSummary {
  const split = computeRateSplit(input)

  if (split.kind === 'undeclared') {
    return { headline: 'rate not declared', tooltip: null }
  }

  if (split.kind === 'operator-net') {
    return {
      headline: `$${formatRate(split.inputUsd)}/1M in · $${formatRate(split.outputUsd)}/1M out`,
      tooltip: null,
    }
  }

  return {
    headline: `$${formatRate(split.inputPayer)}/1M in · $${formatRate(split.outputPayer)}/1M out`,
    tooltip: {
      baseIn: `$${formatRate(split.inputUsd)}/1M in`,
      baseOut: `$${formatRate(split.outputUsd)}/1M out`,
      feeIn: `+$${formatRate(split.inputFee)}/1M in`,
      feeOut: `+$${formatRate(split.outputFee)}/1M out`,
    },
  }
}

/** Compact rate cells for the one-line picker row's right edge —
 *  `$0.55 · $5.50 /1M` rendered by the caller with the unit span at
 *  reduced opacity. `null` when the operator declared no rates (the
 *  caller renders the `rate not declared` posture). Payer-net when fee
 *  context is available, operator-net fallback otherwise — same
 *  degradation contract as the legacy headline. */
export interface RateCells {
  in: string
  out: string
  unit: string
  /** Set only when the model is truly free — both advertised token rates are
   *  exactly 0 and the operator declares no positive USD minimum charge. The
   *  caller renders a FREE badge in place of the `$0.00 · $0.00 /1M` cells,
   *  which read as a suspiciously precise price rather than "costs nothing".
   *  Omitted (rather than `false`) for priced models so their cells compare
   *  equal to the pre-badge shape. */
  free?: boolean
}

/** A model is truly free only when both advertised token rates are exactly 0
 *  AND the operator declares no positive USD minimum charge — a minimum bills a
 *  per-request floor even at a $0 rate, so a model carrying one isn't free. The
 *  protocol fee is multiplicative (a factor on the rate), so it can never turn a
 *  $0 rate positive; `feeBps` needn't be consulted. */
function isFreeRate(input: RateLineInput): boolean {
  return input.inputUsd === 0 && input.outputUsd === 0 && (input.minChargeMicroUsdc ?? 0) <= 0
}

/** Whether a model's advertised chat rates are truly free — same criterion as
 *  the FREE badge (both token rates exactly 0, no positive USD minimum charge).
 *  Structural on the three rate fields so it doesn't pull in the ModelInfo graph.
 *  A model with undeclared rates (undefined) is NOT free (its price is unknown). */
export function isFreeModelInfo(
  info:
    | { inputUsdPer1m?: number; outputUsdPer1m?: number; minChargeMicroUsdc?: number }
    | null
    | undefined,
): boolean {
  if (!info) return false
  // feeBps is irrelevant to free-ness (a multiplicative fee can't turn a $0 rate
  // positive) but the shape requires it; 0 is a safe placeholder.
  return isFreeRate({
    inputUsd: info.inputUsdPer1m,
    outputUsd: info.outputUsdPer1m,
    minChargeMicroUsdc: info.minChargeMicroUsdc,
    feeBps: 0,
  })
}

export function formatRateCells(input: RateLineInput): RateCells | null {
  const split = computeRateSplit(input)
  if (split.kind === 'undeclared') return null
  const free = isFreeRate(input)
  if (split.kind === 'operator-net') {
    return {
      in: `$${formatRate(split.inputUsd)}`,
      out: `$${formatRate(split.outputUsd)}`,
      unit: '/1M',
      ...(free && { free: true }),
    }
  }
  return {
    in: `$${formatRate(split.inputPayer)}`,
    out: `$${formatRate(split.outputPayer)}`,
    unit: '/1M',
    ...(free && { free: true }),
  }
}

/** Structured fee-table model for the detail surface — the only place
 *  the operator/protocol split appears post-redesign (the row tooltip
 *  is retired). `split` is `null` when fee context is unavailable; the
 *  table then renders just the header + "You pay" row (operator-net),
 *  mirroring the headline's graceful-degrade posture. The whole result
 *  is `null` when no rates are declared. */
export interface RateBreakdown {
  unit: string
  netIn: string
  netOut: string
  /** Payer-net cache-read input rate — the discounted price cached input
   *  tokens bill at, grossed up on the same basis as `netIn`. `'free'` when
   *  cached reads are free (rate 0). Present ONLY when the operator advertises
   *  a cache discount; `undefined` otherwise (the fee table then shows no
   *  cache-read row). Input-side only — cache reads have no output analog. */
  cacheIn?: string
  /** Long-context (surcharge) tier row: the payer-net high rates that apply once a
   *  prompt reaches `thresholdTokens` input tokens (xAI's context-size cliff).
   *  Present only when the operator advertises a tier. `cacheIn` follows the base
   *  `cacheIn` rule (undefined = no high-tier cache discount, `'free'` = free). */
  longContext?: {
    thresholdTokens: number
    netIn: string
    netOut: string
    cacheIn?: string
  }
  split: {
    baseIn: string
    baseOut: string
    feeIn: string
    feeOut: string
    /** Label for the protocol row, e.g. `+10%` (effective; one decimal
     *  max). */
    feePctLabel: string
  } | null
  /** Set only when the model is truly free — same criterion as `RateCells.free`
   *  (both token rates 0, no positive USD minimum charge). The fee table then
   *  renders a FREE state instead of an all-zeros breakdown. Omitted (not
   *  `false`) for priced models so their breakdowns keep the pre-badge shape. */
  free?: boolean
}

export function formatRateBreakdown(input: RateLineInput): RateBreakdown | null {
  const split = computeRateSplit(input)
  if (split.kind === 'undeclared') return null
  const free = isFreeRate(input)
  if (split.kind === 'operator-net') {
    const lc = formatLongContext(input, 0)
    return {
      unit: '/1M',
      netIn: `$${formatRate(split.inputUsd)}`,
      netOut: `$${formatRate(split.outputUsd)}`,
      cacheIn: formatCacheIn(input.cacheReadUsd, 0),
      ...(lc && { longContext: lc }),
      split: null,
      ...(free && { free: true }),
    }
  }
  const lc = formatLongContext(input, split.effectiveFeePct / 100)
  return {
    unit: '/1M',
    netIn: `$${formatRate(split.inputPayer)}`,
    netOut: `$${formatRate(split.outputPayer)}`,
    cacheIn: formatCacheIn(input.cacheReadUsd, split.effectiveFeePct / 100),
    ...(lc && { longContext: lc }),
    split: {
      baseIn: `$${formatRate(split.inputUsd)}`,
      baseOut: `$${formatRate(split.outputUsd)}`,
      feeIn: `+$${formatRate(split.inputFee)}`,
      feeOut: `+$${formatRate(split.outputFee)}`,
      feePctLabel: `+${formatFeePct(split.effectiveFeePct)}%`,
    },
    ...(free && { free: true }),
  }
}

/** Long-context (surcharge) tier fee-table row: the high input/output/cache rates
 *  grossed up by the same `feeFactor` as the base "You pay" row. `undefined` when
 *  the operator advertises no tier (no threshold) or omits a required high rate —
 *  so the fee table shows no "above threshold" row. */
function formatLongContext(input: RateLineInput, feeFactor: number): RateBreakdown['longContext'] {
  const threshold = input.longContextThresholdTokens
  if (typeof threshold !== 'number' || threshold <= 0) return undefined
  if (
    typeof input.longContextInputUsd !== 'number' ||
    typeof input.longContextOutputUsd !== 'number'
  ) {
    return undefined
  }
  return {
    thresholdTokens: threshold,
    netIn: `$${formatRate(input.longContextInputUsd * (1 + feeFactor))}`,
    netOut: `$${formatRate(input.longContextOutputUsd * (1 + feeFactor))}`,
    cacheIn: formatCacheIn(input.longContextCacheReadUsd, feeFactor),
  }
}

/** Payer-net cache-read input rate for the fee table, grossed up by the same
 *  fee factor as the input leg. `undefined` when the operator advertised no
 *  cache discount (`cacheReadUsd` unset); `'free'` when cached reads are free
 *  (rate 0, the maximum discount — kept distinct from "no discount"). */
function formatCacheIn(cacheReadUsd: number | undefined, feeFactor: number): string | undefined {
  if (typeof cacheReadUsd !== 'number') return undefined
  if (cacheReadUsd === 0) return 'free'
  return `$${formatRate(cacheReadUsd * (1 + feeFactor))}`
}

// One decimal max, trailing `.0` dropped: 10 → "10", 9.5 → "9.5".
function formatFeePct(pct: number): string {
  const rounded = Math.round(pct * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

// Per-1M-tokens rate display shared by the fee table, compact row cells,
// and the legacy headline. Uses the same trim-and-pad precision as the
// per-message footer (`formatCostSummary`) and image pricing
// (`formatImageRate`): round rates stay tidy 2-decimal ($1.50), while
// sub-cent rates keep enough significant digits that the operator/fee/net
// rows still reconcile — `.toFixed(2)` alone collapses a $0.00145 fee to
// $0.00 yet still bumps "You pay" a whole cent, so the rows visibly
// disagree ($0.01 + $0.00 ≠ $0.02).
function formatRate(usdPer1m: number): string {
  return trimTrailingZeros(usdPer1m.toFixed(6))
}

/** Payer-net per-image price for an operator's per-1024²-standard microUSDC
 *  image rate (dedicated gen/edit route) or per-image cap (in-loop image
 *  tool). Applies the SAME additive protocol fee as the token fee table's
 *  "You pay" row, so image and token prices read on one basis. The
 *  on-the-wire microUSDC figure is the operator's *net* take; the
 *  node bills it under OutputUsageType=Images (dedicated route) or as an aux
 *  Images count on the chat settle (in-loop tool), and the protocol fee rides
 *  on top of `amount_charged` at settlement regardless of usage type — exactly
 *  like tokens, hence the identical gross-up here. Returns a
 *  `$0.000064`-style string padded to a minimum of two fractional digits; a
 *  zero/absent rate yields `$0.00` (the caller decides whether a served
 *  route with no positive rate should read as "free" instead). Note this is
 *  the reference-image price: the actual charge scales by
 *  `imageprice.Factor(size, quality)` (area × quality multiplier over 1024²
 *  standard — proto/go/imageprice), which the detail surface explains in
 *  prose rather than recomputing per size. */
export function formatImageRate(input: {
  microUsdc: number | null | undefined
  feeBps: number | null | undefined
}): string {
  const base = (input.microUsdc ?? 0) / 1_000_000
  const feeFactor = typeof input.feeBps === 'number' && input.feeBps > 0 ? input.feeBps / 10_000 : 0
  const payer = base * (1 + feeFactor)
  return `$${trimTrailingZeros(payer.toFixed(6))}`
}

// Trims trailing zeros to keep low-cost reads compact (e.g. $0.000064),
// but pads to a minimum of 2 fractional digits so whole-cent values
// still read as currency (e.g. 0.4 → $0.40, 0 → $0.00).
function trimTrailingZeros(s: string): string {
  const dot = s.indexOf('.')
  if (dot === -1) return `${s}.00`
  const trimmed = s.replace(/0+$/, '').replace(/\.$/, '')
  const newDot = trimmed.indexOf('.')
  const decimals = newDot === -1 ? 0 : trimmed.length - newDot - 1
  if (decimals >= 2) return trimmed
  if (decimals === 1) return `${trimmed}0`
  return `${trimmed}.00`
}
