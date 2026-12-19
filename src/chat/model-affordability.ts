/**
 * Per-model affordability: can the user afford at least a fresh (minimal-input)
 * turn on a given model, given their spendable USDC?
 *
 * Used by the picker to order affordable models first + disable the ones the
 * user can't meet the requirements for, and by Auto to choose only among
 * affordable models (free-only at $0 — the sponsored free-trial case).
 *
 * Advisory, exactly like the composer's low-balance gate — the ticket.max_price
 * post-reserve check is the authority. The floor here mirrors that gate's
 * estimate for a FRESH turn, through the SAME estimator
 * (`estimateTurnMaxSpendMicroUsdc`) with `inputTokens: 0` — so it carries every
 * conversation-INDEPENDENT term the gate carries (tool-loop headroom, the
 * Settings image budget, the web-search toggle, long-context tiering) and none
 * of the conversation-dependent ones. A model marked affordable can therefore
 * open a fresh turn; a longer conversation may still trip the send-time gate,
 * and that residual is exactly the projected input.
 *
 * Two floors live here, and the split is load-bearing:
 *   - `modelFloorMicroUsdc` — INTRINSIC, settings-independent. Free-classification
 *     (`isFree`) reads this one, so no Settings toggle can ever move a model in
 *     or out of the free set.
 *   - `freshTurnFloorMicroUsdc` — the intrinsic floor widened by the current
 *     Settings. Only the affordability/lock comparison reads this one.
 */
import { useMemo } from 'react'

import { useProtocolFeeBps } from '../algorand/use-settlement-fee'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { railSpendableMicroUsdc } from '../funding/spendable'
import { useAccountBalance } from '../funding/use-account-balance'
import { bindingProducesImage } from '../operators/auto-mode-binding'
import { usePayer } from '../rail/payer'
import { deriveMaxOutputTokens } from '../stream/config'
import { useConnectorToolDefinitionBytes } from '../connectors/use-connector-tools'
import { useDocsToolEnabled } from '../stream/docs-tool-toggle'
import { useMaxImagesPerRequest } from '../stream/image-tool-budget'
import { modelImagePricing } from '../stream/operator-details'
import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details'
import { useWebSearchEnabled } from '../stream/web-search-toggle'
import { isFreeModelInfo } from './cost-summary'
import { estimateMaxSpendMicroUsdc } from './max-spend'
import { estimateTurnMaxSpendMicroUsdc } from './use-low-balance'

/**
 * The cheapest priced image surface (µUSDC per image) for a fresh 1-image turn
 * on this model — the dedicated generation price or the edit price, whichever
 * positive one is lower. 0 when the model prices no image surface (a text-only
 * model, or a genuinely free image model). Image models carry their turn cost
 * HERE, not in the token rates, so an affordability check that only looked at
 * `isFreeModelInfo` (token rates) would wrongly mark a paid image model free.
 *
 * Reads `modelImagePricing`'s `base`, NOT the raw `image_rate_micro_usdc`. Base
 * is defined as what a request naming no size or quality actually pays — the
 * operator's declared default when it has one, else the raw rate — and the
 * client always sends `size: ''` / `quality: ''`, so base is exactly our
 * request. The two diverge in the live catalog: grok-imagine declares rate
 * 15,000 against a default of 60,000, and the node reserved 66,000 (= default,
 * grossed up) while this floor priced 16,500 — a 4x under-lock that unlocked a
 * row the payer could not afford, bouncing at the post-reserve check. Verified
 * against real `ticket.max_price` on MainNet 2026-08-04; z-image-turbo settled
 * the default-vs-cap question by reserving 55,000 (its default) rather than
 * 880,000 (its cap).
 *
 * Route surfaces only: an in-loop `zs_image_*` tool price is a different axis,
 * priced by the settings-aware floor's image budget rather than folded in here.
 */
function cheapestImageRateMicroUsdc(info: ModelInfo): number {
  const pricing = modelImagePricing(info)
  const prices = [pricing.generate, pricing.edit]
    .filter((m) => m !== null && m.kind === 'route')
    .map((m) => m!.baseMicroUsdc)
    .filter((v) => v > 0)
  return prices.length > 0 ? Math.min(...prices) : 0
}

/**
 * INTRINSIC worst-case cost (µUSDC) of a FRESH, minimal-input turn on this
 * model — the lower bound on what using it costs, under ANY settings. 0 for a
 * genuinely free model (no token AND no image cost) or unknown rates. A paid
 * image model (token rates 0, a positive per-image rate) folds its cheapest
 * image surface into the floor so it is NOT treated as free.
 *
 * A model that OUTPUTS images dispatches to the dedicated `/v1/images/*` surface,
 * which bills rate-only and never bills tokens — so its token terms are zeroed
 * here, mirroring `deriveComposerReserveInputs`. Counts AND rates: zeroing the
 * counts alone would still bill the estimator's `RESERVE_MIN_INPUT_COUNT` (256)
 * floor against a non-null input rate, which this path never charges. This is
 * the one place the floor is allowed to SHRINK for a model class — the class
 * was over-locked, cheaper-per-image models locking while pricier ones stayed
 * open because a phantom output budget swamped the real rate gap.
 *
 * `bindingProducesImage` reads a model property, not a Settings value, so the
 * branch does not weaken the settings-independence below.
 *
 * Deliberately settings-INDEPENDENT, and must stay that way: this is what
 * `Affordability.isFree` reads, and `isFree` drives freeOnly routing plus the
 * funded free-model exclusion (operators/representative-model.ts,
 * operators/dispatch-candidates.ts). Fold the Settings image budget in here and
 * an image-tool-priced model with zero token rates would read as free whenever
 * the budget is Off — so Auto could route a freeOnly user to a paid model
 * because of an unrelated toggle. The settings-aware terms belong to
 * `freshTurnFloorMicroUsdc` alone.
 */
export function modelFloorMicroUsdc(
  info: ModelInfo | null | undefined,
  feeBps: number | null | undefined,
): bigint {
  if (!info) return 0n
  const imageRateMicro = cheapestImageRateMicroUsdc(info)
  // Free only when BOTH the token rates and the image surface are free — a
  // token-only check would classify an image-priced model as free.
  if (isFreeModelInfo(info) && imageRateMicro === 0) return 0n
  // Dedicated /v1/images/* dispatch: rate-only, no token terms. See the doc above.
  const producesImage = bindingProducesImage(info.outputModalities)
  return estimateMaxSpendMicroUsdc({
    inputTokens: 0,
    maxOutputTokens: producesImage
      ? 0
      : deriveMaxOutputTokens(info.contextWindow, info.maxOutputTokens),
    contextWindow: producesImage ? null : (info.contextWindow ?? null),
    carriesTools: false,
    maxToolIterations: 0,
    toolHeadroomPerIteration: 0,
    inputUsdPer1m: producesImage ? 0 : info.inputUsdPer1m,
    outputUsdPer1m: producesImage ? 0 : info.outputUsdPer1m,
    protocolFeeBps: feeBps,
    // One image surface at its per-image rate — mirrors the node adding the
    // dedicated /v1/images/* cost to MaxPrice for an image-generation turn.
    image:
      imageRateMicro > 0 ? { perTool: [{ perImageMicroUsdc: imageRateMicro, images: 1 }] } : null,
  })
}

/**
 * The CONVERSATION-INDEPENDENT inputs that shape a turn's escrow: the operator's
 * advertised builtin tools plus the live Settings the composer's estimate reads.
 * Everything conversation-dependent (projected input, context-driven output
 * growth) is deliberately absent — that residual is what separates "unlocked in
 * the picker" from "sendable in this conversation".
 */
export interface FreshTurnSettings {
  /** The tools the serving operator advertises for this model — a picker row's
   *  `defaultBuiltinTools`, or `sel.builtinTools` for the committed selection. */
  builtinTools: readonly ZsBuiltinToolEntry[]
  maxImages: number
  webSearchEnabled: boolean
  docsToolEnabled: boolean
  /** UTF-8 bytes of the connector definitions a turn would offer (0 without connectors). */
  connectorToolBytes?: number
}

/**
 * The SETTINGS-AWARE fresh-turn floor: what a no-conversation turn on this model
 * costs under the user's current Settings. Runs the composer gate's own
 * estimator with `inputTokens: 0`, so the tool-loop headroom, the in-loop image
 * budget and the web-search toggle price the picker exactly as they price the
 * send. Without `settings` it degrades to the intrinsic floor (today's
 * behaviour) — the fail-soft for call sites that can't name an operator.
 *
 * The `max` is NOT defensive rounding. The two terms answer different questions
 * and both are genuine lower bounds, and there are two inputs where the
 * configured estimate legitimately lands BELOW the intrinsic floor:
 *   1. Long-context tiering — the intrinsic floor never passes the long-context
 *      fields, so it always prices at base rates; the configured path tiers on
 *      the SIZED reserve, and `ModelInfo` carries no invariant that the
 *      long-context rates exceed the base ones.
 *   2. A model with a positive `imageRateMicroUsdc` but no declared `image`
 *      output modality: the in-loop branch reads only the *tool* image rates, so
 *      it prices zero images where the intrinsic floor prices one.
 * Clamping keeps today's floor a hard lower bound for every model — the floor
 * only ever grows or holds.
 *
 * The dedicated `/v1/images/*` path used to be a third such input; it no longer
 * is, because `modelFloorMicroUsdc` now zeroes the token terms for that class
 * too. Both sides price it rate-only, and the clamp is inert rather than
 * lossy there: intrinsic takes the `min` of the positive gen/edit rates while
 * the configured mirror takes the `max` of the SERVED ones — and a positive
 * rate always implies served (`servesImageGen`/`servesImageEdit` in
 * stream/operator-details.ts) — so configured ≥ intrinsic for every dedicated
 * image model.
 */
export function freshTurnFloorMicroUsdc(
  info: ModelInfo | null | undefined,
  feeBps: number | null | undefined,
  settings?: FreshTurnSettings | null,
): bigint {
  const intrinsic = modelFloorMicroUsdc(info, feeBps)
  if (!info || !settings) return intrinsic
  const configured = estimateTurnMaxSpendMicroUsdc({
    modelInfo: info,
    builtinTools: settings.builtinTools,
    maxImages: settings.maxImages,
    webSearchEnabled: settings.webSearchEnabled,
    docsToolEnabled: settings.docsToolEnabled,
    connectorToolBytes: settings.connectorToolBytes,
    // Fresh turn: no conversation input (the estimator's reserve-minimum floor
    // applies) and the model's own derived max-output budget — the same
    // expression the composer's context projection uses.
    inputTokens: 0,
    maxOutputTokens: deriveMaxOutputTokens(info.contextWindow, info.maxOutputTokens),
    feeBps,
  })
  return configured > intrinsic ? configured : intrinsic
}

/**
 * Whether the user can afford a fresh turn on this model, under the current
 * Settings.
 * - spendable unknown (null — still loading) → affordable, so rows don't
 *   flicker-disable during balance load; the send gate backstops.
 * - genuinely free model (0 floor — no token AND no image cost) → always
 *   affordable, even at $0.
 * - else → spendable ≥ the model's settings-aware fresh-turn floor. This is what
 *   keeps a paid IMAGE model (token-free but per-image-priced) out of the
 *   free-at-$0 set — the floor folds its image cost in, so Auto never routes a
 *   $0 trial user to it (it resolves to null → the add-funds block) and the
 *   picker marks it unaffordable.
 *
 * The loading tolerances are checked BEFORE any settings read, so no Settings
 * value can turn an unknown balance or an unknown model into a lock.
 */
export function isModelAffordable(
  info: ModelInfo | null | undefined,
  spendableMicroUsdc: bigint | null,
  feeBps: number | null | undefined,
  settings?: FreshTurnSettings | null,
): boolean {
  if (spendableMicroUsdc === null) return true
  if (!info) return true
  return spendableMicroUsdc >= freshTurnFloorMicroUsdc(info, feeBps, settings)
}

export interface Affordability {
  /** Spendable USDC (µ), or null while the balance is unknown/loading. */
  spendableMicroUsdc: bigint | null
  feeBps: number | null
  /**
   * Can the user afford a fresh turn on this model right now, under the current
   * Settings? Pass the serving operator's advertised tools (a picker row's
   * `defaultBuiltinTools`, or `sel.builtinTools`) so the tool-loop headroom and
   * the in-loop image budget price the lock the same way they price the send.
   * Omit them and the check falls back to the intrinsic floor.
   */
  isAffordable: (
    info: ModelInfo | null | undefined,
    builtinTools?: readonly ZsBuiltinToolEntry[],
  ) => boolean
  /** Balance resolved to $0 spendable — a free-trial / unfunded user. */
  freeOnly: boolean
  /**
   * Balance resolved to a POSITIVE spendable amount — a funded account.
   * Deliberately not `!freeOnly`: while the balance is still loading
   * (`spendableMicroUsdc === null`) BOTH are false, so a mid-load turn keeps
   * the unrestricted candidate set instead of flickering into a paid-only pick.
   * Auto reads this to drop free models from a funded user's candidate pool.
   */
  funded: boolean
  /**
   * Costs the user nothing to run — no token AND no per-image charge. Thin
   * wrapper over `modelFloorMicroUsdc` (itself `isFreeModelInfo` + the image
   * surface), NOT a parallel free-model check: `isFreeModelInfo` reads token
   * rates only, and a dedicated image model carries its cost in
   * `imageRateMicroUsdc`, so a bare call would mark a PAID image model free.
   * Unknown rates (`info == null`) are treated as not-free — never exclude a
   * model whose price we can't see.
   */
  isFree: (info: ModelInfo | null | undefined) => boolean
}

export function useAffordability(): Affordability {
  const payer = usePayer()
  const { rail } = payer
  const { usdcBaseUnits } = useAccountBalance(payer.address, rail)
  const { feeBps } = useProtocolFeeBps()
  // The conversation-independent Settings the composer's estimate reads. All
  // three are `useState` + change-event hooks, so a Settings flip re-renders
  // here and re-identifies `afford` — which is what re-locks the picker rows
  // and re-publishes the non-React `affordabilitySnapshot` (sync-active-binding)
  // without a reload.
  const maxImages = useMaxImagesPerRequest()
  const webSearchEnabled = useWebSearchEnabled()
  const docsToolEnabled = useDocsToolEnabled()
  const connectorToolBytes = useConnectorToolDefinitionBytes()
  const spendableMicroUsdc = useMemo(
    () =>
      usdcBaseUnits === null
        ? null
        : railSpendableMicroUsdc(rail, usdcBaseUnits, getLastSeenAlgoUSDPrice()),
    [usdcBaseUnits, rail],
  )
  return useMemo(
    () => ({
      spendableMicroUsdc,
      feeBps,
      isAffordable: (
        info: ModelInfo | null | undefined,
        builtinTools?: readonly ZsBuiltinToolEntry[],
      ) =>
        isModelAffordable(info, spendableMicroUsdc, feeBps, {
          builtinTools: builtinTools ?? [],
          maxImages,
          webSearchEnabled,
          docsToolEnabled,
          connectorToolBytes,
        }),
      freeOnly: spendableMicroUsdc !== null && spendableMicroUsdc <= 0n,
      funded: spendableMicroUsdc !== null && spendableMicroUsdc > 0n,
      // Intrinsic floor, NOT the settings-aware one — see `modelFloorMicroUsdc`.
      // Free-ness must never move because a toggle moved.
      isFree: (info: ModelInfo | null | undefined) =>
        info != null && modelFloorMicroUsdc(info, feeBps) === 0n,
    }),
    [spendableMicroUsdc, feeBps, maxImages, webSearchEnabled, docsToolEnabled, connectorToolBytes],
  )
}
