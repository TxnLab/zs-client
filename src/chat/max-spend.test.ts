import { describe, expect, it } from 'vitest'

import { estimateMaxSpendMicroUsdc } from './max-spend'

describe('estimateMaxSpendMicroUsdc', () => {
  it('mirrors the node gross-up: tokens × rate / 1M, grossed up by the fee', () => {
    // 1000 in @ $1/1M + 2000 out @ $3/1M = 1000 + 6000 = 7000 microUSDC base.
    // Fee 500 bps (5%) → 7000 × 10_500 / 10_000 = 7350.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 1000,
      maxOutputTokens: 2000,
      inputUsdPer1m: 1,
      outputUsdPer1m: 3,
      protocolFeeBps: 500,
    })
    expect(got).toBe(7350n)
  })

  it('applies the full protocol fee', () => {
    // 1M out tokens @ $10/1M = $10 = 10_000_000 microUSDC base.
    // Fee 250 bps → 10_000_000 × 10_250 / 10_000 = 10_250_000.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 1_000_000,
      inputUsdPer1m: 0,
      outputUsdPer1m: 10,
      protocolFeeBps: 250,
    })
    expect(got).toBe(10_250_000n)
  })

  it('adds the image term additively before the gross-up', () => {
    // No token cost; one image tool @ 50_000 microUSDC × 4 budget = 200_000 base.
    // Fee 0 → 200_000.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 0,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
      protocolFeeBps: 0,
      image: { perTool: [{ perImageMicroUsdc: 50_000, images: 4 }] },
    })
    expect(got).toBe(200_000n)
  })

  it('grosses up the image term too', () => {
    // 100_000 base image cost, fee 1000 bps (10%) → 110_000.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 0,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
      protocolFeeBps: 1000,
      image: { perTool: [{ perImageMicroUsdc: 100_000, images: 1 }] },
    })
    expect(got).toBe(110_000n)
  })

  it('sums two independently-rated image tools additively (gen + edit)', () => {
    // gen @ 50_000 × 8 = 400_000; edit @ 30_000 × 8 = 240_000; sum 640_000 base.
    // Fee 0 → 640_000. The node bills each offered image tool at its OWN rate.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 0,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
      protocolFeeBps: 0,
      image: {
        perTool: [
          { perImageMicroUsdc: 50_000, images: 8 },
          { perImageMicroUsdc: 30_000, images: 8 },
        ],
      },
    })
    expect(got).toBe(640_000n)
  })

  it('prices only the image term when token counts and rates are zeroed (dedicated image path)', () => {
    // The dedicated /v1/images/* path bills rate-only; the composer zeroes both the
    // token counts AND the token rates (the min-input floor would otherwise bill at
    // a non-null input rate). One image @ 200_000 × 1 = 200_000 base, fee 1000 bps
    // (10%) → 220_000. No token contribution despite the (here-zeroed) rates.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 0,
      contextWindow: null,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
      protocolFeeBps: 1000,
      image: { perTool: [{ perImageMicroUsdc: 200_000, images: 1 }] },
    })
    expect(got).toBe(220_000n)
  })

  it('biases high: fractional microUSDC rounds up', () => {
    // 1 output token @ $0.5/1M → 1 × 500_000 / 1_000_000 = 0.5 → ceil 1. (Input
    // is tested separately; here inputUsdPer1m=0 so the floored-to-256 input
    // contributes 0 regardless.)
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 1,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0.5,
      protocolFeeBps: 0,
    })
    expect(got).toBe(1n)
  })

  it('treats missing rates / tokens as zero', () => {
    expect(
      estimateMaxSpendMicroUsdc({
        inputTokens: 0,
        maxOutputTokens: 0,
        inputUsdPer1m: null,
        outputUsdPer1m: undefined,
        protocolFeeBps: null,
      }),
    ).toBe(0n)
  })

  it('sizes input realistically (projected, not the full window) — the false-block fix', () => {
    // A ~2000-token question against a 1M-context frontier model. Old behavior
    // priced ~1M input tokens (~$13, which false-tripped the low-balance gate);
    // now it prices the projected 2000-token input, capped at the window.
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 2000,
      maxOutputTokens: 4096,
      contextWindow: 1_000_000,
      inputUsdPer1m: 12.1,
      outputUsdPer1m: 60.5,
      protocolFeeBps: 1000,
    })
    // in 2000 × $12.1/1M ≈ 24_200; out 4096 × $60.5/1M ≈ 247_808;
    // sum ≈ 272_008 × 1.10 ≈ $0.30 — nowhere near the old ~$13.5.
    expect(got).toBeLessThan(1_000_000n)
  })

  it('caps the reserve input at the window but no longer inflates to it', () => {
    const withWindow = estimateMaxSpendMicroUsdc({
      inputTokens: 2000,
      maxOutputTokens: 4096,
      contextWindow: 1_000_000,
      inputUsdPer1m: 12.1,
      outputUsdPer1m: 60.5,
      protocolFeeBps: 0,
    })
    const noWindow = estimateMaxSpendMicroUsdc({
      inputTokens: 2000,
      maxOutputTokens: 4096,
      contextWindow: null,
      inputUsdPer1m: 12.1,
      outputUsdPer1m: 60.5,
      protocolFeeBps: 0,
    })
    // The declared window no longer inflates the input — both price the same
    // projected 2000-token input (well under the window cap), so they match.
    expect(withWindow).toBe(noWindow)
    expect(withWindow).toBeLessThan(1_000_000n)
  })

  it('caps the input to 0 when maxOutput ≥ context window', () => {
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 8192,
      contextWindow: 4096,
      inputUsdPer1m: 10,
      outputUsdPer1m: 10,
      protocolFeeBps: 0,
    })
    // input caps to 0 (window ≤ maxOutput); only the output term remains:
    // 8192 × $10/1M = 81_920 µUSDC.
    expect(got).toBe(81_920n)
  })

  it('adds tool-loop headroom to the input when the turn carries tools', () => {
    const base = {
      inputTokens: 500,
      maxOutputTokens: 4096,
      contextWindow: 1_000_000,
      inputUsdPer1m: 10,
      outputUsdPer1m: 10,
      protocolFeeBps: 0,
      maxToolIterations: 10,
      toolHeadroomPerIteration: 4000,
    }
    const plain = estimateMaxSpendMicroUsdc({ ...base, carriesTools: false })
    const withTools = estimateMaxSpendMicroUsdc({ ...base, carriesTools: true })
    // Tools add 10 × 4000 = 40_000 input tokens (both under the window cap), so
    // the tool estimate is strictly higher.
    expect(withTools).toBeGreaterThan(plain)
  })

  // As the SDK's reserve reads them (sizing.ts): a 0 headroom reserves the
  // default 4000 a round, and a non-positive iteration count reserves none.
  it('reads the advertised tool-loop sizing as the SDK’s reserve does', () => {
    const base = {
      inputTokens: 500,
      maxOutputTokens: 4096,
      contextWindow: 1_000_000,
      carriesTools: true,
      inputUsdPer1m: 10,
      outputUsdPer1m: 0,
      protocolFeeBps: 0,
    }
    const at = (maxToolIterations?: number, toolHeadroomPerIteration?: number) =>
      estimateMaxSpendMicroUsdc({ ...base, maxToolIterations, toolHeadroomPerIteration })
    // 500 + 10 × 4000 input tokens at $10/1M.
    expect(at(10, 0)).toBe(405_000n)
    expect(at(10, undefined)).toBe(at(10, 4000))
    // No iterations: the body alone, floored at the reserve minimum.
    expect(at(0, 4000)).toBe(at(undefined, 4000))
    expect(at(-1, 4000)).toBe(at(0, 4000))
    expect(at(0, 4000)).toBeLessThan(at(1, 4000))
  })

  it('clips the tool-loop headroom at window − maxOutput on a 64K-window model', () => {
    // 20 × 4000 = 80_000 tool-loop headroom + 500 body = 80_500 projected input,
    // but capped at 64_000 − 4_096 = 59_904. Proven by equality with a no-tools
    // call whose inputTokens IS the cap (no window, so no further capping), and by
    // strict inequality against the same turn on a 1M-window model (uncapped).
    const clipped = estimateMaxSpendMicroUsdc({
      inputTokens: 500,
      maxOutputTokens: 4096,
      contextWindow: 64_000,
      carriesTools: true,
      maxToolIterations: 20,
      toolHeadroomPerIteration: 4000,
      inputUsdPer1m: 10,
      outputUsdPer1m: 0,
      protocolFeeBps: 0,
    })
    const atCap = estimateMaxSpendMicroUsdc({
      inputTokens: 59_904,
      maxOutputTokens: 4096,
      contextWindow: null,
      carriesTools: false,
      inputUsdPer1m: 10,
      outputUsdPer1m: 0,
      protocolFeeBps: 0,
    })
    const uncapped = estimateMaxSpendMicroUsdc({
      inputTokens: 500,
      maxOutputTokens: 4096,
      contextWindow: 1_000_000,
      carriesTools: true,
      maxToolIterations: 20,
      toolHeadroomPerIteration: 4000,
      inputUsdPer1m: 10,
      outputUsdPer1m: 0,
      protocolFeeBps: 0,
    })
    expect(clipped).toBe(atCap)
    expect(clipped).toBeLessThan(uncapped)
  })

  it('ignores a null image term', () => {
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 100,
      maxOutputTokens: 100,
      inputUsdPer1m: 1,
      outputUsdPer1m: 1,
      protocolFeeBps: 0,
      image: null,
    })
    // input 100 floors to RESERVE_MIN_INPUT_COUNT (256): 256 × $1/1M = 256 microUSDC;
    // output 100 × $1/1M = 100. Total 356.
    expect(got).toBe(356n)
  })

  it('long_context: prices at the high rates once the sized input reaches the threshold', () => {
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 300_000,
      maxOutputTokens: 1000,
      inputUsdPer1m: 2,
      outputUsdPer1m: 6,
      protocolFeeBps: 0,
      longContextThresholdTokens: 200_000,
      longContextInputUsdPer1m: 4,
      longContextOutputUsdPer1m: 12,
    })
    // sized input 300_000 ≥ 200_000 ⇒ high tier: in 300_000 × $4/1M = 1_200_000;
    // out 1000 × $12/1M = 12_000; total 1_212_000 (2× the base-tier figure).
    expect(got).toBe(1_212_000n)
  })

  it('long_context: the threshold boundary is inclusive, one token below is not', () => {
    // The preview shares the node's boundary definition (proto `isLongContext`),
    // so exactly-at-threshold is the HIGH tier and threshold−1 is the base one.
    // A local `>` here would silently under-preview every boundary request.
    const tier = {
      maxOutputTokens: 0,
      inputUsdPer1m: 2,
      outputUsdPer1m: 6,
      protocolFeeBps: 0,
      longContextThresholdTokens: 200_000,
      longContextInputUsdPer1m: 4,
      longContextOutputUsdPer1m: 12,
    }
    // 200_000 × $4/1M = 800_000 (high) vs 199_999 × $2/1M = 399_998 (base).
    expect(estimateMaxSpendMicroUsdc({ ...tier, inputTokens: 200_000 })).toBe(800_000n)
    expect(estimateMaxSpendMicroUsdc({ ...tier, inputTokens: 199_999 })).toBe(399_998n)
  })

  it('long_context: stays on the base rates below the threshold', () => {
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 1000,
      maxOutputTokens: 1000,
      inputUsdPer1m: 2,
      outputUsdPer1m: 6,
      protocolFeeBps: 0,
      longContextThresholdTokens: 200_000,
      longContextInputUsdPer1m: 4,
      longContextOutputUsdPer1m: 12,
    })
    // sized input 1000 < 200_000 ⇒ base: in 1000 × $2/1M = 2000; out 1000 × $6/1M
    // = 6000; total 8000. The advertised tier is display-only for this turn.
    expect(got).toBe(8000n)
  })

  it('ignores an image term with no per-tool entries', () => {
    const got = estimateMaxSpendMicroUsdc({
      inputTokens: 0,
      maxOutputTokens: 100,
      inputUsdPer1m: 0,
      outputUsdPer1m: 1,
      protocolFeeBps: 0,
      image: { perTool: [] },
    })
    // No image cost; output 100 × $1/1M = 100.
    expect(got).toBe(100n)
  })
})
