/**
 * Worst-case max-spend estimator — a client mirror of the node's reserve-time
 * gross-up, used by the tiered low-balance gate to size model-relative warning
 * and floor thresholds.
 *
 * The node computes a ticket's `max_price` at reserve time as the base
 * worst-case cost (input + output tokens at the catalog rates, plus any image
 * cost added additively) grossed up by the worst-case protocol fee. This module
 * reproduces that number pre-send so the composer can decide whether the next
 * message is affordable BEFORE it pays a reserve round-trip.
 *
 * ── Deliberately advisory ──────────────────────────────────────────────────
 * The authoritative number is `ticket.max_price` from the reserve response; a
 * two-layer gate (composer estimate + exact post-reserve check) means this only
 * has to be roughly right. It is biased mildly high (ceil-division everywhere)
 * so it errs toward warning early rather than under-protecting a send.
 *
 * Notes on the inputs:
 * - The node's `input_count` is the REALISTIC input, not the full context
 *   window: per SPEC §3a the reserve is sized as body_bound + a tool-loop
 *   headroom term, capped at `context_window − maxOutputTokens`, and this
 *   client floors its own reserve at `RESERVE_MIN_INPUT_COUNT`. We mirror that
 *   via `reserveInputCount(projected, …)` so
 *   a small question against a big-context frontier model no longer shows a
 *   full-window worst case (which used to falsely trip the low-balance gate).
 *   `contextWindow` is now only the CAP, not the input itself.
 * - `protocolFeeBps` is the contract's `pfee` global (escrow globals cache).
 *   The node grosses up by this fee at reserve time, so the worst-case ceiling
 *   mirrors it (the HAY fee discount is retired — there is no discount term).
 * - The per-request `min_price` floor is a node-side settle-time clamp not
 *   knowable pre-reserve; for any real turn the estimate is already well above
 *   it, so no client min-charge constant is applied.
 * - Image turns bill rate-only, added additively to the base before the fee
 *   gross-up — matching the node, which adds each image surface's cost to
 *   MaxPrice independently (the dedicated `/v1/images/*` route at `n × rate`; each
 *   in-loop image tool at `budget × thatTool'sRate`). The caller sizes each such
 *   surface as one `perTool` entry and this module sums them; the exact
 *   post-reserve check is the backstop.
 */

import { isLongContext } from '@txnlab/zs-proto/pricing'

import {
  DEFAULT_TOOL_HEADROOM_PER_ITERATION,
  RESERVE_MIN_INPUT_COUNT,
  reserveInputCount,
} from '../stream/reserve-sizing'

const BPS_DENOMINATOR = 10_000n
const TOKENS_PER_MILLION = 1_000_000n

/** Ceil-division for non-negative bigints — biases the estimate mildly high. */
function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n
  return (numerator + denominator - 1n) / denominator
}

function toNonNegBigInt(value: number | null | undefined): bigint {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0n
  return BigInt(Math.ceil(value))
}

/** One priced image surface a turn may hit — the dedicated `/v1/images/*` route
 *  (one entry at `images: 1`) or an in-loop image tool (one entry at the Settings
 *  budget). Priced at that surface's own per-image microUSDC rate. */
export interface ImageToolCost {
  /** Per-image microUSDC rate for this surface. */
  perImageMicroUsdc: number | null | undefined
  /** Worst-case image count for this surface (dedicated `n = 1`, or the budget). */
  images: number | null | undefined
}

export interface ImageMaxSpendTerm {
  /** Each priced image surface the turn may hit, summed additively — mirrors the
   *  node adding every image surface's cost to MaxPrice independently. */
  perTool: readonly ImageToolCost[]
}

export interface MaxSpendInput {
  /** Projected input tokens for the next turn (context-gate projection). This
   *  is the body-bound the reserve is sized from (SPEC §3a), NOT overridden to
   *  the full window anymore. */
  inputTokens: number
  /** Worst-case output budget (probe-declared or derived — same value the
   *  context-window gate uses via `deriveMaxOutputTokens`). */
  maxOutputTokens: number
  /** Model's declared context window, if any. Now only the CAP on the reserve
   *  input (`context_window − maxOutputTokens`), not the input itself — the
   *  reserve is sized from `inputTokens` (+ tool headroom) and capped here.
   *  `null`/absent ⇒ no cap. */
  contextWindow?: number | null
  /** Whether the next turn carries tools — adds the tool-loop headroom term
   *  (maxToolIterations × perIterHeadroom) to the reserve input. */
  carriesTools?: boolean
  /** Operator-advertised max_tool_iterations (0 ⇒ no tool headroom). */
  maxToolIterations?: number
  /** Operator-advertised tool_headroom_per_iteration (0 ⇒ the default). */
  toolHeadroomPerIteration?: number
  /** Catalog input rate, USD per 1M tokens (ModelInfo.inputUsdPer1m). */
  inputUsdPer1m: number | null | undefined
  /** Catalog output rate, USD per 1M tokens (ModelInfo.outputUsdPer1m). */
  outputUsdPer1m: number | null | undefined
  /** Long-context (surcharge) tier threshold, in input tokens (0/undefined ⇒ no
   *  tier). When the SIZED reserve input reaches it, the high rates below apply to
   *  the whole turn — mirroring the node's `EffectiveForInput(input_count)`, which
   *  tiers on the same post-clamp count. This is the main user-facing win: a
   *  >threshold prompt previews the high price instead of the base. */
  longContextThresholdTokens?: number | null
  /** High-tier input rate, USD per 1M tokens (applies at/above the threshold). */
  longContextInputUsdPer1m?: number | null
  /** High-tier output rate, USD per 1M tokens (applies at/above the threshold). */
  longContextOutputUsdPer1m?: number | null
  /** Contract's protocol fee, basis points (escrow `pfee`). */
  protocolFeeBps: number | null | undefined
  /** Conservative image term for image-generation / image-tool turns. */
  image?: ImageMaxSpendTerm | null
}

/**
 * The tool-loop terms of a reserve, from a node's advertised values, as the
 * SDK's reserve reads them: no iterations unless a positive count is
 * advertised, and the default headroom unless a positive one is.
 */
export function toolLoopSizing(
  maxToolIterations: number | undefined,
  toolHeadroomPerIteration: number | undefined,
): { maxToolIterations: number; perIterHeadroom: number } {
  return {
    maxToolIterations:
      maxToolIterations !== undefined && maxToolIterations > 0 ? maxToolIterations : 0,
    perIterHeadroom: toolHeadroomPerIteration || DEFAULT_TOOL_HEADROOM_PER_ITERATION,
  }
}

/**
 * Worst-case max-spend for the next turn, in microUSDC (biased mildly high).
 *
 * `((inputTokens × inputUsdPer1m + maxOutputTokens × outputUsdPer1m) / 1M
 *   + imageCost) × (10_000 + protocolFeeBps) / 10_000`
 *
 * All arithmetic is bigint with ceil-division so the number never rounds below
 * what the node would charge for the same inputs.
 */
export function estimateMaxSpendMicroUsdc(input: MaxSpendInput): bigint {
  const maxOutputTokens = toNonNegBigInt(input.maxOutputTokens)
  // Size the reserve input the way this client's reserve does (SPEC §3a): the
  // projected body bound plus a tool-loop headroom term, floored at
  // RESERVE_MIN_INPUT_COUNT and capped at `context_window − maxOutputTokens`.
  // This is what stops a small
  // question against a big-context model from showing (and gating on) a
  // full-window worst case.
  const inputTokens = BigInt(
    reserveInputCount({
      bodyBound: input.inputTokens,
      carriesTools: input.carriesTools ?? false,
      // As the SDK's reserve reads them (sizing.ts): a 0 headroom is still
      // reserved the default.
      ...toolLoopSizing(input.maxToolIterations, input.toolHeadroomPerIteration),
      maxOutput: input.maxOutputTokens,
      contextWindow: input.contextWindow ?? 0,
      floor: RESERVE_MIN_INPUT_COUNT,
    }),
  )
  // Long-context (surcharge) tier: the tier is decided by the SIZED reserve input
  // (the same clamped count the node tiers on via EffectiveForInput), so at/above
  // the threshold the whole turn prices at the high input/output rates. max_price
  // has no cache-read term (the flat input rate is the worst case), so the high
  // cache rate is irrelevant to this estimate.
  //
  // The boundary comes from the shared, golden-vectored `isLongContext` rather
  // than an inline `>=`: it is the single definition the node prices with and the
  // payer-side gate verifies against, so a local copy here could drift the preview
  // away from the price actually signed. inputTokens is a bigint (the cost math
  // downstream is bigint), and reserve counts are far inside Number's exact
  // integer range, so the Number() conversion is lossless.
  const threshold = input.longContextThresholdTokens ?? 0
  const inHighTier = isLongContext(Number(inputTokens), threshold)
  const effInputUsd =
    inHighTier && input.longContextInputUsdPer1m != null
      ? input.longContextInputUsdPer1m
      : input.inputUsdPer1m
  const effOutputUsd =
    inHighTier && input.longContextOutputUsdPer1m != null
      ? input.longContextOutputUsdPer1m
      : input.outputUsdPer1m

  // Rates are USD/1M-tokens as floats (e.g. 0.5). Scale to microUSDC/1M-tokens
  // (× 1e6) so `tokens × rateMicroPerMillion / 1M` lands in microUSDC.
  const inputRateMicro = toNonNegBigInt(effInputUsd == null ? 0 : effInputUsd * 1_000_000)
  const outputRateMicro = toNonNegBigInt(effOutputUsd == null ? 0 : effOutputUsd * 1_000_000)

  const inputCost = ceilDiv(inputTokens * inputRateMicro, TOKENS_PER_MILLION)
  const outputCost = ceilDiv(maxOutputTokens * outputRateMicro, TOKENS_PER_MILLION)

  let imageCost = 0n
  if (input.image) {
    for (const tool of input.image.perTool) {
      imageCost += toNonNegBigInt(tool.perImageMicroUsdc) * toNonNegBigInt(tool.images)
    }
  }

  const base = inputCost + outputCost + imageCost
  const feeBps = toNonNegBigInt(input.protocolFeeBps)
  // Gross up by the protocol fee: base × (10_000 + feeBps) / 10_000, rounded up.
  return ceilDiv(base * (BPS_DENOMINATOR + feeBps), BPS_DENOMINATOR)
}
