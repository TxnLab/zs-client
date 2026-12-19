import { describe, it, expect } from 'vitest'
import {
  formatCostSummary,
  formatImageRate,
  formatRateBreakdown,
  formatRateCells,
  formatRateLineSummary,
  type ProxyUsageCost,
} from './cost-summary.ts'

const baseInference = {
  amount: 500,
  currency: 'USDC',
  decimals: 6,
  amountUsd: 0.0005,
}

describe('formatCostSummary', () => {
  it('renders the proxy-derived USD total on the atomic-settle happy path', () => {
    const proxyCost: ProxyUsageCost = {
      inference: { ...baseInference },
      algoFeesMicroalgos: 0,
      algoFeesUsd: 0,
      algoUsdRate: 0.18,
    }
    expect(formatCostSummary({ microUsdcCharged: 500, proxyCost })).toEqual({
      headline: '$0.0005',
      tooltip: null,
    })
  })

  it('rolls up inference + ALGO fees into a single USD total when fees are non-zero', () => {
    const proxyCost: ProxyUsageCost = {
      inference: { ...baseInference },
      algoFeesMicroalgos: 5000,
      algoFeesUsd: 0.0009,
      algoUsdRate: 0.18,
    }
    expect(formatCostSummary({ microUsdcCharged: 500, proxyCost })).toEqual({
      headline: '$0.0014',
      tooltip: null,
    })
  })

  it('returns null when neither receipt nor proxy provided', () => {
    expect(formatCostSummary({ microUsdcCharged: null, proxyCost: null })).toBeNull()
  })

  it('falls back to proxy inference.amountUsd when receipt is absent', () => {
    const proxyCost: ProxyUsageCost = {
      inference: { ...baseInference, amount: 750, amountUsd: 0.00075 },
      algoFeesMicroalgos: 0,
      algoFeesUsd: 0,
      algoUsdRate: 0,
    }
    expect(formatCostSummary({ microUsdcCharged: null, proxyCost })).toEqual({
      headline: '$0.00075',
      tooltip: null,
    })
  })

  it('renders short form derived from receipt microUSDC (1:1 USDC→USD) when proxy is absent', () => {
    expect(formatCostSummary({ microUsdcCharged: 500, proxyCost: null })).toEqual({
      headline: '$0.0005',
      tooltip: null,
    })
  })

  it('formats a zero amount without collapsing', () => {
    const proxyCost: ProxyUsageCost = {
      inference: { amount: 0, currency: 'USDC', decimals: 6, amountUsd: 0 },
      algoFeesMicroalgos: 0,
      algoFeesUsd: 0,
      algoUsdRate: 0,
    }
    expect(formatCostSummary({ microUsdcCharged: 0, proxyCost })).toEqual({
      headline: '$0.00',
      tooltip: null,
    })
  })

  it('pads to two decimals when fewer significant digits remain', () => {
    const proxyCost: ProxyUsageCost = {
      inference: { amount: 400_000, currency: 'USDC', decimals: 6, amountUsd: 0.4 },
      algoFeesMicroalgos: 0,
      algoFeesUsd: 0,
      algoUsdRate: 0,
    }
    expect(formatCostSummary({ microUsdcCharged: 400_000, proxyCost })).toEqual({
      headline: '$0.40',
      tooltip: null,
    })
  })

  describe('headline precision', () => {
    const receiptOnly = (microUsdcCharged: number) =>
      formatCostSummary({ microUsdcCharged, proxyCost: null })?.headline

    it('rounds a sub-dollar cost to 3 significant figures', () => {
      expect(receiptOnly(17_356)).toBe('$0.0174')
      expect(receiptOnly(1_234)).toBe('$0.00123')
      expect(receiptOnly(999_499)).toBe('$0.999')
    })

    it('keeps two decimals at minimum', () => {
      expect(receiptOnly(12_000)).toBe('$0.012')
      expect(receiptOnly(100_000)).toBe('$0.10')
      expect(receiptOnly(1)).toBe('$0.000001')
    })

    it('shows cents from a dollar up', () => {
      expect(receiptOnly(999_999)).toBe('$1.00')
      expect(receiptOnly(1_234_567)).toBe('$1.23')
      expect(receiptOnly(13_456_000)).toBe('$13.46')
    })

    it('rounds the headline but keeps the full receipt in the tooltip', () => {
      // 10% of 17,356 µUSDC floors to 1,735, as the contract's integer bps math does.
      expect(
        formatCostSummary({ microUsdcCharged: 17_356, proxyCost: null, feeBps: 1000 }),
      ).toEqual({
        headline: '$0.0191',
        tooltip: { base: '$0.017356', fee: '$0.001735', network: null, total: '$0.019091' },
      })
    })
  })

  describe('additive-fee payer-net path', () => {
    it('grosses up the headline by 10% protocol fee and splits the tooltip when feeBps=1000', () => {
      // amountCharged = 500 (operator net); 10% fee → netFee = 50 µUSDC.
      // Payer total = 550 µUSDC = $0.00055.
      expect(
        formatCostSummary({
          microUsdcCharged: 500,
          proxyCost: null,
          feeBps: 1000,
        }),
      ).toEqual({
        headline: '$0.00055',
        tooltip: { base: '$0.000500', fee: '$0.000050', network: null, total: '$0.000550' },
      })
    })

    it('preserves the operator-net headline when fee context is null (graceful fallback)', () => {
      expect(
        formatCostSummary({
          microUsdcCharged: 500,
          proxyCost: null,
          feeBps: null,
        }),
      ).toEqual({
        headline: '$0.0005',
        tooltip: null,
      })
    })

    it('keeps proxy ALGO fees additive in the payer-net headline', () => {
      // amountCharged = 500 → netFee = 50; proxy advisory ALGO fees = $0.0009.
      // Payer total = $0.0005 base + $0.00005 protocol fee + $0.0009 ALGO fees = $0.00145.
      const proxyCost: ProxyUsageCost = {
        inference: { ...baseInference },
        algoFeesMicroalgos: 5000,
        algoFeesUsd: 0.0009,
        algoUsdRate: 0.18,
      }
      const out = formatCostSummary({
        microUsdcCharged: 500,
        proxyCost,
        feeBps: 1000,
      })
      expect(out?.headline).toBe('$0.00145')
      expect(out?.tooltip).toEqual({
        base: '$0.000500',
        fee: '$0.000050',
        network: '$0.000900',
        total: '$0.001450',
      })
    })

    it('does not apply fee context to proxy-only frames (no receipt yet)', () => {
      const proxyCost: ProxyUsageCost = {
        inference: { ...baseInference, amount: 750, amountUsd: 0.00075 },
        algoFeesMicroalgos: 0,
        algoFeesUsd: 0,
        algoUsdRate: 0,
      }
      expect(
        formatCostSummary({
          microUsdcCharged: null,
          proxyCost,
          feeBps: 1000,
        }),
      ).toEqual({
        headline: '$0.00075',
        tooltip: null,
      })
    })

    it('does not gross up when feeBps is 0 (fee disabled)', () => {
      expect(
        formatCostSummary({
          microUsdcCharged: 500,
          proxyCost: null,
          feeBps: 0,
        }),
      ).toEqual({
        headline: '$0.0005',
        tooltip: null,
      })
    })
  })
})

describe('formatRateLineSummary', () => {
  it('returns rate-not-declared when either rate is missing', () => {
    expect(
      formatRateLineSummary({
        inputUsd: undefined,
        outputUsd: 6.0,
        feeBps: 1000,
      }),
    ).toEqual({ headline: 'rate not declared', tooltip: null })
    expect(
      formatRateLineSummary({
        inputUsd: 1.5,
        outputUsd: undefined,
        feeBps: 1000,
      }),
    ).toEqual({ headline: 'rate not declared', tooltip: null })
  })

  it('falls back to operator-net headline when fee context is unavailable', () => {
    // Mirrors current display while escrow globals are still loading.
    expect(
      formatRateLineSummary({
        inputUsd: 1.5,
        outputUsd: 6.0,
        feeBps: null,
      }),
    ).toEqual({ headline: '$1.50/1M in · $6.00/1M out', tooltip: null })
    // feeBps: 0 (fee disabled at the contract) takes the same path —
    // no gross-up, no tooltip.
    expect(
      formatRateLineSummary({
        inputUsd: 1.5,
        outputUsd: 6.0,
        feeBps: 0,
      }),
    ).toEqual({ headline: '$1.50/1M in · $6.00/1M out', tooltip: null })
  })

  it('applies the full-fee gross-up and splits the tooltip', () => {
    // At feeBps=1000 (10%) the operator-base rates each gain a 10%
    // protocol-fee component.
    const out = formatRateLineSummary({
      inputUsd: 1.5,
      outputUsd: 6.0,
      feeBps: 1000,
    })
    expect(out.headline).toBe('$1.65/1M in · $6.60/1M out')
    expect(out.tooltip).toEqual({
      baseIn: '$1.50/1M in',
      baseOut: '$6.00/1M out',
      feeIn: '+$0.15/1M in',
      feeOut: '+$0.60/1M out',
    })
  })
})

describe('formatRateCells', () => {
  it('returns null when rates are undeclared', () => {
    expect(
      formatRateCells({
        inputUsd: undefined,
        outputUsd: 6.0,
        feeBps: 1000,
      }),
    ).toBeNull()
  })

  it('grosses cells up to payer-net when fee context is available', () => {
    expect(formatRateCells({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 1000 })).toEqual({
      in: '$1.65',
      out: '$6.60',
      unit: '/1M',
    })
  })

  it('falls back to operator-net cells without fee context', () => {
    expect(formatRateCells({ inputUsd: 1.5, outputUsd: 6.0, feeBps: null })).toEqual({
      in: '$1.50',
      out: '$6.00',
      unit: '/1M',
    })
  })

  it('flags a truly-free model (both rates 0, no minimum charge)', () => {
    expect(formatRateCells({ inputUsd: 0, outputUsd: 0, feeBps: 1000 })).toEqual({
      in: '$0.00',
      out: '$0.00',
      unit: '/1M',
      free: true,
    })
  })

  it('does not flag a 0/0 model that still carries a positive minimum charge', () => {
    // A per-request USD floor bills even at a $0 rate, so it isn't free.
    const cells = formatRateCells({
      inputUsd: 0,
      outputUsd: 0,
      feeBps: 1000,
      minChargeMicroUsdc: 1000,
    })
    expect(cells).toEqual({ in: '$0.00', out: '$0.00', unit: '/1M' })
    expect(cells?.free).toBeUndefined()
  })

  it('treats a 0 minimum charge as no minimum (still free)', () => {
    expect(
      formatRateCells({ inputUsd: 0, outputUsd: 0, feeBps: null, minChargeMicroUsdc: 0 }),
    ).toEqual({ in: '$0.00', out: '$0.00', unit: '/1M', free: true })
  })
})

describe('formatRateBreakdown', () => {
  it('returns null when rates are undeclared', () => {
    expect(
      formatRateBreakdown({
        inputUsd: 1.5,
        outputUsd: undefined,
        feeBps: 1000,
      }),
    ).toBeNull()
  })

  it('produces the full operator/protocol/net split with fee context', () => {
    expect(formatRateBreakdown({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 1000 })).toEqual({
      unit: '/1M',
      netIn: '$1.65',
      netOut: '$6.60',
      split: {
        baseIn: '$1.50',
        baseOut: '$6.00',
        feeIn: '+$0.15',
        feeOut: '+$0.60',
        feePctLabel: '+10%',
      },
    })
  })

  it('degrades to a net-only table without fee context', () => {
    expect(formatRateBreakdown({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 0 })).toEqual({
      unit: '/1M',
      netIn: '$1.50',
      netOut: '$6.00',
      split: null,
    })
  })

  it('renders the long-context tier row grossed up on the payer-net basis', () => {
    expect(
      formatRateBreakdown({
        inputUsd: 2.0,
        outputUsd: 6.0,
        feeBps: 1000, // 10%
        longContextThresholdTokens: 200_000,
        longContextInputUsd: 4.0,
        longContextOutputUsd: 12.0,
        longContextCacheReadUsd: 2.0,
      }),
    ).toEqual({
      unit: '/1M',
      netIn: '$2.20',
      netOut: '$6.60',
      longContext: {
        thresholdTokens: 200_000,
        netIn: '$4.40', // 4.0 × 1.10
        netOut: '$13.20', // 12.0 × 1.10
        cacheIn: '$2.20', // 2.0 × 1.10
      },
      split: {
        baseIn: '$2.00',
        baseOut: '$6.00',
        feeIn: '+$0.20',
        feeOut: '+$0.60',
        feePctLabel: '+10%',
      },
    })
  })

  it('omits the long-context row when no threshold is advertised', () => {
    const bd = formatRateBreakdown({ inputUsd: 2.0, outputUsd: 6.0, feeBps: 1000 })
    expect(bd?.longContext).toBeUndefined()
  })

  it('leaves the long-context cached rate undefined when the high tier advertises no discount', () => {
    // The BASE discount does not carry into the high tier, so an unset high-tier
    // cache rate must not be reported as the base one — it stays undefined and the
    // fee table falls back to the tier's own input rate for that cell. Reporting
    // the base figure here would under-read the long-context cached price by ~13x.
    const bd = formatRateBreakdown({
      inputUsd: 2.0,
      outputUsd: 6.0,
      feeBps: 0,
      cacheReadUsd: 0.3, // a real BASE discount
      longContextThresholdTokens: 200_000,
      longContextInputUsd: 4.0,
      longContextOutputUsd: 12.0,
      // no longContextCacheReadUsd
    })
    expect(bd?.cacheIn).toBe('$0.30')
    expect(bd?.longContext?.cacheIn).toBeUndefined()
  })

  it('marks free high-tier cached reads as "free" in the long-context row', () => {
    const bd = formatRateBreakdown({
      inputUsd: 2.0,
      outputUsd: 6.0,
      feeBps: 0,
      longContextThresholdTokens: 128_000,
      longContextInputUsd: 4.0,
      longContextOutputUsd: 12.0,
      longContextCacheReadUsd: 0, // free high-tier cached reads
    })
    expect(bd?.longContext?.cacheIn).toBe('free')
  })

  it('flags a truly-free model so the fee table can render a FREE state', () => {
    expect(formatRateBreakdown({ inputUsd: 0, outputUsd: 0, feeBps: 1000 })?.free).toBe(true)
    // A 0/0 model with a minimum charge isn't free — no flag, real breakdown.
    const floored = formatRateBreakdown({
      inputUsd: 0,
      outputUsd: 0,
      feeBps: 1000,
      minChargeMicroUsdc: 1000,
    })
    expect(floored?.free).toBeUndefined()
    expect(floored?.netIn).toBe('$0.00')
  })

  it('keeps sub-cent rows reconciled (operator + protocol == you pay)', () => {
    // Regression: a $0.0145/1M input rate rounds to $0.01 at whole cents
    // while its 10% fee ($0.00145) collapses to +$0.00, yet the payer
    // total ($0.01595) rounds up to $0.02 — so the two-decimal rows read
    // $0.01 + $0.00 ≠ $0.02. Trimmed 6-decimal precision keeps the split
    // faithful and the columns add up exactly.
    expect(formatRateBreakdown({ inputUsd: 0.0145, outputUsd: 0.1, feeBps: 1000 })).toEqual({
      unit: '/1M',
      netIn: '$0.01595',
      netOut: '$0.11',
      split: {
        baseIn: '$0.0145',
        baseOut: '$0.10',
        feeIn: '+$0.00145',
        feeOut: '+$0.01',
        feePctLabel: '+10%',
      },
    })
  })

  // Narrowing helper: every cache-read case below declares both rates, so the
  // breakdown is always non-null — assert it once and hand back the value.
  const breakdown = (input: Parameters<typeof formatRateBreakdown>[0]) => {
    const b = formatRateBreakdown(input)
    expect(b).not.toBeNull()
    return b as NonNullable<typeof b>
  }

  it('omits cacheIn when the operator advertises no cache discount', () => {
    // No cacheReadUsd → no cache-read row on the fee table.
    expect(breakdown({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 1000 }).cacheIn).toBeUndefined()
  })

  it('grosses up the cache-read discount on the same payer-net basis as input', () => {
    // $0.15 cached input + 10% protocol fee → $0.165 payer-net, matching how
    // netIn grosses $1.50 → $1.65. Input-only; there is no output analog.
    const b = breakdown({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 1000, cacheReadUsd: 0.15 })
    expect(b.cacheIn).toBe('$0.165')
    expect(b.netIn).toBe('$1.65')
  })

  it("renders 'free' for free cached reads (rate 0, the maximum discount)", () => {
    // 0 is a real, present discount — distinct from "no discount" (undefined).
    expect(
      breakdown({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 1000, cacheReadUsd: 0 }).cacheIn,
    ).toBe('free')
  })

  it('shows the operator-net cache rate (no gross-up) without fee context', () => {
    expect(
      breakdown({ inputUsd: 1.5, outputUsd: 6.0, feeBps: 0, cacheReadUsd: 0.15 }).cacheIn,
    ).toBe('$0.15')
  })
})

describe('formatImageRate', () => {
  it('converts a per-1024²-standard microUSDC rate to operator-net USD without fee context', () => {
    // 40_000 microUSDC = $0.04; no fee context → operator-net, no gross-up.
    expect(formatImageRate({ microUsdc: 40_000, feeBps: 0 })).toBe('$0.04')
  })

  it('grosses up to payer-net on the same additive-fee basis as the token table', () => {
    // $0.10 base + 10% protocol fee → $0.11 payer-net.
    expect(formatImageRate({ microUsdc: 100_000, feeBps: 1000 })).toBe('$0.11')
  })

  it('keeps sub-cent precision for cheap rates (trims to a 2-decimal minimum)', () => {
    expect(formatImageRate({ microUsdc: 64, feeBps: 0 })).toBe('$0.000064')
  })

  it('renders a zero or absent rate as $0.00 (caller maps a served route to "free")', () => {
    expect(formatImageRate({ microUsdc: 0, feeBps: 1000 })).toBe('$0.00')
    expect(formatImageRate({ microUsdc: null, feeBps: 1000 })).toBe('$0.00')
    expect(formatImageRate({ microUsdc: undefined, feeBps: 1000 })).toBe('$0.00')
  })
})
