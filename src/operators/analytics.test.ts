import { describe, expect, it } from 'vitest'

import type {
  NodeContractEntry,
  NodeContractRecord,
  OperatorContractEntry,
  OperatorContractRecord,
} from '../algorand/operator-records.ts'
import {
  currentDayIndex,
  dailyRevenueSeries,
  decodeNodeBaseUrl,
  deriveNodeAnalytics,
  deriveOperatorAnalytics,
  deriveProtocolAnalytics,
  formatLatencyMs,
  formatPercent,
  formatTokens,
  formatTokensPerSec,
  formatUsdc,
  groupNodesByOperator,
  REVENUE_BUCKET_COUNT,
  SECONDS_PER_DAY,
  windowedRevenue,
} from './analytics.ts'

type RevenueBucketTuple = OperatorContractRecord['revenueBuckets']

function emptyBuckets(): RevenueBucketTuple {
  return Array.from({ length: REVENUE_BUCKET_COUNT }, () => 0n) as unknown as RevenueBucketTuple
}

function encodeBaseUrl(url: string, fieldWidth = 128): { baseUrl: Uint8Array; baseUrlLen: number } {
  const bytes = new TextEncoder().encode(url)
  const buf = new Uint8Array(fieldWidth)
  buf.set(bytes.subarray(0, fieldWidth))
  return { baseUrl: buf, baseUrlLen: Math.min(bytes.length, fieldWidth) }
}

export function makeNodeContractRecord(
  overrides: Partial<NodeContractRecord> = {},
): NodeContractRecord {
  const { baseUrl, baseUrlLen } = encodeBaseUrl('https://node.example')
  return {
    status: 1,
    signing: 'B'.repeat(58),
    baseUrlLen,
    baseUrl,
    lastActivityAt: 0n,
    ticketsOpened: 0n,
    ticketsSettled: 0n,
    ticketsLapsedSettled: 0n,
    ticketsRefundedInactive: 0n,
    totalRefundedInactiveUsdc: 0n,
    ticketsProtested: 0n,
    totalProtestedUsdc: 0n,
    ticketsFrozenDispute: 0n,
    totalFrozenDisputeUsdc: 0n,
    latencyTotalMs: 0n,
    latencyEwmaMs: 0n,
    totalRevenueGross: 0n,
    bucketsLastDay: 0n,
    revenueBuckets: emptyBuckets() as unknown as NodeContractRecord['revenueBuckets'],
    totalInputTokens: 0n,
    outputUnits: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
    tokensPerSecEwma: 0n,
    usdcEscrowed: 0n,
    staging: 0,
    ticketsResolvedAdmin: 0,
    totalResolvedUsdc: 0n,
    reservedSlots: new Uint8Array(14),
    latencySamples: 0n,
    ...overrides,
  }
}

export function makeOperatorContractRecord(
  overrides: Partial<OperatorContractRecord> = {},
): OperatorContractRecord {
  return {
    owner: 'A'.repeat(58),
    status: 1,
    nfdAppId: 0n,
    nextNodeId: 1n,
    liveNodeCount: 0n,
    lastActivityAt: 0n,
    ticketsOpened: 0n,
    ticketsSettled: 0n,
    ticketsLapsedSettled: 0n,
    ticketsRefundedInactive: 0n,
    totalRefundedInactiveUsdc: 0n,
    ticketsProtested: 0n,
    totalProtestedUsdc: 0n,
    ticketsFrozenDispute: 0n,
    totalFrozenDisputeUsdc: 0n,
    latencyTotalMs: 0n,
    latencyEwmaMs: 0n,
    totalRevenueGross: 0n,
    bucketsLastDay: 0n,
    revenueBuckets: emptyBuckets(),
    totalInputTokens: 0n,
    outputUnits: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
    tokensPerSecEwma: 0n,
    usdcEscrowed: 0n,
    ticketsResolvedAdmin: 0,
    totalResolvedUsdc: 0n,
    reservedSlots: new Uint8Array(14),
    latencySamples: 0n,
    ...overrides,
  }
}

describe('currentDayIndex', () => {
  it('matches floor(unix_seconds / SECONDS_PER_DAY) for pinned dates', () => {
    // 1970-01-01 UTC → day 0
    expect(currentDayIndex(new Date(Date.UTC(1970, 0, 1)))).toBe(0)
    // 1970-01-02 UTC → day 1
    expect(currentDayIndex(new Date(Date.UTC(1970, 0, 2)))).toBe(1)
    // 2026-05-27 UTC → floor(1748304000 / 86400) = 20235
    const d = new Date(Date.UTC(2026, 4, 27))
    expect(currentDayIndex(d)).toBe(Math.floor(d.getTime() / 1000 / SECONDS_PER_DAY))
    // Sub-day instant within UTC day rounds down
    const noon = new Date(Date.UTC(2026, 4, 27, 12, 0, 0))
    expect(currentDayIndex(noon)).toBe(currentDayIndex(d))
  })
})

describe('dailyRevenueSeries', () => {
  it('returns 30 entries ending at currentDay (oldest first)', () => {
    const rec = makeOperatorContractRecord({ bucketsLastDay: 100n })
    const series = dailyRevenueSeries(rec, 100)
    expect(series).toHaveLength(REVENUE_BUCKET_COUNT)
    expect(series[0].day).toBe(100 - REVENUE_BUCKET_COUNT + 1)
    expect(series[REVENUE_BUCKET_COUNT - 1].day).toBe(100)
  })

  it('produces all-zero when bucketsLastDay is 0', () => {
    const rec = makeOperatorContractRecord({ bucketsLastDay: 0n })
    // Even if buckets carry residual values, an unrotated ring reads as zero.
    const buckets = emptyBuckets()
    buckets[0] = 1_000_000n
    rec.revenueBuckets = buckets
    const series = dailyRevenueSeries(rec, 100)
    expect(series.every((d) => d.microUsdc === 0n)).toBe(true)
  })

  it('clamps to recorded coverage when bucketsLastDay is days behind currentDay', () => {
    // bucketsLastDay 5 days behind currentDay; only the slots ≤ lastDay
    // should surface non-zero, and only those still inside the ring window.
    const lastDay = 95
    const currentDay = 100
    const buckets = emptyBuckets()
    buckets[lastDay % REVENUE_BUCKET_COUNT] = 7_000_000n
    buckets[(lastDay - 1) % REVENUE_BUCKET_COUNT] = 3_000_000n
    const rec = makeOperatorContractRecord({
      bucketsLastDay: BigInt(lastDay),
      revenueBuckets: buckets,
    })
    const series = dailyRevenueSeries(rec, currentDay)
    // The 5 days after lastDay (96..100) all read as zero.
    for (let day = lastDay + 1; day <= currentDay; day++) {
      const entry = series.find((d) => d.day === day)
      expect(entry?.microUsdc).toBe(0n)
    }
    // The two stored days surface as written.
    expect(series.find((d) => d.day === lastDay)?.microUsdc).toBe(7_000_000n)
    expect(series.find((d) => d.day === lastDay - 1)?.microUsdc).toBe(3_000_000n)
  })
})

describe('windowedRevenue', () => {
  it('agrees with a hand-summed expectation for a non-trivial distribution', () => {
    // lastDay = currentDay; populate buckets for days 95..100 (6 days).
    const currentDay = 100
    const buckets = emptyBuckets()
    const written: Record<number, bigint> = {
      95: 1_000_000n,
      96: 2_000_000n,
      97: 4_000_000n,
      98: 8_000_000n,
      99: 16_000_000n,
      100: 32_000_000n,
    }
    for (const [day, micro] of Object.entries(written)) {
      buckets[Number(day) % REVENUE_BUCKET_COUNT] = micro
    }
    const rec = makeOperatorContractRecord({
      bucketsLastDay: BigInt(currentDay),
      revenueBuckets: buckets,
    })

    // 1-day window: only currentDay
    expect(windowedRevenue(rec, currentDay, 1)).toBe(32_000_000n)
    // 3-day window: 98+99+100
    expect(windowedRevenue(rec, currentDay, 3)).toBe(8_000_000n + 16_000_000n + 32_000_000n)
    // 7-day window: 95..100 (only 6 written; 94 is zero)
    const sevenSum = Object.values(written).reduce((a, b) => a + b, 0n)
    expect(windowedRevenue(rec, currentDay, 7)).toBe(sevenSum)
    // 30-day window: every written day in the ring
    expect(windowedRevenue(rec, currentDay, REVENUE_BUCKET_COUNT)).toBe(sevenSum)
  })

  it('returns 0n for windowDays 0 or > 30', () => {
    const rec = makeOperatorContractRecord({ bucketsLastDay: 100n })
    expect(windowedRevenue(rec, 100, 0)).toBe(0n)
    expect(windowedRevenue(rec, 100, REVENUE_BUCKET_COUNT + 1)).toBe(0n)
  })

  it('clamps to 0n when bucketsLastDay + 30 <= cutoff', () => {
    // Ring is stale: lastDay = 60, currentDay = 100, so the most recent
    // recorded day (60) sits 40 days back — outside the 30-day ring.
    const buckets = emptyBuckets()
    buckets[60 % REVENUE_BUCKET_COUNT] = 99_000_000n
    const rec = makeOperatorContractRecord({
      bucketsLastDay: 60n,
      revenueBuckets: buckets,
    })
    expect(windowedRevenue(rec, 100, 7)).toBe(0n)
    expect(windowedRevenue(rec, 100, REVENUE_BUCKET_COUNT)).toBe(0n)
  })
})

describe('deriveOperatorAnalytics', () => {
  it('happy path: tickets, settlement rate, in-flight estimate, mean latency', () => {
    const now = new Date(Date.UTC(2026, 4, 27))
    const day = currentDayIndex(now)
    const buckets = emptyBuckets()
    buckets[day % REVENUE_BUCKET_COUNT] = 5_000_000n
    const rec = makeOperatorContractRecord({
      ticketsOpened: 100n,
      ticketsSettled: 80n,
      ticketsLapsedSettled: 10n,
      ticketsRefundedInactive: 5n,
      latencyTotalMs: 9_000n,
      latencyEwmaMs: 120n,
      latencySamples: 90n,
      totalRevenueGross: 5_000_000n,
      bucketsLastDay: BigInt(day),
      revenueBuckets: buckets,
    })

    const a = deriveOperatorAnalytics(rec, now)
    expect(a.ticketsOpened).toBe(100n)
    expect(a.ticketsSettled).toBe(80n)
    expect(a.ticketsLapsedSettled).toBe(10n)
    expect(a.ticketsInFlight).toBe(100n - 80n - 10n - 5n)
    expect(a.settlementRate).toBeCloseTo(0.9)
    // 90 latency samples, 9000 ms total → 100 ms mean. Here every settle was
    // token-primary, so samples happens to equal settled + lapsed.
    expect(a.meanLatencyMs).toBe(100)
    expect(a.revenue24h).toBe(5_000_000n)
  })

  it('mean latency divides by latencySamples, not the settle count', () => {
    // An operator that also serves the dedicated image routes: 90 finalized
    // settles but only 60 of them folded a TTFT. Dividing by 90 would report
    // 100 ms for a node whose real mean TTFT is 150 ms.
    const rec = makeOperatorContractRecord({
      ticketsSettled: 80n,
      ticketsLapsedSettled: 10n,
      latencyTotalMs: 9_000n,
      latencySamples: 60n,
    })
    expect(deriveOperatorAnalytics(rec).meanLatencyMs).toBe(150)
  })

  it('mean latency null on a pre-carve box (latencySamples still 0) despite settles', () => {
    // What every box on chain looks like between updateApplication and its next
    // token settle: real history in the numerator, a zero counter. Reporting
    // null beats dividing that history by 1 and rendering a huge number.
    const rec = makeOperatorContractRecord({
      ticketsSettled: 830n,
      ticketsLapsedSettled: 2n,
      latencyTotalMs: 3_644_160n,
      latencySamples: 0n,
    })
    expect(deriveOperatorAnalytics(rec).meanLatencyMs).toBeNull()
  })

  // The admin's resolveFrozen deletes the box, so a resolved ticket is no
  // longer in flight.
  it('in-flight leaves out tickets the protocol admin resolved', () => {
    const rec = makeOperatorContractRecord({
      ticketsOpened: 100n,
      ticketsSettled: 80n,
      ticketsRefundedInactive: 5n,
      ticketsResolvedAdmin: 3,
    })
    expect(deriveOperatorAnalytics(rec).ticketsInFlight).toBe(100n - 80n - 5n - 3n)
  })

  it('clamps in-flight at 0 when accounted exceeds opened (overlap)', () => {
    const rec = makeOperatorContractRecord({
      ticketsOpened: 5n,
      ticketsSettled: 4n,
      ticketsLapsedSettled: 2n,
      ticketsRefundedInactive: 1n,
    })
    const a = deriveOperatorAnalytics(rec)
    expect(a.ticketsInFlight).toBe(0n)
  })

  it('mean latency null when no settled tickets', () => {
    const rec = makeOperatorContractRecord({
      ticketsOpened: 3n,
      ticketsSettled: 0n,
      ticketsLapsedSettled: 0n,
      latencyTotalMs: 0n,
    })
    const a = deriveOperatorAnalytics(rec)
    expect(a.meanLatencyMs).toBeNull()
  })

  it('settlement rate null when nothing opened', () => {
    const a = deriveOperatorAnalytics(makeOperatorContractRecord())
    expect(a.settlementRate).toBeNull()
  })

  it('surfaces status, fleet, token, and activity fields', () => {
    const active = deriveOperatorAnalytics(
      makeOperatorContractRecord({
        status: 1,
        liveNodeCount: 3n,
        nextNodeId: 5n,
        lastActivityAt: 1_700_000_000n,
        totalInputTokens: 1_200n,
        outputUnits: [0n, 800n, 0n, 0n, 0n, 0n, 0n, 0n],
        tokensPerSecEwma: 42n,
      }),
    )
    expect(active.statusActive).toBe(true)
    expect(active.statusLabel).toBe('Active')
    expect(active.liveNodeCount).toBe(3n)
    // nextNodeId 5 → 4 node ids ever minted.
    expect(active.nodesProvisioned).toBe(4n)
    expect(active.lastActivityAt).toBe(1_700_000_000n)
    expect(active.totalInputTokens).toBe(1_200n)
    expect(active.totalOutputTokens).toBe(800n)
    expect(active.totalTokens).toBe(2_000n)
    expect(active.tokensPerSecEwma).toBe(42n)

    const evicted = deriveOperatorAnalytics(
      makeOperatorContractRecord({ status: 2, nextNodeId: 0n }),
    )
    expect(evicted.statusActive).toBe(false)
    expect(evicted.statusLabel).toBe('Evicted')
    // nextNodeId 0 clamps to 0 rather than underflowing.
    expect(evicted.nodesProvisioned).toBe(0n)
  })

  it('reads produced images from the Images slot, not the Tokens slot', () => {
    const a = deriveOperatorAnalytics(
      makeOperatorContractRecord({
        totalInputTokens: 1_000n,
        // [None, Tokens, Images, Characters, Seconds, …]
        outputUnits: [0n, 800n, 18n, 7n, 3n, 0n, 0n, 0n],
      }),
    )
    expect(a.totalOutputImages).toBe(18n)
    // Images are whole images, not tokens — they must not leak into either the
    // token count or the in+out total.
    expect(a.totalOutputTokens).toBe(800n)
    expect(a.totalTokens).toBe(1_800n)
  })

  it('reports zero images for a text-only operator', () => {
    const a = deriveOperatorAnalytics(
      makeOperatorContractRecord({ outputUnits: [0n, 800n, 0n, 0n, 0n, 0n, 0n, 0n] }),
    )
    expect(a.totalOutputImages).toBe(0n)
  })
})

describe('deriveProtocolAnalytics', () => {
  const entry = (
    id: bigint,
    overrides: Partial<OperatorContractRecord> = {},
  ): OperatorContractEntry => ({
    id,
    record: makeOperatorContractRecord(overrides),
  })

  it('returns a zeroed rollup with no daily slots for an empty set', () => {
    const p = deriveProtocolAnalytics([])
    expect(p.operatorCount).toBe(0)
    expect(p.activeOperatorCount).toBe(0)
    expect(p.liveNodeCount).toBe(0n)
    expect(p.ticketsOpened).toBe(0n)
    expect(p.settlementRate).toBeNull()
    expect(p.totalTokens).toBe(0n)
    expect(p.totalOutputImages).toBe(0n)
    expect(p.revenue30d).toBe(0n)
    expect(p.daily).toEqual([])
  })

  it('sums counters and revenue windows across operators', () => {
    const now = new Date(Date.UTC(2026, 4, 27))
    const day = currentDayIndex(now)
    const buckets = (micro: bigint) => {
      const b = emptyBuckets()
      b[day % REVENUE_BUCKET_COUNT] = micro
      return b
    }
    const entries = [
      entry(1n, {
        status: 1,
        liveNodeCount: 2n,
        ticketsOpened: 100n,
        ticketsSettled: 70n,
        ticketsLapsedSettled: 20n,
        totalInputTokens: 1_000n,
        outputUnits: [0n, 500n, 4n, 0n, 0n, 0n, 0n, 0n],
        tokensPerSecEwma: 30n,
        totalRevenueGross: 5_000_000n,
        bucketsLastDay: BigInt(day),
        revenueBuckets: buckets(5_000_000n),
      }),
      entry(2n, {
        status: 2, // evicted — still counted in totals, not in active count
        liveNodeCount: 1n,
        ticketsOpened: 50n,
        ticketsSettled: 40n,
        ticketsLapsedSettled: 0n,
        totalInputTokens: 250n,
        outputUnits: [0n, 250n, 14n, 0n, 0n, 0n, 0n, 0n],
        tokensPerSecEwma: 12n,
        totalRevenueGross: 3_000_000n,
        bucketsLastDay: BigInt(day),
        revenueBuckets: buckets(3_000_000n),
      }),
    ]

    const p = deriveProtocolAnalytics(entries, now)
    expect(p.operatorCount).toBe(2)
    expect(p.activeOperatorCount).toBe(1)
    expect(p.liveNodeCount).toBe(3n)
    expect(p.ticketsOpened).toBe(150n)
    expect(p.ticketsSettled).toBe(70n + 20n + 40n)
    expect(p.settlementRate).toBeCloseTo((90 + 40) / 150)
    expect(p.totalInputTokens).toBe(1_250n)
    expect(p.totalOutputTokens).toBe(750n)
    expect(p.totalTokens).toBe(2_000n)
    // Images sum across operators and stay out of the token totals above.
    expect(p.totalOutputImages).toBe(18n)
    expect(p.totalRevenueGross).toBe(8_000_000n)
    expect(p.revenue24h).toBe(8_000_000n)
    expect(p.revenue30d).toBe(8_000_000n)
  })

  it('produces a 30-slot daily series that sums the per-operator series slot-for-slot', () => {
    const now = new Date(Date.UTC(2026, 4, 27))
    const day = currentDayIndex(now)
    const b1 = emptyBuckets()
    const b2 = emptyBuckets()
    b1[day % REVENUE_BUCKET_COUNT] = 4_000_000n
    b2[day % REVENUE_BUCKET_COUNT] = 1_000_000n
    b2[(day - 1) % REVENUE_BUCKET_COUNT] = 2_000_000n
    const entries = [
      entry(1n, { bucketsLastDay: BigInt(day), revenueBuckets: b1 }),
      entry(2n, { bucketsLastDay: BigInt(day), revenueBuckets: b2 }),
    ]

    const p = deriveProtocolAnalytics(entries, now)
    expect(p.daily).toHaveLength(REVENUE_BUCKET_COUNT)
    expect(p.daily[REVENUE_BUCKET_COUNT - 1]).toEqual({ day, microUsdc: 5_000_000n })
    expect(p.daily[REVENUE_BUCKET_COUNT - 2]).toEqual({ day: day - 1, microUsdc: 2_000_000n })
    // Sum of the whole series equals the sum of both operators' totals.
    const seriesSum = p.daily.reduce((acc, d) => acc + d.microUsdc, 0n)
    expect(seriesSum).toBe(7_000_000n)
  })
})

describe('decodeNodeBaseUrl', () => {
  it('trims the fixed-width byte field to the live url', () => {
    const rec = makeNodeContractRecord()
    expect(decodeNodeBaseUrl(rec)).toBe('https://node.example')
  })

  it('honors baseUrlLen even if trailing bytes are non-zero', () => {
    // Length-prefix wins: bytes past baseUrlLen are ignored, not decoded.
    const buf = new TextEncoder().encode('https://a.example/EXTRA-GARBAGE')
    const field = new Uint8Array(128)
    field.set(buf)
    const rec = makeNodeContractRecord({ baseUrl: field, baseUrlLen: 'https://a.example'.length })
    expect(decodeNodeBaseUrl(rec)).toBe('https://a.example')
  })
})

describe('deriveNodeAnalytics', () => {
  it('mirrors the operator metric shape plus endpoint identity', () => {
    const now = new Date(Date.UTC(2026, 4, 27))
    const day = currentDayIndex(now)
    const buckets = emptyBuckets()
    buckets[day % REVENUE_BUCKET_COUNT] = 5_000_000n
    const rec = makeNodeContractRecord({
      status: 1,
      signing: 'C'.repeat(58),
      ticketsOpened: 100n,
      ticketsSettled: 80n,
      ticketsLapsedSettled: 10n,
      ticketsRefundedInactive: 5n,
      latencyTotalMs: 9_000n,
      latencyEwmaMs: 120n,
      latencySamples: 90n,
      totalInputTokens: 1_200n,
      outputUnits: [0n, 800n, 6n, 0n, 0n, 0n, 0n, 0n],
      tokensPerSecEwma: 42n,
      totalRevenueGross: 5_000_000n,
      bucketsLastDay: BigInt(day),
      revenueBuckets: buckets as unknown as NodeContractRecord['revenueBuckets'],
    })

    const n = deriveNodeAnalytics(rec, now)
    expect(n.statusActive).toBe(true)
    expect(n.statusLabel).toBe('Active')
    expect(n.signingAddr).toBe('C'.repeat(58))
    expect(n.baseUrl).toBe('https://node.example')
    expect(n.ticketsInFlight).toBe(100n - 80n - 10n - 5n)
    expect(deriveNodeAnalytics({ ...rec, ticketsResolvedAdmin: 3 }, now).ticketsInFlight).toBe(
      100n - 80n - 10n - 5n - 3n,
    )
    expect(n.settlementRate).toBeCloseTo(0.9)
    expect(n.meanLatencyMs).toBe(100)
    // The node twin of the operator case: outputUnits[2] is non-zero (6 images)
    // yet every settle was token-primary, so latencySamples still equals the
    // settle count. That is exactly why a non-zero image unit count cannot be
    // used to infer how many settles skipped the latency fold.
    expect(n.totalTokens).toBe(2_000n)
    expect(n.tokensPerSecEwma).toBe(42n)
    expect(n.totalOutputImages).toBe(6n)
    expect(n.revenue24h).toBe(5_000_000n)
  })

  // A node box carries the same 30-slot ring as its operator, so the wider
  // windows are derivable per node — the surface just has to render them. This
  // pins the case that makes the 24h figure look broken: a node whose last
  // settle was yesterday reads $0 for today but non-zero for 7d/30d.
  it('derives 7d and 30d windows when today’s bucket is empty', () => {
    const now = new Date(Date.UTC(2026, 4, 27))
    const day = currentDayIndex(now)
    const buckets = emptyBuckets()
    buckets[(day - 1) % REVENUE_BUCKET_COUNT] = 4_000_000n
    buckets[(day - 9) % REVENUE_BUCKET_COUNT] = 1_000_000n
    const n = deriveNodeAnalytics(
      makeNodeContractRecord({
        totalRevenueGross: 5_000_000n,
        bucketsLastDay: BigInt(day - 1),
        revenueBuckets: buckets as unknown as NodeContractRecord['revenueBuckets'],
      }),
      now,
    )
    expect(n.revenue24h).toBe(0n)
    expect(n.revenue7d).toBe(4_000_000n)
    expect(n.revenue30d).toBe(5_000_000n)
    expect(n.avgDaily7d).toBe(4_000_000n / 7n)
    expect(n.avgDaily30d).toBe(5_000_000n / 30n)
    expect(n.daily).toHaveLength(REVENUE_BUCKET_COUNT)
    expect(n.daily[REVENUE_BUCKET_COUNT - 1]).toEqual({ day, microUsdc: 0n })
    expect(n.daily[REVENUE_BUCKET_COUNT - 2]).toEqual({ day: day - 1, microUsdc: 4_000_000n })
  })

  it('labels a non-active status as Inactive', () => {
    const n = deriveNodeAnalytics(makeNodeContractRecord({ status: 0 }))
    expect(n.statusActive).toBe(false)
    expect(n.statusLabel).toBe('Inactive')
  })
})

describe('groupNodesByOperator', () => {
  it('buckets nodes by operator id, preserving arrival order', () => {
    const entries: NodeContractEntry[] = [
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord() },
      { operatorId: 1n, nodeId: 2n, record: makeNodeContractRecord() },
      { operatorId: 3n, nodeId: 1n, record: makeNodeContractRecord() },
    ]
    const grouped = groupNodesByOperator(entries)
    expect([...grouped.keys()]).toEqual([1n, 3n])
    expect(grouped.get(1n)?.map((e) => e.nodeId)).toEqual([1n, 2n])
    expect(grouped.get(3n)?.map((e) => e.nodeId)).toEqual([1n])
    // An operator with no nodes simply has no entry.
    expect(grouped.get(2n)).toBeUndefined()
  })

  it('returns an empty map for no entries', () => {
    expect(groupNodesByOperator([]).size).toBe(0)
  })
})

describe('formatTokens', () => {
  it('renders raw with separators below 10k', () => {
    expect(formatTokens(0n)).toBe('0')
    expect(formatTokens(42n)).toBe('42')
    expect(formatTokens(9_999n)).toBe('9,999')
  })

  it('uses K/M/B suffixes with one trimmed decimal at and above 10k', () => {
    expect(formatTokens(10_000n)).toBe('10K')
    expect(formatTokens(12_500n)).toBe('12.5K')
    expect(formatTokens(1_000_000n)).toBe('1M')
    expect(formatTokens(1_250_000n)).toBe('1.2M')
    expect(formatTokens(3_400_000_000n)).toBe('3.4B')
  })

  it('renders negatives with a leading minus', () => {
    expect(formatTokens(-12_500n)).toBe('-12.5K')
  })
})

describe('formatTokensPerSec', () => {
  it('renders a compact rate with a tok/s suffix', () => {
    expect(formatTokensPerSec(42n)).toBe('42 tok/s')
    expect(formatTokensPerSec(12_500n)).toBe('12.5K tok/s')
  })

  it('returns em-dash for zero / negative', () => {
    expect(formatTokensPerSec(0n)).toBe('—')
    expect(formatTokensPerSec(-5n)).toBe('—')
  })
})

describe('formatUsdc', () => {
  it('handles bigint and number inputs', () => {
    expect(formatUsdc(0n)).toBe('$0.00')
    expect(formatUsdc(1_000_000n)).toBe('$1.00')
    expect(formatUsdc(2_500_000)).toBe('$2.50')
  })

  it('renders negative values with a leading minus', () => {
    expect(formatUsdc(-1_250_000n)).toBe('-$1.25')
  })

  it('preserves sub-cent precision when present', () => {
    // 0.123456 USDC → 3 trailing zeros stripped, 3 sig digits remain
    expect(formatUsdc(123_456n)).toBe('$0.123456')
    expect(formatUsdc(100_000n)).toBe('$0.10')
    expect(formatUsdc(110_000n)).toBe('$0.11')
  })
})

describe('formatPercent', () => {
  it('keeps one fractional digit below the >=99.95% boundary', () => {
    expect(formatPercent(0.9)).toBe('90.0%')
    expect(formatPercent(0.999)).toBe('99.9%')
    // 0.9994 * 100 is 99.94000000000001 under IEEE 754 — rounds to 99.9.
    expect(formatPercent(0.9994)).toBe('99.9%')
  })

  it('rounds to an integer at or above the >=99.95% boundary', () => {
    // 0.9999 * 100 is 99.99000000000001 — toFixed(0) → "100".
    expect(formatPercent(0.9999)).toBe('100%')
    expect(formatPercent(1)).toBe('100%')
  })

  it('returns em-dash for null / non-finite', () => {
    expect(formatPercent(null)).toBe('—')
    expect(formatPercent(Number.NaN)).toBe('—')
  })
})

describe('formatLatencyMs', () => {
  it('uses ms below 1 second', () => {
    expect(formatLatencyMs(450)).toBe('450 ms')
    expect(formatLatencyMs(999)).toBe('999 ms')
  })

  it('uses 2-decimal seconds in [1s, 10s)', () => {
    expect(formatLatencyMs(1_000)).toBe('1.00 s')
    expect(formatLatencyMs(1_500)).toBe('1.50 s')
    expect(formatLatencyMs(5_120)).toBe('5.12 s')
  })

  it('uses 1-decimal seconds at >= 10s', () => {
    expect(formatLatencyMs(10_000)).toBe('10.0 s')
    expect(formatLatencyMs(125_000)).toBe('125.0 s')
  })

  it('returns em-dash for null / zero / negative', () => {
    expect(formatLatencyMs(null)).toBe('—')
    expect(formatLatencyMs(0)).toBe('—')
    expect(formatLatencyMs(-5)).toBe('—')
  })
})
