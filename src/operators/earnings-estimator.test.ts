import { describe, it, expect } from 'vitest'
import {
  deriveEarningsEstimate,
  deriveModelMarkets,
  deriveNodeCostPerHour,
  formatUsdEstimate,
  medianTokensPerSec,
  networkInputPerOutput,
  type MarketRow,
} from './earnings-estimator.ts'

describe('deriveEarningsEstimate', () => {
  const base = {
    inputUsdPer1m: 0.5,
    outputUsdPer1m: 2,
    tokensPerSec: 50,
    utilization: 0.5,
    inputTokensPerOutput: 3,
    costUsdPerHour: 0.2,
  }

  it('projects token volume and revenue from throughput × utilization', () => {
    const e = deriveEarningsEstimate(base)
    // 50 tok/s × 86_400 s × 0.5 busy = 2.16M output tokens/day, 3× that input.
    expect(e.outputTokensPerDay).toBe(2_160_000)
    expect(e.inputTokensPerDay).toBe(6_480_000)
    // 2.16 × $2 + 6.48 × $0.5 = $7.56/day.
    expect(e.revenuePerDay).toBeCloseTo(7.56, 10)
    expect(e.revenuePerMonth).toBeCloseTo(226.8, 10)
    // Busy-hour rate is utilization-independent: 0.18M tok × $3.5/1M out-blend.
    expect(e.revenuePerBusyHour).toBeCloseTo(0.63, 10)
    expect(e.revenuePerDayAtFullUtilization).toBeCloseTo(15.12, 10)
  })

  it('nets cost out into profit, margin, and break-even utilization', () => {
    const e = deriveEarningsEstimate(base)
    expect(e.costPerDay).toBeCloseTo(4.8, 10)
    expect(e.fixedCostPerDay).toBeCloseTo(4.8, 10)
    expect(e.passthroughCostPerDay).toBe(0)
    expect(e.profitPerDay).toBeCloseTo(2.76, 10)
    expect(e.margin).toBeCloseTo(2.76 / 7.56, 10)
    // With no passthrough, per-token margin equals the gross out-blend rate.
    expect(e.netMarginUsdPer1mOutput).toBeCloseTo(3.5, 10)
    // Full-utilization contribution is $15.12/day → $4.80 cost breaks even at ~31.7%.
    expect(e.breakevenUtilization).toBeCloseTo(4.8 / 15.12, 10)
  })

  it('models API passthrough as a volume-scaled cost that shallows the curve', () => {
    // Provider charges $0.20 in / $0.80 out per 1M; operator resells at base's
    // $0.50 in / $2.00 out. No fixed hourly cost — passthrough is the only cost.
    const e = deriveEarningsEstimate({
      ...base,
      costUsdPerHour: 0,
      passthroughInputUsdPer1m: 0.2,
      passthroughOutputUsdPer1m: 0.8,
    })
    // Passthrough out-blend: 0.80 + 3×0.20 = $1.40/1M; on 2.16M out = $3.024/day.
    expect(e.passthroughCostPerDay).toBeCloseTo(3.024, 10)
    expect(e.fixedCostPerDay).toBe(0)
    expect(e.costPerDay).toBeCloseTo(3.024, 10)
    // Per-token contribution: $3.50 revenue − $1.40 passthrough = $2.10/1M.
    expect(e.netMarginUsdPer1mOutput).toBeCloseTo(2.1, 10)
    // Profit = 7.56 revenue − 3.024 passthrough = $4.536/day.
    expect(e.profitPerDay).toBeCloseTo(4.536, 10)
    // Curve ceiling is CONTRIBUTION at full util (shallower than gross $15.12):
    // 4.32M out/day × $2.10/1M = $9.072/day.
    expect(e.revenuePerDayAtFullUtilization).toBeCloseTo(9.072, 10)
    // No fixed cost → breaks even the moment it serves anything.
    expect(e.breakevenUtilization).toBe(0)
  })

  it('break-even covers only the FIXED cost when passthrough is present (no double-count)', () => {
    const e = deriveEarningsEstimate({
      ...base,
      costUsdPerHour: 0.1, // $2.40/day fixed
      passthroughInputUsdPer1m: 0.2,
      passthroughOutputUsdPer1m: 0.8,
    })
    // Contribution slope is $9.072/day at full util; $2.40 fixed / 9.072 ≈ 26.5%.
    expect(e.breakevenUtilization).toBeCloseTo(2.4 / 9.072, 10)
  })

  it('reports no per-token margin when the provider costs more than the resale rate', () => {
    const e = deriveEarningsEstimate({
      ...base,
      costUsdPerHour: 0,
      passthroughInputUsdPer1m: 5,
      passthroughOutputUsdPer1m: 20,
    })
    // Negative contribution — every token served loses money.
    expect(e.netMarginUsdPer1mOutput).toBeLessThan(0)
    expect(e.profitPerDay).toBeLessThan(0)
    // No utilization recoups anything → break-even is unreachable.
    expect(e.breakevenUtilization).toBeNull()
  })

  it('bills the cached share of input at the advertised cache-read discount', () => {
    const e = deriveEarningsEstimate({
      ...base,
      cachedShareOfInput: 0.6,
      cacheReadUsdPer1m: 0.1,
    })
    // 6.48M input/day × 0.6 cached.
    expect(e.cachedInputTokensPerDay).toBe(3_888_000)
    // Effective input rate: 0.4×$0.50 + 0.6×$0.10 = $0.26/1M →
    // out-blend $2 + 3×0.26 = $2.78/1M output.
    expect(e.revenuePerDay).toBeCloseTo(2.16 * 2.78, 10)
    expect(e.revenuePerBusyHour).toBeCloseTo(0.18 * 2.78, 10)
    expect(e.revenuePerDayAtFullUtilization).toBeCloseTo(4.32 * 2.78, 10)
  })

  it('keeps 0 (free cached reads) distinct from null/undefined (no discount)', () => {
    // Free: the cached 60% of input earns nothing → blend 0.4×$0.50 = $0.20.
    const free = deriveEarningsEstimate({
      ...base,
      cachedShareOfInput: 0.6,
      cacheReadUsdPer1m: 0,
    })
    expect(free.revenuePerDay).toBeCloseTo(2.16 * 2.6, 10)
    // No discount: cached reads bill at the FULL input rate — identical to a
    // 0% cached share, whatever the share says.
    const none = deriveEarningsEstimate({
      ...base,
      cachedShareOfInput: 0.6,
      cacheReadUsdPer1m: null,
    })
    expect(none.revenuePerDay).toBeCloseTo(7.56, 10)
    expect(none.cachedInputTokensPerDay).toBe(3_888_000)
  })

  it('prices the cached share at the provider cached rate in passthrough mode', () => {
    const e = deriveEarningsEstimate({
      ...base,
      costUsdPerHour: 0,
      cachedShareOfInput: 0.5,
      cacheReadUsdPer1m: 0.1,
      passthroughInputUsdPer1m: 0.2,
      passthroughOutputUsdPer1m: 0.8,
      passthroughCachedInputUsdPer1m: 0.03,
    })
    // Revenue blend: 0.5×0.5 + 0.5×0.1 = $0.30 in → $2.90/1M output.
    // Provider blend: 0.5×0.2 + 0.5×0.03 = $0.115 in → $1.145/1M output.
    expect(e.passthroughUsdPer1mOutput).toBeCloseTo(1.145, 10)
    expect(e.passthroughCostPerDay).toBeCloseTo(2.16 * 1.145, 10)
    expect(e.netMarginUsdPer1mOutput).toBeCloseTo(2.9 - 1.145, 10)
  })

  it('charges cached input at the full provider price when the provider gives no discount', () => {
    const e = deriveEarningsEstimate({
      ...base,
      costUsdPerHour: 0,
      cachedShareOfInput: 0.5,
      passthroughInputUsdPer1m: 0.2,
      passthroughOutputUsdPer1m: 0.8,
      passthroughCachedInputUsdPer1m: null,
    })
    // Null provider cached rate → cached tokens cost the fresh $0.20 →
    // the blend collapses to the no-cache figure: $0.80 + 3×$0.20 = $1.40.
    expect(e.passthroughUsdPer1mOutput).toBeCloseTo(1.4, 10)
  })

  it('clamps the cached share to 1', () => {
    const e = deriveEarningsEstimate({
      ...base,
      cachedShareOfInput: 5,
      cacheReadUsdPer1m: 0.1,
    })
    // Everything cached: input leg bills entirely at $0.10 → $2 + 3×$0.10.
    expect(e.revenuePerDay).toBeCloseTo(2.16 * 2.3, 10)
    expect(e.cachedInputTokensPerDay).toBe(6_480_000)
  })

  it('clamps hostile inputs: negatives and NaN to 0, utilization to 1', () => {
    const e = deriveEarningsEstimate({
      inputUsdPer1m: -1,
      outputUsdPer1m: Number.NaN,
      tokensPerSec: 50,
      utilization: 4,
      inputTokensPerOutput: -3,
      costUsdPerHour: -5,
    })
    expect(e.outputTokensPerDay).toBe(50 * 86_400)
    expect(e.inputTokensPerDay).toBe(0)
    expect(e.revenuePerDay).toBe(0)
    expect(e.costPerDay).toBe(0)
  })

  it('reports no margin and no break-even when nothing can earn', () => {
    const e = deriveEarningsEstimate({ ...base, tokensPerSec: 0 })
    expect(e.revenuePerDay).toBe(0)
    expect(e.margin).toBeNull()
    expect(e.breakevenUtilization).toBeNull()
  })

  it('break-even is 0 for a cost-free node and >1 when cost exceeds full-time revenue', () => {
    expect(deriveEarningsEstimate({ ...base, costUsdPerHour: 0 }).breakevenUtilization).toBe(0)
    const drowning = deriveEarningsEstimate({ ...base, costUsdPerHour: 10 })
    expect(drowning.breakevenUtilization).toBeGreaterThan(1)
  })
})

describe('deriveModelMarkets', () => {
  function row(
    operatorId: bigint,
    models: Record<string, { in?: number; out?: number; cache?: number; ctx?: number }>,
  ): MarketRow {
    return {
      operator: { id: operatorId },
      models: Object.keys(models),
      modelInfos: new Map(
        Object.entries(models).map(([id, m]) => [
          id,
          {
            inputUsdPer1m: m.in,
            outputUsdPer1m: m.out,
            cacheReadUsdPer1m: m.cache,
            contextWindow: m.ctx,
          },
        ]),
      ),
    }
  }

  it('rolls up min and median rates across distinct operators', () => {
    const markets = deriveModelMarkets([
      row(1n, { 'qwen3-8b': { in: 0.5, out: 2, ctx: 32_768 } }),
      row(2n, { 'qwen3-8b': { in: 0.3, out: 3, ctx: 131_072 } }),
      row(3n, { 'qwen3-8b': { in: 0.7, out: 2.5 } }),
    ])
    expect(markets).toHaveLength(1)
    const m = markets[0]
    expect(m.operatorCount).toBe(3)
    expect(m.minInputUsdPer1m).toBe(0.3)
    expect(m.minOutputUsdPer1m).toBe(2)
    expect(m.medianInputUsdPer1m).toBe(0.5)
    expect(m.medianOutputUsdPer1m).toBe(2.5)
    expect(m.contextWindow).toBe(131_072)
  })

  it('collapses sibling nodes of one operator to a single quote', () => {
    const markets = deriveModelMarkets([
      row(7n, { m: { in: 1, out: 4 } }),
      row(7n, { m: { in: 1, out: 4 } }), // second node, same operator
      row(8n, { m: { in: 2, out: 6 } }),
    ])
    expect(markets[0].operatorCount).toBe(2)
    // Median over two quotes (1, 2), not three nodes (1, 1, 2).
    expect(markets[0].medianInputUsdPer1m).toBe(1.5)
    expect(markets[0].medianOutputUsdPer1m).toBe(5)
  })

  it('keeps undeclared rates out of the stats and nulls an empty column', () => {
    const markets = deriveModelMarkets([
      row(1n, { m: { ctx: 8_192 } }),
      row(2n, { m: { in: 0.4 } }),
    ])
    const m = markets[0]
    expect(m.operatorCount).toBe(2)
    expect(m.minInputUsdPer1m).toBe(0.4)
    expect(m.medianInputUsdPer1m).toBe(0.4)
    expect(m.minOutputUsdPer1m).toBeNull()
    expect(m.medianOutputUsdPer1m).toBeNull()
    expect(m.contextWindow).toBe(8_192)
  })

  it('rolls up cache-read rates over advertising operators only, keeping 0 = free', () => {
    const markets = deriveModelMarkets([
      row(1n, { m: { in: 0.5, out: 2, cache: 0.1 } }),
      // 0 is a real advertised discount (free cached reads) — it must reach
      // the stats, not be dropped as falsy.
      row(2n, { m: { in: 0.3, out: 3, cache: 0 } }),
      // No advertised discount — must not dilute min/median.
      row(3n, { m: { in: 0.7, out: 2.5 } }),
    ])
    expect(markets[0].minCacheReadUsdPer1m).toBe(0)
    expect(markets[0].medianCacheReadUsdPer1m).toBe(0.05)
  })

  it('nulls the cache-read stats when no operator advertises a discount', () => {
    const markets = deriveModelMarkets([
      row(1n, { m: { in: 0.5, out: 2 } }),
      row(2n, { m: { in: 0.3, out: 3 } }),
    ])
    expect(markets[0].minCacheReadUsdPer1m).toBeNull()
    expect(markets[0].medianCacheReadUsdPer1m).toBeNull()
  })

  it('sorts the busiest market first, then by model id', () => {
    const markets = deriveModelMarkets([
      row(1n, { beta: { in: 1 }, alpha: { in: 1 } }),
      row(2n, { beta: { in: 1 } }),
    ])
    expect(markets.map((m) => m.modelId)).toEqual(['beta', 'alpha'])
  })
})

describe('network defaults', () => {
  it('derives the observed input:output ratio at 1dp', () => {
    expect(networkInputPerOutput(6_480_000n, 2_160_000n)).toBe(3)
    expect(networkInputPerOutput(10n, 3n)).toBe(3.3)
    expect(networkInputPerOutput(100n, 0n)).toBeNull()
  })

  it('takes the median of positive node decode EWMAs only', () => {
    expect(medianTokensPerSec([0n, 40n, 80n, 0n, 60n])).toBe(60)
    expect(medianTokensPerSec([40n, 80n])).toBe(60)
    expect(medianTokensPerSec([0n])).toBeNull()
    expect(medianTokensPerSec([])).toBeNull()
  })
})

describe('deriveNodeCostPerHour', () => {
  const base = {
    hardwareUsd: 1_800,
    depreciationYears: 3,
    powerDrawWatts: 350,
    electricityUsdPerKwh: 0.15,
    otherMonthlyUsd: 10,
  }

  it('splits the cost sheet into depreciation, energy, and overhead per hour', () => {
    const c = deriveNodeCostPerHour(base)
    // $1,800 over 3y × 8,760 h/y = $0.0685/hr.
    expect(c.depreciationUsdPerHour).toBeCloseTo(1_800 / (3 * 365 * 24), 10)
    // 350 W × $0.15/kWh = $0.0525/hr.
    expect(c.energyUsdPerHour).toBeCloseTo(0.0525, 10)
    // $10/mo over 30 × 24 h = $0.0139/hr.
    expect(c.otherUsdPerHour).toBeCloseTo(10 / 720, 10)
    expect(c.totalUsdPerHour).toBeCloseTo(
      c.depreciationUsdPerHour + c.energyUsdPerHour + c.otherUsdPerHour,
      12,
    )
  })

  it('drops depreciation instead of dividing by a zero write-off horizon', () => {
    const c = deriveNodeCostPerHour({ ...base, depreciationYears: 0 })
    expect(c.depreciationUsdPerHour).toBe(0)
    expect(c.totalUsdPerHour).toBeCloseTo(c.energyUsdPerHour + c.otherUsdPerHour, 12)
  })

  it('clamps negative and NaN line items to zero', () => {
    const c = deriveNodeCostPerHour({
      hardwareUsd: -1,
      depreciationYears: Number.NaN,
      powerDrawWatts: -350,
      electricityUsdPerKwh: 0.15,
      otherMonthlyUsd: Number.NaN,
    })
    expect(c.totalUsdPerHour).toBe(0)
  })
})

describe('formatUsdEstimate', () => {
  it('formats dollar-scale figures at 2dp and keeps sub-dollar precision', () => {
    expect(formatUsdEstimate(226.8)).toBe('$226.80')
    expect(formatUsdEstimate(1234.5)).toBe('$1,234.50')
    expect(formatUsdEstimate(0.634)).toBe('$0.634')
    expect(formatUsdEstimate(0.0042)).toBe('$0.0042')
    expect(formatUsdEstimate(-4.8)).toBe('-$4.80')
    expect(formatUsdEstimate(0)).toBe('$0.00')
    expect(formatUsdEstimate(Number.NaN)).toBe('—')
  })
})
