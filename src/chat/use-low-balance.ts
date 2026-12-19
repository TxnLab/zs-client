import { useMemo } from 'react'

import { useProtocolFeeBps } from '../algorand/use-settlement-fee'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price'
import { railSpendableMicroUsdc } from '../funding/spendable'
import { useAccountBalance } from '../funding/use-account-balance'
import type { Rail } from '../rail/rail'
import { bindingProducesImage } from '../operators/auto-mode-binding'
import {
  modelImagePricing,
  type ZsBuiltinToolEntry,
  type ModelInfo,
} from '../stream/operator-details'
import {
  ZS_IMAGE_EDIT_TOOL,
  ZS_IMAGE_GENERATION_TOOL,
  useMaxImagesPerRequest,
} from '../stream/image-tool-budget'
import { isWebToolOffered, useWebSearchEnabled } from '../stream/web-search-toggle'
import { useDocsToolEnabled } from '../stream/docs-tool-toggle'
import { useConnectorToolDefinitionBytes } from '../connectors/use-connector-tools'
import { decideLowBalance, type LowBalanceTier } from './low-balance'
import { estimateMaxSpendMicroUsdc, type ImageMaxSpendTerm } from './max-spend'

/**
 * Composer-scoped low-balance derivation — the model-relative warning + gate.
 * Composes the suppressed USDC balance, the emergency-reserve carve-out, the
 * catalog rates, the context-gate projection, and the protocol fee into a
 * worst-case max-spend estimate, then maps `spendable` against it into a
 * three-band tier.
 *
 * Reads the SAME settlement-window-suppressed balance the sidebar shows
 * (`useAccountBalance`), so nothing flaps mid-turn while `max_price` is out on
 * escrow. The composer estimate is deliberately advisory; the exact
 * `ticket.max_price` check (the SDK's spend guard, funding/zs-spend-guard.ts)
 * is the authority.
 *
 * Governing principle: the estimate MIRRORS the escrow's inputs, it does not
 * conservatively guess at them. Where `pipeline.ts` reads a value to
 * size the reserve, this hook reads the same value — `deriveComposerReserveInputs`
 * mirrors `pipeline.ts`'s tool-offer and image-budget derivation. Conservatism
 * belongs in the ceil-division bias and the post-reserve check, not in constants.
 */

export interface UseLowBalanceParams {
  /** Payer address; null disables the derivation (tier stays `ok`). */
  address: string | null
  /** The rail `address` pays on, which decides what of its USDC is spendable. */
  rail?: Rail
  /** Resolved selection ModelInfo — carries the per-1M rates + image fields. */
  modelInfo: ModelInfo | null
  /** Built-in tools the resolved node advertises (`sel.builtinTools`). Mirrors the
   *  wire's `builtin_tools[]`, so `carriesTools` and the in-loop image term size
   *  the reserve in parity with `pipeline.ts` (no second fetch). */
  builtinTools: readonly ZsBuiltinToolEntry[]
  /** Projected next-turn input tokens (context-gate projection). */
  inputTokens: number
  /** Worst-case output budget (context-gate `deriveMaxOutputTokens`). */
  maxOutputTokens: number
  /** The composer's copy of the connector guardrails decision
   *  (connectors/use-connector-guard.ts). Omitted ⇒ no guardrails apply, which
   *  is every build without connectors. */
  connectorGuard?: ComposerConnectorGuard
}

/** What the connector guardrails change about the next turn's wire body. */
export interface ComposerConnectorGuard {
  /** Connector tools may ride (their bytes count only then). */
  gatesPass: boolean
  /** The exfiltration rule drops the web tools. */
  webToolsSuppressed: boolean
  /** Bytes of the model-side status block the turn carries (connectors/guardrails.ts). */
  statusBytes?: number
}

export interface UseLowBalanceResult {
  tier: LowBalanceTier
  lowBalanceGate: boolean
  lowBalanceWarning: boolean
  estimatedMaxSpendMicroUsdc: bigint
  spendableMicroUsdc: bigint | null
}

export interface ComposerReserveInputs {
  /** True when the next turn dispatches to the dedicated `/v1/images/*` surface
   *  (an image-output model). That path carries no tool loop and bills rate-only,
   *  so `carriesTools` is false and the token terms are zeroed by the caller. */
  producesImage: boolean
  /** Whether the composer turn carries any builtin tool on the wire — the tool-
   *  loop headroom term enters the reserve iff this is true. Mirrors
   *  `bodyHasTools(wireTools)`: false when the model declares `toolUse:false`, or
   *  the operator advertises no builtin tools, or the only advertised tools are
   *  image tools that end up unbudgeted/unpriced. */
  carriesTools: boolean
  /** Additive per-surface image cost for the turn, or null when the turn prices no
   *  images (budget Off / non-image model / no offered image tool). */
  image: ImageMaxSpendTerm | null
  /** Input tokens the connector tool definitions (and the connectors status
   *  block in the system message) add to the reserve's input bound: the bound
   *  counts every body byte at 2 bytes per token, `tools[]` included, so the
   *  estimate counts the same bytes the same way. */
  clientToolInputTokens: number
}

/**
 * Pure mirror of `pipeline.ts`'s tool-offer + image-budget derivation, producing
 * the reserve-shaping inputs the composer's max-spend estimate needs. Exported so
 * it can be unit-tested without a React tree.
 *
 * The `offered` list is the single source of truth for both `carriesTools` (does
 * the wire carry any tool) and the in-loop image term (which image tools are
 * priced this turn), exactly like `pipeline.ts` (line ~691/789): all tools drop
 * when `toolUse === false`; image tools drop when unbudgeted or unpriced.
 */
export function deriveComposerReserveInputs(params: {
  modelInfo: ModelInfo | null
  builtinTools: readonly ZsBuiltinToolEntry[]
  maxImages: number
  webSearchEnabled: boolean
  docsToolEnabled: boolean
  /** UTF-8 bytes of the connector definitions the turn offers (chat-connectors.ts). */
  connectorToolBytes?: number
  /** The connectors exfiltration rule drops the web tools this turn. */
  connectorSuppressed?: boolean
  /** UTF-8 bytes of the connectors status block (guardrails.ts). */
  connectorStatusBytes?: number
}): ComposerReserveInputs {
  const { modelInfo, maxImages, webSearchEnabled, docsToolEnabled } = params
  const connectorSuppressed = params.connectorSuppressed ?? false
  // `SelectedModelView.builtinTools` is always set in production (every resolver
  // path returns at least the frozen empty list); tolerate nullish defensively.
  const builtinTools = params.builtinTools ?? []
  const producesImage = bindingProducesImage(modelInfo?.outputModalities)

  if (producesImage) {
    // Dedicated `/v1/images/{generations,edits}` surface: `n = 1` billed at the
    // served route's own price (worst of gen/edit; the composer can't know
    // pre-send which the turn resolves to). No tool loop rides this path.
    //
    // `base` from `modelImagePricing`, NOT the raw `image_rate_micro_usdc`: base
    // is what a request naming no size or quality pays, and this client always
    // sends `size: ''` / `quality: ''`. Confirmed against the node's own
    // `ticket.max_price` on MainNet 2026-08-04 — it self-prices the image
    // reserve from the forwarded n/size/quality, and came back at the DEFAULT
    // (grok 66,000; z-image-turbo 55,000) rather than the raw rate or the cap.
    // Sharing the figure with the intrinsic floor is load-bearing: a split would
    // reopen the picker/composer gap, for the image class.
    const pricing = modelImagePricing(modelInfo)
    const genPrice = pricing.generate?.kind === 'route' ? pricing.generate.baseMicroUsdc : 0
    const editPrice = pricing.edit?.kind === 'route' ? pricing.edit.baseMicroUsdc : 0
    const perImage = Math.max(genPrice, editPrice)
    return {
      producesImage: true,
      carriesTools: false,
      image: perImage > 0 ? { perTool: [{ perImageMicroUsdc: perImage, images: 1 }] } : null,
      clientToolInputTokens: 0,
    }
  }

  // In-loop `/v1/responses` path. Mirror `pipeline.ts`: a model that declares
  // `toolUse:false` gets no tools at all; image tools are offered only when
  // budgeted (> 0) AND priced (> 0); web tools drop when the Web search toggle
  // is off or the connectors exfiltration rule suppresses them — through the
  // same `isWebToolOffered` the pipeline's `wireTools` filter calls. The
  // operator-advertised check is implicit in filtering
  // `builtinTools`. Keeping this filter identical to the pipeline's `wireTools`
  // filter is what keeps `carriesTools` (and thus the tool-loop headroom term)
  // in sync with the real escrow, which sizes itself from the wire body.
  const genRate = modelInfo?.imageToolRateMicroUsdc ?? 0
  const editRate = modelInfo?.imageEditToolRateMicroUsdc ?? 0
  const offerGen = maxImages > 0 && genRate > 0
  const offerEdit = maxImages > 0 && editRate > 0
  const offered =
    modelInfo?.toolUse === false
      ? []
      : builtinTools.filter((t) =>
          t.type === ZS_IMAGE_GENERATION_TOOL
            ? offerGen
            : t.type === ZS_IMAGE_EDIT_TOOL
              ? offerEdit
              : isWebToolOffered(t.type, { webSearchEnabled, connectorSuppressed }),
        )

  const perTool = offered.flatMap((t) => {
    if (t.type === ZS_IMAGE_GENERATION_TOOL)
      return [{ perImageMicroUsdc: genRate, images: maxImages }]
    if (t.type === ZS_IMAGE_EDIT_TOOL) return [{ perImageMicroUsdc: editRate, images: maxImages }]
    return []
  })

  // The client-executed zerosignal_docs tool rides the wire tools[] when offered
  // (tool-capable model + toggle on), but it deliberately does NOT drive the
  // tool-loop headroom term: WE run the retrieval and re-issue a fresh request,
  // which is measured and paid for on its own. Only the operator's zs_* builtins
  // in `offered` grow the serving side's context inside one reserve. This
  // matches `bodyDrivesServerSideToolGrowth`, which the real reserve now uses —
  // counting the docs tool here escrowed max_tool_iterations x
  // tool_headroom_per_iteration (80,000 tokens at the node's defaults) for a
  // server-side loop that cannot run, and disagreed with the proxy on the same
  // request. `docsToolEnabled` stays a parameter because the tool still affects
  // the wire body; it just doesn't affect headroom.
  void docsToolEnabled

  // Connector tools ride tools[] exactly when the pipeline offers them: a
  // tool-capable model on this path, with the vendor connected and switched on
  // (which the byte count already reflects — 0 otherwise). Like the docs tool
  // they take no tool-loop headroom, but unlike it their definitions are
  // thousands of tokens, so their bytes are counted into the input term.
  // (Docs and query_table definitions are still not counted — a known gap.)
  const connectorBytes = modelInfo?.toolUse === false ? 0 : (params.connectorToolBytes ?? 0)

  return {
    producesImage: false,
    carriesTools: offered.length > 0,
    image: perTool.length > 0 ? { perTool } : null,
    // The status block rides the system message whatever the model's tool
    // support: "unavailable with this model" is exactly the tool-less case.
    clientToolInputTokens: Math.ceil((connectorBytes + (params.connectorStatusBytes ?? 0)) / 2),
  }
}

export interface TurnMaxSpendParams {
  modelInfo: ModelInfo | null
  builtinTools: readonly ZsBuiltinToolEntry[]
  maxImages: number
  webSearchEnabled: boolean
  docsToolEnabled: boolean
  /** UTF-8 bytes of the connector definitions the turn offers. */
  connectorToolBytes?: number
  /** The connectors exfiltration rule drops the web tools this turn. */
  connectorSuppressed?: boolean
  /** UTF-8 bytes of the connectors status block the turn carries. */
  connectorStatusBytes?: number
  /** Projected next-turn input tokens. 0 for a FRESH turn (the picker's floor —
   *  see `freshTurnFloorMicroUsdc`), where the estimator's reserve-minimum floor
   *  is the operative input count. */
  inputTokens: number
  /** Worst-case output budget (`deriveMaxOutputTokens`). */
  maxOutputTokens: number
  /** Protocol fee (basis points) the escrow grosses the reserve up by. */
  feeBps: number | null | undefined
}

/**
 * Worst-case max-spend (µUSDC) of ONE turn — the pure core of the composer's
 * low-balance gate, extracted so the picker's affordability floor can price a
 * FRESH turn through the exact same terms (`inputTokens: 0`). Sharing one
 * function rather than two parallel derivations is what keeps the residual
 * difference between "unlocked in the picker" and "sendable in the composer"
 * to the conversation-dependent inputs alone — the same drift-proofing as
 * `resolveRepresentativeRow` / `resolveFreeQuotaApplies`.
 */
export function estimateTurnMaxSpendMicroUsdc({
  modelInfo,
  builtinTools,
  maxImages,
  webSearchEnabled,
  docsToolEnabled,
  connectorToolBytes,
  connectorSuppressed,
  connectorStatusBytes,
  inputTokens,
  maxOutputTokens,
  feeBps,
}: TurnMaxSpendParams): bigint {
  const { producesImage, carriesTools, image, clientToolInputTokens } = deriveComposerReserveInputs(
    {
      modelInfo,
      builtinTools,
      maxImages,
      webSearchEnabled,
      docsToolEnabled,
      connectorToolBytes,
      connectorSuppressed,
      connectorStatusBytes,
    },
  )
  return estimateMaxSpendMicroUsdc({
    // The dedicated `/v1/images/*` reserve sends max_output_tokens = 0 and bills
    // rate-only — no token terms enter its max_price, whatever input_count it
    // carries. Zero the token counts AND the token rates
    // so the estimate is exactly the image term grossed up by the fee: zeroing
    // the counts alone would still bill the `RESERVE_MIN_INPUT_COUNT` (256) floor
    // at a non-null input rate, which this path never charges.
    inputTokens: producesImage ? 0 : inputTokens + clientToolInputTokens,
    maxOutputTokens: producesImage ? 0 : maxOutputTokens,
    // `contextWindow` is now ONLY the cap on the reserve input term
    // (`context_window − maxOutputTokens`), not the input itself — the reserve is
    // sized from `inputTokens` (+ tool headroom) and capped here. Absent on the
    // dedicated path (no token terms to cap).
    contextWindow: producesImage ? null : (modelInfo?.contextWindow ?? null),
    // Tool-loop headroom: the operator's advertised /v1/zs/details values, which
    // the estimator reads as the SDK's reserve does (toolLoopSizing) so the
    // preview matches the real escrow. `carriesTools` false ⇒ the term never
    // enters.
    carriesTools,
    maxToolIterations: modelInfo?.maxToolIterations,
    toolHeadroomPerIteration: modelInfo?.toolHeadroomPerIteration,
    inputUsdPer1m: producesImage ? 0 : modelInfo?.inputUsdPer1m,
    outputUsdPer1m: producesImage ? 0 : modelInfo?.outputUsdPer1m,
    // Long-context (surcharge) tier: previews the high price when a >threshold
    // prompt would cross the operator's cliff. Omitted on the dedicated image
    // path (no token terms to tier).
    longContextThresholdTokens: producesImage ? undefined : modelInfo?.longContextThresholdTokens,
    longContextInputUsdPer1m: producesImage ? undefined : modelInfo?.longContextInputUsdPer1m,
    longContextOutputUsdPer1m: producesImage ? undefined : modelInfo?.longContextOutputUsdPer1m,
    protocolFeeBps: feeBps,
    image,
  })
}

export function useLowBalance({
  address,
  rail = 'algorand',
  modelInfo,
  builtinTools,
  inputTokens,
  maxOutputTokens,
  connectorGuard,
}: UseLowBalanceParams): UseLowBalanceResult {
  const { usdcBaseUnits } = useAccountBalance(address, rail)
  const { feeBps } = useProtocolFeeBps()
  // Live per-request image budget — re-renders on a Settings change, so the tier
  // re-derives the in-loop image term when the user flips the setting.
  const maxImages = useMaxImagesPerRequest()
  // Live web-search toggle — when off, web tools drop from the estimate's
  // `offered` list so `carriesTools` (and its tool-loop headroom) matches the
  // shrunken escrow. Re-renders on a Settings change like the image budget.
  const webSearchEnabled = useWebSearchEnabled()
  // Live docs-tool toggle. Note it does NOT feed `carriesTools`: the docs tool
  // is caller-executed, so it drives no server-side context growth and takes no
  // tool-loop headroom (see deriveComposerReserveInputs). Kept as an input
  // because it still affects which tools ride the wire.
  const docsToolEnabled = useDocsToolEnabled()
  // The connector definitions the next turn would offer, from the same per-tab
  // cache the pipeline builds tools[] from. 0 in builds without connectors.
  const liveConnectorToolBytes = useConnectorToolDefinitionBytes()
  // The guardrails can refuse the connector tools (model denylist, attested
  // gate), and then their definitions don't ride; they can also drop the web
  // tools and add the status block. All mirror the pipeline's per-attempt
  // decision.
  const connectorToolBytes = connectorGuard?.gatesPass === false ? 0 : liveConnectorToolBytes
  const connectorSuppressed = connectorGuard?.webToolsSuppressed ?? false
  const connectorStatusBytes = connectorGuard?.statusBytes ?? 0

  const estimatedMaxSpendMicroUsdc = useMemo(() => {
    return estimateTurnMaxSpendMicroUsdc({
      modelInfo,
      builtinTools,
      maxImages,
      webSearchEnabled,
      docsToolEnabled,
      connectorToolBytes,
      connectorSuppressed,
      connectorStatusBytes,
      inputTokens,
      maxOutputTokens,
      feeBps,
    })
  }, [
    inputTokens,
    maxOutputTokens,
    modelInfo,
    builtinTools,
    maxImages,
    webSearchEnabled,
    docsToolEnabled,
    connectorToolBytes,
    connectorSuppressed,
    connectorStatusBytes,
    feeBps,
  ])

  // Read the persisted last-seen ALGO/USD rate on each render (changes rarely;
  // a balance-driven re-render re-reads it). null ⇒ cold-start floor reserve.
  const spendableMicroUsdc = useMemo(
    () =>
      usdcBaseUnits === null
        ? null
        : railSpendableMicroUsdc(rail, usdcBaseUnits, getLastSeenAlgoUSDPrice()),
    [usdcBaseUnits, rail],
  )

  const tier: LowBalanceTier =
    // Don't gate on an unknown balance (loading / no address) — the onboarding
    // $0 gate owns the unfunded case, and the post-reserve check backstops.
    spendableMicroUsdc === null
      ? 'ok'
      : decideLowBalance({
          spendable: spendableMicroUsdc,
          estimatedMaxSpend: estimatedMaxSpendMicroUsdc,
        })

  return {
    tier,
    lowBalanceGate: tier === 'gate',
    lowBalanceWarning: tier === 'warn',
    estimatedMaxSpendMicroUsdc,
    spendableMicroUsdc,
  }
}
