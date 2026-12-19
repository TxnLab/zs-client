import { describe, expect, it } from 'vitest'

import {
  freshTurnFloorMicroUsdc,
  isModelAffordable,
  modelFloorMicroUsdc,
  type FreshTurnSettings,
} from './model-affordability'
import { estimateTurnMaxSpendMicroUsdc } from './use-low-balance'
import { deriveMaxOutputTokens } from '../stream/config'
import { ZS_IMAGE_GENERATION_TOOL } from '../stream/image-tool-budget'
import { ZS_WEB_SEARCH_TOOL } from '../stream/web-search-toggle'
import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details'

const free = { inputUsdPer1m: 0, outputUsdPer1m: 0 } as ModelInfo
const paid = {
  inputUsdPer1m: 1,
  outputUsdPer1m: 5,
  contextWindow: 8192,
  maxOutputTokens: 4096,
} as ModelInfo
// A dedicated image model: token rates are 0 (it charges per image via
// imageRateMicroUsdc), so a token-only free check would wrongly call it free.
const paidImage = {
  inputUsdPer1m: 0,
  outputUsdPer1m: 0,
  contextWindow: 8192,
  maxOutputTokens: 4096,
  outputModalities: ['image'],
  imageRateMicroUsdc: 55_000,
  servesImageGen: true,
} as ModelInfo
// A hypothetical free image model (0 per-image rate) — genuinely free.
const freeImage = {
  inputUsdPer1m: 0,
  outputUsdPer1m: 0,
  outputModalities: ['image'],
  imageRateMicroUsdc: 0,
  servesImageGen: true,
} as ModelInfo

// --- live dedicated-image shapes (verbatim /v1/zs/details, MainNet 2026-08-04) --
// Transcribed from the real catalog rather than invented, because an invented
// shape is exactly what went wrong here: the first version of this fixture gave
// both models non-zero token rates on the strength of a report's framing, and
// the real zimage/grok declare none. Keep these faithful to the wire.

// No default, no cap, no window, zero token rates: its raw rate IS its price.
const zimageLive = {
  inputUsdPer1m: 0,
  outputUsdPer1m: 0,
  inputModalities: ['text'],
  outputModalities: ['image'],
  imageRateMicroUsdc: 50_000,
  servesImageGen: true,
} as ModelInfo
// Declares a default 4x its raw rate (and a cap equal to that default). The
// figure that matters is 60_000, not 15_000 — the node reserved 66_000.
const grokLive = {
  inputUsdPer1m: 0,
  outputUsdPer1m: 0,
  contextWindow: 8_000,
  inputModalities: ['text', 'image'],
  outputModalities: ['image'],
  imageRateMicroUsdc: 15_000,
  imageEditRateMicroUsdc: 15_000,
  imageDefaultMicroUsdc: 60_000,
  imageEditDefaultMicroUsdc: 60_000,
  imageCapMicroUsdc: 60_000,
  imageEditCapMicroUsdc: 60_000,
  servesImageGen: true,
  servesImageEdit: true,
} as ModelInfo
// The one live model that IS token-priced (output $5/1M) with no declared
// window — the shape this fix targets, and the discriminator for
// default-vs-cap: default 50_000 against a 16x cap of 800_000.
const zTurboLive = {
  inputUsdPer1m: 0,
  outputUsdPer1m: 5,
  inputModalities: ['text'],
  outputModalities: ['image'],
  imageRateMicroUsdc: 50_000,
  imageDefaultMicroUsdc: 50_000,
  imageCapMicroUsdc: 800_000,
  servesImageGen: true,
} as ModelInfo
// Declares the image modality but prices no image surface, while carrying token
// rates. Pins the `isFree` widening the token-zeroing implies: the dedicated
// route bills rate-only, so a 0-rate route genuinely costs nothing to run.
const imageModalityNoImageRate = {
  inputUsdPer1m: 1,
  outputUsdPer1m: 5,
  outputModalities: ['image'],
} as ModelInfo

// --- settings-aware floor fixtures ------------------------------------------

const tool = (type: string): ZsBuiltinToolEntry => ({ type })
const GEN = tool(ZS_IMAGE_GENERATION_TOOL)
const WEB = tool(ZS_WEB_SEARCH_TOOL)
const OTHER = tool('zs_some_other_tool')

// A paid text model whose operator advertises the tool loop AND prices the
// in-loop image tools. Context window is deliberately huge so the reserve's
// `contextWindow − maxOutput` cap never binds on the headroom term.
const paidWithTools = {
  inputUsdPer1m: 1,
  outputUsdPer1m: 5,
  contextWindow: 1_000_000,
  maxOutputTokens: 4096,
  maxToolIterations: 20,
  toolHeadroomPerIteration: 4000,
  imageToolRateMicroUsdc: 50_000,
  toolUse: true,
} as ModelInfo
// Same model, but declaring it can't run tools at all — immune to every tool
// and image-budget term (pipeline.ts drops the whole tools[] for it).
const paidNoTools = { ...paidWithTools, toolUse: false } as ModelInfo
// Token-free, and prices no image tool. Stays affordable at $0 no matter what
// the settings say — the free-trial send path.
const freeWithTools = { inputUsdPer1m: 0, outputUsdPer1m: 0, toolUse: true } as ModelInfo
// Token-free but the operator PRICES the in-loop image tools. The two floors
// must disagree here: intrinsically free, not free to run with the budget on.
const freeTokensPaidImageTool = {
  inputUsdPer1m: 0,
  outputUsdPer1m: 0,
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  maxToolIterations: 20,
  toolHeadroomPerIteration: 4000,
  imageToolRateMicroUsdc: 50_000,
  toolUse: true,
} as ModelInfo
// contextWindow === maxOutputTokens ⇒ the reserve input cap is 0, so no tool
// headroom can enter however many tools ride.
const paidCapped = {
  inputUsdPer1m: 1,
  outputUsdPer1m: 5,
  contextWindow: 4096,
  maxOutputTokens: 4096,
  maxToolIterations: 20,
  toolHeadroomPerIteration: 4000,
  imageToolRateMicroUsdc: 50_000,
  toolUse: true,
} as ModelInfo

const settings = (over: Partial<FreshTurnSettings> = {}): FreshTurnSettings => ({
  builtinTools: [],
  maxImages: 0,
  webSearchEnabled: false,
  docsToolEnabled: false,
  ...over,
})

/** Every conversation-independent settings combination the floor can see. */
const ALL_SETTINGS: FreshTurnSettings[] = [0, 1, 8].flatMap((maxImages) =>
  [true, false].flatMap((webSearchEnabled) =>
    [true, false].flatMap((docsToolEnabled) =>
      [[], [GEN], [WEB], [GEN, WEB], [OTHER]].map((builtinTools) =>
        settings({ maxImages, webSearchEnabled, docsToolEnabled, builtinTools }),
      ),
    ),
  ),
)

describe('modelFloorMicroUsdc', () => {
  it('is 0 for a free model', () => {
    expect(modelFloorMicroUsdc(free, 200)).toBe(0n)
  })

  it('is positive for a paid model', () => {
    expect(modelFloorMicroUsdc(paid, 0)).toBeGreaterThan(0n)
  })

  it('grosses up by the protocol fee', () => {
    expect(modelFloorMicroUsdc(paid, 2000)).toBeGreaterThan(modelFloorMicroUsdc(paid, 0))
  })

  // Priced at zero input, a model billing input alone would read as free, and
  // Auto would route a $0 user to it.
  it('is positive for a model priced on input alone', () => {
    for (const outputUsdPer1m of [0, undefined]) {
      const inputOnly: ModelInfo = {
        inputModalities: ['text'],
        outputModalities: ['text'],
        inputUsdPer1m: 0.5,
        outputUsdPer1m: outputUsdPer1m as unknown as number,
        contextWindow: 128_000,
      }
      expect(modelFloorMicroUsdc(inputOnly, 200)).toBeGreaterThan(0n)
    }
  })

  it('is positive for a paid image model (per-image rate, not token rates)', () => {
    // Regression: a token-only free check would return 0 and mark it "free".
    expect(modelFloorMicroUsdc(paidImage, 0)).toBeGreaterThan(0n)
  })

  it('is 0 for a free image model (0 per-image rate)', () => {
    expect(modelFloorMicroUsdc(freeImage, 200)).toBe(0n)
  })

  it('prices a dedicated image model from its effective per-image price only', () => {
    // /v1/images/* bills per image and nothing else, so neither the declared
    // token rates nor the (phantom) output budget may enter the floor.
    const feeBps = 1000 // pfee, verified on-chain 2026-08-04
    const gross = (micro: bigint) => (micro * BigInt(10_000 + feeBps) + 9_999n) / 10_000n
    expect(modelFloorMicroUsdc(zimageLive, feeBps)).toBe(gross(50_000n))
    expect(modelFloorMicroUsdc(zTurboLive, feeBps)).toBe(gross(50_000n))
  })

  it('prices the DEFAULT, not the raw rate, when the operator declares one', () => {
    // The defect this closes: grok declares rate 15_000 against a default of
    // 60_000, and the client always requests unsized, so the default is what
    // the turn costs. Pricing the raw rate under-locked it 4x.
    const feeBps = 1000
    expect(modelFloorMicroUsdc(grokLive, feeBps)).toBe(66_000n)
    expect(modelFloorMicroUsdc(grokLive, feeBps)).not.toBe(16_500n)
  })

  it('does NOT price the cap when default and cap diverge', () => {
    // z-image-turbo caps 16x above its default. The node was observed reserving
    // the DEFAULT (55_000) and not the cap (880_000), so the floor must mirror
    // that or it would lock the model for nearly every user.
    expect(modelFloorMicroUsdc(zTurboLive, 1000)).toBe(55_000n)
  })

  it('is immune to contextWindow / maxOutputTokens for a dedicated image model', () => {
    const feeBps = 1000
    const widened = { ...zTurboLive, contextWindow: 1_000_000, maxOutputTokens: 200_000 }
    const narrowed = { ...zTurboLive, contextWindow: 4_096, maxOutputTokens: 512 }
    expect(modelFloorMicroUsdc(widened, feeBps)).toBe(modelFloorMicroUsdc(zTurboLive, feeBps))
    expect(modelFloorMicroUsdc(narrowed, feeBps)).toBe(modelFloorMicroUsdc(zTurboLive, feeBps))
  })

  it('treats a 0-rate dedicated image route as free even when token rates are set', () => {
    // Accepted widening of `isFree` that the token-zeroing implies: the route
    // bills rate-only, so a 0-rate one costs nothing. No such model exists in
    // today's catalog — pinned so the change is deliberate if one appears.
    expect(modelFloorMicroUsdc(imageModalityNoImageRate, 200)).toBe(0n)
  })
})

describe('modelFloorMicroUsdc — dedicated-image lock parity (live catalog)', () => {
  // The floor must equal what the NODE puts in ticket.max_price, because the
  // node self-prices the image reserve from the forwarded n/size/quality. Both
  // figures below were read off a real reserve on MainNet 2026-08-04 with
  // `[zs/reserve] ok`. Pinning them is what keeps the picker honest: an unlocked
  // row whose floor is under the node's price bounces at the post-reserve check.
  const feeBps = 1000

  it('matches the observed node max_price for every live dedicated image model', () => {
    expect(modelFloorMicroUsdc(grokLive, feeBps)).toBe(66_000n) // observed
    expect(modelFloorMicroUsdc(zTurboLive, feeBps)).toBe(55_000n) // observed
    expect(modelFloorMicroUsdc(zimageLive, feeBps)).toBe(55_000n) // = its displayed price
  })

  it('locks every image model at $0.05 spendable — no inversion', () => {
    // The reported defect: at this balance grok stayed UNLOCKED (floor 16_500)
    // while the cheaper-looking zimage locked. All three price above $0.05, so
    // all three must lock together.
    const SPENDABLE = 50_000n
    expect(isModelAffordable(zimageLive, SPENDABLE, feeBps)).toBe(false)
    expect(isModelAffordable(grokLive, SPENDABLE, feeBps)).toBe(false)
    expect(isModelAffordable(zTurboLive, SPENDABLE, feeBps)).toBe(false)
  })

  it('unlocks every image model at $0.21 spendable', () => {
    const SPENDABLE = 210_000n
    expect(isModelAffordable(zimageLive, SPENDABLE, feeBps)).toBe(true)
    expect(isModelAffordable(grokLive, SPENDABLE, feeBps)).toBe(true)
    expect(isModelAffordable(zTurboLive, SPENDABLE, feeBps)).toBe(true)
  })

  it('prices identically to the composer estimate — one figure, not two', () => {
    // The ruling's same-figure requirement. A floor/reserve split would reopen
    // the picker-vs-composer gap that sharing closed, for the image class: a row
    // could unlock and then bounce, or lock while the composer would have sent.
    const settings = {
      builtinTools: [],
      maxImages: 1,
      webSearchEnabled: true,
      docsToolEnabled: true,
    }
    for (const info of [zimageLive, grokLive, zTurboLive]) {
      expect(freshTurnFloorMicroUsdc(info, feeBps, settings)).toBe(
        modelFloorMicroUsdc(info, feeBps),
      )
    }
  })

  it('orders the lock boundary by displayed price, cheapest unlocking first', () => {
    // The property a user can actually check by reading the picker: the row
    // priced $0.055 must never lock while the row priced $0.066 stays open.
    expect(modelFloorMicroUsdc(zimageLive, feeBps)).toBeLessThan(
      modelFloorMicroUsdc(grokLive, feeBps),
    )
    const between = modelFloorMicroUsdc(grokLive, feeBps) - 1n
    expect(isModelAffordable(zimageLive, between, feeBps)).toBe(true)
    expect(isModelAffordable(grokLive, between, feeBps)).toBe(false)
  })
})

describe('freshTurnFloorMicroUsdc', () => {
  const MODELS = [
    free,
    paid,
    paidImage,
    freeImage,
    paidWithTools,
    paidNoTools,
    freeWithTools,
    freeTokensPaidImageTool,
    paidCapped,
    zimageLive,
    grokLive,
    zTurboLive,
    imageModalityNoImageRate,
  ]

  it('never falls below the intrinsic floor, for any model under any settings', () => {
    // The floor only ever grows or holds — settings terms are additive, and the
    // clamp absorbs the two paths where the composer mirror legitimately prices
    // lower (long-context tiering, and a dedicated image rate on a model with no
    // declared image modality). The dedicated-image path is no longer one of
    // them: both sides now price it rate-only.
    for (const info of MODELS) {
      const intrinsic = modelFloorMicroUsdc(info, 200)
      for (const s of ALL_SETTINGS) {
        expect(freshTurnFloorMicroUsdc(info, 200, s)).toBeGreaterThanOrEqual(intrinsic)
      }
    }
  })

  it('degrades to the intrinsic floor when no settings are supplied', () => {
    expect(freshTurnFloorMicroUsdc(paidWithTools, 200)).toBe(
      modelFloorMicroUsdc(paidWithTools, 200),
    )
    expect(freshTurnFloorMicroUsdc(paidWithTools, 200, null)).toBe(
      modelFloorMicroUsdc(paidWithTools, 200),
    )
  })

  it('is 0 for an unknown model', () => {
    expect(freshTurnFloorMicroUsdc(null, 200, settings({ maxImages: 8 }))).toBe(0n)
  })

  it('grows monotonically with the image budget (Off → 1 → 8)', () => {
    const at = (maxImages: number) =>
      freshTurnFloorMicroUsdc(paidWithTools, 200, settings({ maxImages, builtinTools: [GEN] }))
    expect(at(0)).toBeLessThan(at(1))
    expect(at(1)).toBeLessThan(at(8))
    // The estimator sums the image terms additively before the single fee
    // gross-up, so the 1 → 8 delta is exactly 7 more images at the tool rate.
    expect(at(8) - at(1)).toBe((7n * 50_000n * 10_200n) / 10_000n)
  })

  it('drops the image tool entirely when the budget is Off', () => {
    // Budget 0 ⇒ the tool is never offered ⇒ no image term AND no tool headroom,
    // identical to the operator advertising no tools at all.
    expect(
      freshTurnFloorMicroUsdc(paidWithTools, 200, settings({ maxImages: 0, builtinTools: [GEN] })),
    ).toBe(freshTurnFloorMicroUsdc(paidWithTools, 200, settings({ maxImages: 8 })))
  })

  it('adds the tool-loop headroom once any tool rides the wire', () => {
    // Fee 0 so the delta is exact: the estimator ceil-divides the SUMMED base,
    // so a grossed-up difference carries a rounding remainder.
    const bare = freshTurnFloorMicroUsdc(paidWithTools, 0, settings())
    const withWeb = freshTurnFloorMicroUsdc(
      paidWithTools,
      0,
      settings({ builtinTools: [WEB], webSearchEnabled: true }),
    )
    // 20 iterations × 4000 tokens of headroom replace the 256-token reserve
    // minimum, billed at $1/1M input.
    expect(withWeb - bare).toBe(80_000n - 256n)
  })

  it('drops the web tools — and their headroom — when the toggle is off', () => {
    expect(
      freshTurnFloorMicroUsdc(
        paidWithTools,
        200,
        settings({ builtinTools: [WEB], webSearchEnabled: false }),
      ),
    ).toBe(freshTurnFloorMicroUsdc(paidWithTools, 200, settings()))
  })

  it('still carries headroom for a non-web tool when web search is off', () => {
    expect(
      freshTurnFloorMicroUsdc(
        paidWithTools,
        200,
        settings({ builtinTools: [OTHER], webSearchEnabled: false }),
      ),
    ).toBeGreaterThan(freshTurnFloorMicroUsdc(paidWithTools, 200, settings()))
  })

  it('is immune to every settings term for a model declaring toolUse:false', () => {
    for (const s of ALL_SETTINGS) {
      expect(freshTurnFloorMicroUsdc(paidNoTools, 200, s)).toBe(
        modelFloorMicroUsdc(paidNoTools, 200),
      )
    }
  })

  it('leaves a dedicated image-output model unaffected by the image budget', () => {
    // The `/v1/images/*` path bills n = 1 at the route's own rate and ignores the
    // in-loop budget entirely.
    const off = freshTurnFloorMicroUsdc(
      paidImage,
      200,
      settings({ maxImages: 0, builtinTools: [GEN] }),
    )
    const eight = freshTurnFloorMicroUsdc(
      paidImage,
      200,
      settings({ maxImages: 8, builtinTools: [GEN] }),
    )
    expect(off).toBe(eight)
    expect(off).toBe(modelFloorMicroUsdc(paidImage, 200))
  })

  it('adds no headroom when the context-window cap leaves no room', () => {
    // contextWindow − maxOutput === 0 caps the reserve input at 0 on both paths,
    // so the tool loop costs nothing however many tools ride…
    const intrinsic = modelFloorMicroUsdc(paidCapped, 0)
    expect(
      freshTurnFloorMicroUsdc(
        paidCapped,
        0,
        settings({ builtinTools: [WEB, OTHER], webSearchEnabled: true }),
      ),
    ).toBe(intrinsic)
    // …but the image term is priced per image, not per token, so the cap does
    // not suppress it.
    expect(
      freshTurnFloorMicroUsdc(paidCapped, 0, settings({ maxImages: 8, builtinTools: [GEN] })),
    ).toBe(intrinsic + 8n * 50_000n)
  })

  it('equals the composer gate estimate for a fresh turn (one shared estimator)', () => {
    // The pin: floor and composer must price a fresh turn identically. Fails
    // loudly the moment anyone re-forks the two derivations.
    const s = settings({ maxImages: 8, builtinTools: [GEN, WEB], webSearchEnabled: true })
    const composer = estimateTurnMaxSpendMicroUsdc({
      modelInfo: paidWithTools,
      builtinTools: s.builtinTools,
      maxImages: s.maxImages,
      webSearchEnabled: s.webSearchEnabled,
      docsToolEnabled: s.docsToolEnabled,
      inputTokens: 0,
      maxOutputTokens: deriveMaxOutputTokens(
        paidWithTools.contextWindow,
        paidWithTools.maxOutputTokens,
      ),
      feeBps: 200,
    })
    expect(composer).toBeGreaterThan(modelFloorMicroUsdc(paidWithTools, 200))
    expect(freshTurnFloorMicroUsdc(paidWithTools, 200, s)).toBe(composer)
  })
})

describe('isModelAffordable — settings-aware', () => {
  const withTools = settings({ maxImages: 8, builtinTools: [GEN, WEB], webSearchEnabled: true })

  it('locks a model the intrinsic floor left unlocked (the picker-vs-composer gap)', () => {
    // The bug this closes: spendable between the two floors read as affordable in
    // the picker, then hard-gated the composer the instant the model was picked.
    const intrinsic = modelFloorMicroUsdc(paidWithTools, 200)
    const configured = freshTurnFloorMicroUsdc(paidWithTools, 200, withTools)
    expect(configured).toBeGreaterThan(intrinsic)
    expect(isModelAffordable(paidWithTools, intrinsic, 200)).toBe(true)
    expect(isModelAffordable(paidWithTools, intrinsic, 200, withTools)).toBe(false)
  })

  it('affords exactly at the settings-aware floor, not a µUSDC below', () => {
    const floor = freshTurnFloorMicroUsdc(paidWithTools, 200, withTools)
    expect(isModelAffordable(paidWithTools, floor, 200, withTools)).toBe(true)
    expect(isModelAffordable(paidWithTools, floor - 1n, 200, withTools)).toBe(false)
  })

  it('keeps the loading tolerances ahead of any settings read', () => {
    expect(isModelAffordable(paidWithTools, null, 200, withTools)).toBe(true)
    expect(isModelAffordable(null, 0n, 200, withTools)).toBe(true)
  })

  it('still affords a token-free model at $0 with every tool and the budget on', () => {
    // Headroom × a $0 rate is $0, and no image tool is priced — the free-trial
    // send path must not lock because a toggle is on.
    expect(isModelAffordable(freeWithTools, 0n, 200, withTools)).toBe(true)
  })
})

describe('isFree stays settings-independent', () => {
  it('cannot be reached by any settings combination', () => {
    // `Affordability.isFree` is `modelFloorMicroUsdc(...) === 0n`; the settings
    // never enter that function, which is what keeps freeOnly routing and the
    // funded free-model exclusion off the Settings toggles.
    for (const info of [free, freeImage, freeWithTools]) {
      expect(modelFloorMicroUsdc(info, 200)).toBe(0n)
    }
  })

  it('classifies a model with priced image tools free while the floor locks it', () => {
    // The deliberate disagreement: intrinsically free (no token, no dedicated
    // image cost) so Auto's free-model logic still sees it as free, yet a turn
    // with the image budget on genuinely costs money — so the picker locks it.
    expect(modelFloorMicroUsdc(freeTokensPaidImageTool, 200)).toBe(0n)
    expect(
      freshTurnFloorMicroUsdc(
        freeTokensPaidImageTool,
        200,
        settings({ maxImages: 8, builtinTools: [GEN] }),
      ),
    ).toBeGreaterThan(0n)
    // …and with the budget Off it is genuinely free to run again.
    expect(
      freshTurnFloorMicroUsdc(
        freeTokensPaidImageTool,
        200,
        settings({ maxImages: 0, builtinTools: [GEN] }),
      ),
    ).toBe(0n)
  })
})
