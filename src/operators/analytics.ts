// Off-chain derivations over the operator's on-chain box record. The
// canonical algorithm lives in zerosignal/go/escrow/operators.go
// (windowedRevenue + the Revenue24h/7d/30d wrappers); this file is a
// transparent mirror so the dashboard's windowed numbers agree with what
// a proxy/registry reader computes. Drift between this module and the
// on-chain windowedRevenue is a correctness bug — the
// `./analytics.test.ts` suite is the load-bearing artefact that keeps
// the mirror honest.

import { UsageType } from '@txnlab/zs-proto'

import type {
  NodeContractEntry,
  NodeContractRecord,
  OperatorContractEntry,
  OperatorContractRecord,
} from '../algorand/operator-records.ts'

export const REVENUE_BUCKET_COUNT = 30
export const SECONDS_PER_DAY = 86_400

// Output is metered per modality in the on-chain `outputUnits[8]` array,
// indexed by UsageType (Tokens=1, Images=2, …) — the scalar `totalOutputTokens`
// the box used to carry is gone. The dashboard's "output tokens" metric is the
// Tokens slot; image / other-modality units live in their own slots. Shared
// across the operator and node rollups (both boxes carry `outputUnits`).
function tokenOutputUnits(record: Pick<OperatorContractRecord, 'outputUnits'>): bigint {
  return record.outputUnits[UsageType.Tokens]
}

// Produced-image volume — outputUnits[UsageType.Images]. Credited by both the
// dedicated /v1/images/* route settle (primary usage type Images) and an in-loop
// image tool turn (aux usage type Images), so it counts whole produced images,
// not tokens. 0 for text-only operators. The remaining slots (Characters,
// Seconds) have no writer yet, so nothing derives them.
function imageOutputUnits(record: Pick<OperatorContractRecord, 'outputUnits'>): bigint {
  return record.outputUnits[UsageType.Images]
}

// Operator box status, mirroring the contract's OPERATOR_STATUS_* (see
// ZeroSignalEscrow.algo.ts / proto/go/escrow, and the private copy in
// `../algorand/operators.ts`). Eviction is a soft tombstone: the box and
// its metrics survive, but the operator is dead for routing. Node boxes use
// the same active sentinel for their own status field.
export const OPERATOR_STATUS_ACTIVE = 1
export const NODE_STATUS_ACTIVE = 1

// The on-chain revenue ring is shared field-for-field between the operator
// box and each node box, so the windowing/series helpers below operate on
// either via this structural slice rather than the full record type.
type RevenueRing = Pick<OperatorContractRecord, 'bucketsLastDay' | 'revenueBuckets'>

// USDC on chain is microUSDC (6 decimals). formatUsdc renders a
// human "$X.YY" string, keeping up to 6 fractional digits when the
// amount carries sub-cent precision and padding to 2 otherwise.
export function formatUsdc(microUsdc: bigint | number): string {
  const n = typeof microUsdc === 'bigint' ? microUsdc : BigInt(Math.trunc(microUsdc))
  const negative = n < 0n
  const abs = negative ? -n : n
  const whole = abs / 1_000_000n
  const fracRaw = (abs % 1_000_000n).toString().padStart(6, '0')
  const trimmed = fracRaw.replace(/0+$/, '')
  const frac = trimmed.length === 0 ? '00' : trimmed.length === 1 ? `${trimmed}0` : trimmed
  return `${negative ? '-' : ''}$${whole.toLocaleString()}.${frac}`
}

// currentDayIndex is floor(unix_seconds / SECONDS_PER_DAY) for the
// supplied instant — the same day index the contract uses to key the
// revenue ring. now.getTime() is epoch-ms (timezone-independent), so
// this is a pure UTC day index, matching floor(latestTimestamp / 86_400)
// on chain.
export function currentDayIndex(now: Date = new Date()): number {
  return Math.floor(now.getTime() / 1000 / SECONDS_PER_DAY)
}

// formatDayIndex renders an on-chain day index (floor(unix_seconds /
// SECONDS_PER_DAY)) as a short calendar date. Forced to UTC so the label
// names the same calendar day the contract bucketed into — without the
// timeZone pin, a viewer west of UTC would see the previous day for a
// bucket written just after UTC midnight.
export function formatDayIndex(dayIndex: number): string {
  const d = new Date(dayIndex * SECONDS_PER_DAY * 1000)
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

// daysAgoLabel describes how long ago a day-granular on-chain value (e.g.
// bucketsLastDay) is, in whole UTC days. The field carries no sub-day
// precision, so this stays coarser than relativeFromNow on purpose.
// Negative deltas (clock skew / future-stamped block) clamp to "today".
export function daysAgoLabel(dayIndex: number, now: Date = new Date()): string {
  const delta = currentDayIndex(now) - dayIndex
  if (delta <= 0) return 'today (UTC)'
  if (delta === 1) return 'yesterday (UTC)'
  return `${delta} days ago (UTC)`
}

export interface DailyRevenue {
  // floor(unix_seconds / 86_400) for the day this slot represents.
  day: number
  microUsdc: bigint
}

// dailyRevenueSeries expands the 30-slot ring into a chronological
// array (oldest first) of the trailing 30 calendar days ending at
// `currentDay` inclusive. A day with no recorded bucket — older than
// what's on chain, or in the future relative to bucketsLastDay — reads
// as 0, matching the on-chain zero-on-rotation guarantee.
export function dailyRevenueSeries(record: RevenueRing, currentDay: number): DailyRevenue[] {
  const lastDay = Number(record.bucketsLastDay)
  const cutoff = currentDay - REVENUE_BUCKET_COUNT + 1
  const out: DailyRevenue[] = []
  for (let i = REVENUE_BUCKET_COUNT - 1; i >= 0; i--) {
    const day = currentDay - i
    let micro = 0n
    if (lastDay > 0 && day >= cutoff && day <= lastDay && lastDay - day < REVENUE_BUCKET_COUNT) {
      micro = record.revenueBuckets[day % REVENUE_BUCKET_COUNT]
    }
    out.push({ day, microUsdc: micro })
  }
  return out
}

// windowedRevenue sums the operator's gross revenue over the trailing
// `windowDays` calendar days ending at `currentDay` inclusive. Mirrors
// escrow.windowedRevenue: a blind sum of in-window slots, with a
// defensive day-stamp filter for slots the contract hasn't cleared.
export function windowedRevenue(
  record: RevenueRing,
  currentDay: number,
  windowDays: number,
): bigint {
  if (windowDays <= 0 || windowDays > REVENUE_BUCKET_COUNT) return 0n
  const lastDay = Number(record.bucketsLastDay)
  if (lastDay === 0) return 0n
  if (currentDay < lastDay) return 0n
  const cutoff = currentDay + 1 > windowDays ? currentDay - windowDays + 1 : 0
  if (lastDay + REVENUE_BUCKET_COUNT <= cutoff) return 0n
  let total = 0n
  for (let step = 0; step < REVENUE_BUCKET_COUNT; step++) {
    if (step > lastDay) break
    const dayIdx = lastDay - step
    if (dayIdx < cutoff) break
    if (dayIdx > currentDay) continue
    total += record.revenueBuckets[dayIdx % REVENUE_BUCKET_COUNT]
  }
  return total
}

export interface OperatorAnalytics {
  // Box status. `statusActive` is the routable/healthy flag; `statusLabel`
  // is the human rendering ('Active' | 'Evicted').
  statusActive: boolean
  statusLabel: 'Active' | 'Evicted'

  // Fleet. liveNodeCount is the operator's currently-registered node boxes;
  // nodesProvisioned is how many node ids have ever been minted
  // (nextNodeId − 1, clamped at 0).
  liveNodeCount: bigint
  nodesProvisioned: bigint

  // Last on-chain activity, unix seconds (0 = sentinel "never").
  lastActivityAt: bigint

  // Lifetime token throughput. in + out = total. tokensPerSecEwma is the
  // recent decode-rate EWMA the dispatch ranker also reads.
  totalInputTokens: bigint
  totalOutputTokens: bigint
  totalTokens: bigint
  tokensPerSecEwma: bigint
  // Produced-image volume (lifetime). Whole images, not tokens — so it is
  // deliberately NOT folded into totalTokens.
  totalOutputImages: bigint

  // Lifetime ticket population.
  ticketsOpened: bigint
  ticketsSettled: bigint
  ticketsLapsedSettled: bigint
  ticketsRefundedInactive: bigint
  ticketsProtested: bigint
  ticketsFrozenDispute: bigint
  // Tickets opened whose box is still on chain: open, pending-settle, or
  // frozen until the protocol admin resolves it. Clamped at 0 — refunded /
  // frozen / protested counts can overlap, and the resolved count saturates
  // at 65535, so this is a floor estimate.
  ticketsInFlight: bigint
  // (settled + lapsedSettled) / opened, or null when nothing opened.
  settlementRate: number | null

  // Dollar value sitting in non-happy outcomes (microUSDC).
  totalRefundedInactiveUsdc: bigint
  totalProtestedUsdc: bigint
  totalFrozenDisputeUsdc: bigint

  // Time-to-first-token, milliseconds. Both are TTFT, not end-to-end service
  // time, and both come from the contract's per-node/per-operator aggregates.
  //
  // meanLatencyMs divides by record.latencySamples — the contract's count of
  // settles that actually folded a TTFT. Do NOT switch the denominator to
  // ticketsSettled + ticketsLapsedSettled: latencyTotalMs accumulates only on
  // token-output settles (the `outputUsageType === USAGE_TOKENS` guard in
  // ZeroSignalEscrow.algo.ts), so counting image-primary settles (the live
  // /v1/images/* routes) understates the mean. That was the bug latencySamples
  // was added to close.
  //
  // Nor can outputUnits substitute for it: an in-chat tool image rides the AUX
  // slot of a token-primary settle, so a non-zero image unit count does NOT
  // imply an image-primary settle. The box carries per-modality output volume,
  // never per-modality settle counts — which is why the counter had to go on
  // chain rather than be derived here.
  //
  // null until the first token settle. On a box written before latencySamples
  // shipped it reads 0, and the contract seeds it from the old denominator on
  // the next token settle, so a pre-existing operator's mean is approximate
  // until new samples dominate.
  //
  // ewmaLatencyMs has no denominator and was never affected. It is also the
  // field ROUTING reads (proxy responsivenessTerms / client dispatch-
  // candidates), so when the two disagree the EWMA predicts where requests go.
  meanLatencyMs: number | null
  ewmaLatencyMs: bigint

  // Revenue, microUSDC. Only gross is kept on chain now — the legacy
  // totalRevenueNet field was dropped in the operator/node split.
  totalRevenueGross: bigint
  revenue24h: bigint
  revenue7d: bigint
  revenue30d: bigint
  // 7d / 7 and 30d / 30 daily averages (microUSDC, integer-floored).
  avgDaily7d: bigint
  avgDaily30d: bigint

  bucketsLastDay: bigint
  daily: DailyRevenue[]
}

export function deriveOperatorAnalytics(
  record: OperatorContractRecord,
  now: Date = new Date(),
): OperatorAnalytics {
  const day = currentDayIndex(now)
  const settled = record.ticketsSettled + record.ticketsLapsedSettled
  const accounted = settled + record.ticketsRefundedInactive + BigInt(record.ticketsResolvedAdmin)
  const inFlight = record.ticketsOpened > accounted ? record.ticketsOpened - accounted : 0n
  const settlementRate =
    record.ticketsOpened > 0n ? Number(settled) / Number(record.ticketsOpened) : null
  // latencySamples, not `settled` — see the field docs above.
  const meanLatencyMs =
    record.latencySamples > 0n
      ? Number(record.latencyTotalMs) / Number(record.latencySamples)
      : null

  const revenue24h = windowedRevenue(record, day, 1)
  const revenue7d = windowedRevenue(record, day, 7)
  const revenue30d = windowedRevenue(record, day, REVENUE_BUCKET_COUNT)

  const statusActive = Number(record.status) === OPERATOR_STATUS_ACTIVE
  const nodesProvisioned = record.nextNodeId > 0n ? record.nextNodeId - 1n : 0n

  return {
    statusActive,
    statusLabel: statusActive ? 'Active' : 'Evicted',
    liveNodeCount: record.liveNodeCount,
    nodesProvisioned,
    lastActivityAt: record.lastActivityAt,
    totalInputTokens: record.totalInputTokens,
    totalOutputTokens: tokenOutputUnits(record),
    totalTokens: record.totalInputTokens + tokenOutputUnits(record),
    tokensPerSecEwma: record.tokensPerSecEwma,
    totalOutputImages: imageOutputUnits(record),
    ticketsOpened: record.ticketsOpened,
    ticketsSettled: record.ticketsSettled,
    ticketsLapsedSettled: record.ticketsLapsedSettled,
    ticketsRefundedInactive: record.ticketsRefundedInactive,
    ticketsProtested: record.ticketsProtested,
    ticketsFrozenDispute: record.ticketsFrozenDispute,
    ticketsInFlight: inFlight,
    settlementRate,
    totalRefundedInactiveUsdc: record.totalRefundedInactiveUsdc,
    totalProtestedUsdc: record.totalProtestedUsdc,
    totalFrozenDisputeUsdc: record.totalFrozenDisputeUsdc,
    meanLatencyMs,
    ewmaLatencyMs: record.latencyEwmaMs,
    totalRevenueGross: record.totalRevenueGross,
    revenue24h,
    revenue7d,
    revenue30d,
    avgDaily7d: revenue7d / 7n,
    avgDaily30d: revenue30d / BigInt(REVENUE_BUCKET_COUNT),
    bucketsLastDay: record.bucketsLastDay,
    daily: dailyRevenueSeries(record, day),
  }
}

// Per-node derivation. A node box carries the same reliability / latency /
// revenue / token metric set as its operator (the operator box is the
// rollup), plus the node's own endpoint identity: signing address and base
// URL. `decodeNodeBaseUrl` trims the fixed-width on-chain byte field down to
// the live URL the same way the chat-path catalog reader does.
export interface NodeAnalytics {
  statusActive: boolean
  statusLabel: 'Active' | 'Inactive'
  signingAddr: string
  baseUrl: string

  lastActivityAt: bigint

  totalInputTokens: bigint
  totalOutputTokens: bigint
  totalTokens: bigint
  tokensPerSecEwma: bigint
  totalOutputImages: bigint

  ticketsOpened: bigint
  ticketsSettled: bigint
  ticketsLapsedSettled: bigint
  ticketsRefundedInactive: bigint
  ticketsProtested: bigint
  ticketsFrozenDispute: bigint
  ticketsInFlight: bigint
  settlementRate: number | null

  totalRefundedInactiveUsdc: bigint
  totalProtestedUsdc: bigint
  totalFrozenDisputeUsdc: bigint

  // TTFT, milliseconds. Same notes as the operator rollup above: meanLatencyMs
  // divides by latencySamples (never by the settle count), and ewmaLatencyMs is
  // the field routing actually reads. See OperatorAnalytics.meanLatencyMs.
  meanLatencyMs: number | null
  ewmaLatencyMs: bigint

  totalRevenueGross: bigint
  revenue24h: bigint
  revenue7d: bigint
  revenue30d: bigint
  avgDaily7d: bigint
  avgDaily30d: bigint

  bucketsLastDay: bigint
  daily: DailyRevenue[]
}

// Trim a node box's fixed-width baseUrl byte field (length-prefixed by
// baseUrlLen) down to its live string, dropping the zero padding — same
// derivation the routable-node adapter in `../algorand/operators.ts` uses.
export function decodeNodeBaseUrl(
  record: Pick<NodeContractRecord, 'baseUrl' | 'baseUrlLen'>,
): string {
  const len = Number(record.baseUrlLen)
  const slice = record.baseUrl.subarray(0, len)
  let end = slice.length
  while (end > 0 && slice[end - 1] === 0) end--
  return new TextDecoder().decode(slice.subarray(0, end))
}

export function deriveNodeAnalytics(
  record: NodeContractRecord,
  now: Date = new Date(),
): NodeAnalytics {
  const day = currentDayIndex(now)
  const settled = record.ticketsSettled + record.ticketsLapsedSettled
  const accounted = settled + record.ticketsRefundedInactive + BigInt(record.ticketsResolvedAdmin)
  const inFlight = record.ticketsOpened > accounted ? record.ticketsOpened - accounted : 0n
  const settlementRate =
    record.ticketsOpened > 0n ? Number(settled) / Number(record.ticketsOpened) : null
  // latencySamples, not `settled` — see the field docs above.
  const meanLatencyMs =
    record.latencySamples > 0n
      ? Number(record.latencyTotalMs) / Number(record.latencySamples)
      : null

  const revenue24h = windowedRevenue(record, day, 1)
  const revenue7d = windowedRevenue(record, day, 7)
  const revenue30d = windowedRevenue(record, day, REVENUE_BUCKET_COUNT)

  const statusActive = Number(record.status) === NODE_STATUS_ACTIVE

  return {
    statusActive,
    statusLabel: statusActive ? 'Active' : 'Inactive',
    signingAddr: record.signing,
    baseUrl: decodeNodeBaseUrl(record),
    lastActivityAt: record.lastActivityAt,
    totalInputTokens: record.totalInputTokens,
    totalOutputTokens: tokenOutputUnits(record),
    totalTokens: record.totalInputTokens + tokenOutputUnits(record),
    tokensPerSecEwma: record.tokensPerSecEwma,
    totalOutputImages: imageOutputUnits(record),
    ticketsOpened: record.ticketsOpened,
    ticketsSettled: record.ticketsSettled,
    ticketsLapsedSettled: record.ticketsLapsedSettled,
    ticketsRefundedInactive: record.ticketsRefundedInactive,
    ticketsProtested: record.ticketsProtested,
    ticketsFrozenDispute: record.ticketsFrozenDispute,
    ticketsInFlight: inFlight,
    settlementRate,
    totalRefundedInactiveUsdc: record.totalRefundedInactiveUsdc,
    totalProtestedUsdc: record.totalProtestedUsdc,
    totalFrozenDisputeUsdc: record.totalFrozenDisputeUsdc,
    meanLatencyMs,
    ewmaLatencyMs: record.latencyEwmaMs,
    totalRevenueGross: record.totalRevenueGross,
    revenue24h,
    revenue7d,
    revenue30d,
    avgDaily7d: revenue7d / 7n,
    avgDaily30d: revenue30d / BigInt(REVENUE_BUCKET_COUNT),
    bucketsLastDay: record.bucketsLastDay,
    daily: dailyRevenueSeries(record, day),
  }
}

// Group node entries by operator id into a Map preserving the
// (operatorId, nodeId)-ascending order they arrive in, so a card can pull
// `nodesByOperator.get(operatorId)` without re-filtering the whole list per
// card. Operators with no node boxes simply have no map entry.
export function groupNodesByOperator(
  entries: readonly NodeContractEntry[],
): Map<bigint, NodeContractEntry[]> {
  const out = new Map<bigint, NodeContractEntry[]>()
  for (const entry of entries) {
    const bucket = out.get(entry.operatorId)
    if (bucket) bucket.push(entry)
    else out.set(entry.operatorId, [entry])
  }
  return out
}

// Network-wide rollup over every registered operator box. A flat fold of
// the same on-chain counters the per-operator derivation reads, so the
// headline figures agree with the sum of the cards beneath them. Pure: the
// caller supplies `now` so the day-windowed sums and the SSR/CSR render
// agree on the same UTC day index.
export interface ProtocolAnalytics {
  operatorCount: number
  activeOperatorCount: number
  liveNodeCount: bigint

  ticketsOpened: bigint
  ticketsSettled: bigint
  // (settled + lapsedSettled) / opened across the whole network, or null
  // when nothing has opened anywhere.
  settlementRate: number | null

  totalInputTokens: bigint
  totalOutputTokens: bigint
  totalTokens: bigint

  // There is deliberately no throughput figure here. tokensPerSecEwma is an
  // instantaneous RATE smoothed over a record's last ~10 token settles, so
  // summing it across operators is dimensionally meaningless — registering an
  // operator raised the old "network throughput" with no extra traffic, and
  // one mis-measured node dominated the total. The surface shows the median
  // over node records instead (medianNodeDecodeTokensPerSec in
  // ./earnings-estimator), which cannot live here: this function folds
  // OPERATOR boxes, and an operator's EWMA is its own fold over every settle
  // across all of its nodes — NOT an aggregate of the node EWMAs, so neither
  // can be derived from the other.

  // Network-wide produced-image volume. Whole images, so it sits beside the
  // token totals rather than inside them.
  totalOutputImages: bigint

  totalRevenueGross: bigint
  revenue24h: bigint
  revenue7d: bigint
  revenue30d: bigint

  // Element-wise sum of every operator's 30-day series (oldest first), for
  // the network-wide overview sparkline. Empty when there are no operators.
  daily: DailyRevenue[]
}

export function deriveProtocolAnalytics(
  entries: readonly OperatorContractEntry[],
  now: Date = new Date(),
): ProtocolAnalytics {
  const day = currentDayIndex(now)

  let activeOperatorCount = 0
  let liveNodeCount = 0n
  let ticketsOpened = 0n
  let settledTotal = 0n
  let totalInputTokens = 0n
  let totalOutputTokens = 0n
  let totalOutputImages = 0n
  let totalRevenueGross = 0n
  let revenue24h = 0n
  let revenue7d = 0n
  let revenue30d = 0n

  // Per-day accumulator keyed by day index, summed across operators, then
  // expanded to the canonical trailing-30 series so the result lines up
  // slot-for-slot with each card's own `daily`.
  const dailyMicroByDay = new Map<number, bigint>()

  for (const { record } of entries) {
    if (Number(record.status) === OPERATOR_STATUS_ACTIVE) activeOperatorCount += 1
    liveNodeCount += record.liveNodeCount
    ticketsOpened += record.ticketsOpened
    settledTotal += record.ticketsSettled + record.ticketsLapsedSettled
    totalInputTokens += record.totalInputTokens
    totalOutputTokens += tokenOutputUnits(record)
    totalOutputImages += imageOutputUnits(record)
    totalRevenueGross += record.totalRevenueGross
    revenue24h += windowedRevenue(record, day, 1)
    revenue7d += windowedRevenue(record, day, 7)
    revenue30d += windowedRevenue(record, day, REVENUE_BUCKET_COUNT)
    for (const slot of dailyRevenueSeries(record, day)) {
      dailyMicroByDay.set(slot.day, (dailyMicroByDay.get(slot.day) ?? 0n) + slot.microUsdc)
    }
  }

  const daily: DailyRevenue[] =
    entries.length === 0
      ? []
      : Array.from({ length: REVENUE_BUCKET_COUNT }, (_, i) => {
          const d = day - (REVENUE_BUCKET_COUNT - 1) + i
          return { day: d, microUsdc: dailyMicroByDay.get(d) ?? 0n }
        })

  return {
    operatorCount: entries.length,
    activeOperatorCount,
    liveNodeCount,
    ticketsOpened,
    ticketsSettled: settledTotal,
    settlementRate: ticketsOpened > 0n ? Number(settledTotal) / Number(ticketsOpened) : null,
    totalInputTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    totalOutputImages,
    totalRevenueGross,
    revenue24h,
    revenue7d,
    revenue30d,
    daily,
  }
}

// Formatting helpers shared by the detail page.

// formatTokens renders a token count compactly: raw below 10k, then a
// K/M/B suffix with up to one fractional digit (trimmed when it's .0).
// Designed to sit on `tabular-nums` tiles next to USDC figures.
export function formatTokens(tokens: bigint | number): string {
  const n = typeof tokens === 'bigint' ? tokens : BigInt(Math.trunc(tokens))
  if (n < 0n) return `-${formatTokens(-n)}`
  if (n < 10_000n) return n.toLocaleString()
  const units: Array<[bigint, string]> = [
    [1_000_000_000n, 'B'],
    [1_000_000n, 'M'],
    [1_000n, 'K'],
  ]
  for (const [div, suffix] of units) {
    if (n >= div) {
      // One decimal of precision via integer math (×10 then /div), so a
      // bigint past Number's safe range still rounds correctly.
      const tenths = (n * 10n) / div
      const whole = tenths / 10n
      const frac = tenths % 10n
      return frac === 0n ? `${whole}${suffix}` : `${whole}.${frac}${suffix}`
    }
  }
  return n.toLocaleString()
}

// formatTokensPerSec renders a tok/s rate. Sub-1 reads as "—" (no signal);
// otherwise the compact token formatter plus a "tok/s" suffix.
export function formatTokensPerSec(tps: bigint | number): string {
  const n = typeof tps === 'bigint' ? tps : BigInt(Math.trunc(tps))
  if (n <= 0n) return '—'
  return `${formatTokens(n)} tok/s`
}

export function formatLatencyMs(ms: number | bigint | null): string {
  if (ms === null) return '—'
  const n = typeof ms === 'bigint' ? Number(ms) : ms
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n < 1000) return `${Math.round(n)} ms`
  return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s`
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—'
  return `${(ratio * 100).toFixed(ratio >= 0.9995 ? 0 : 1)}%`
}

// formatUnixSeconds renders a uint64 unix-seconds timestamp from the
// box (0 = sentinel "never") as a locale date-time, with a relative
// suffix when it's in the recent past.
export function formatUnixSeconds(secs: bigint | number): string {
  const n = typeof secs === 'bigint' ? secs : BigInt(Math.trunc(secs))
  if (n === 0n) return 'never'
  const ms = Number(n) * 1000
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return n.toString()
  return `${d.toLocaleString(undefined, { hour12: false })} (${relativeFromNow(ms)})`
}

export function relativeFromNow(ms: number): string {
  const deltaSec = Math.round((Date.now() - ms) / 1000)
  const past = deltaSec >= 0
  const s = Math.abs(deltaSec)
  const fmt = (value: number, unit: string) => {
    const n = Math.max(0, Math.floor(value))
    const label = `${n} ${unit}${n === 1 ? '' : 's'}`
    return past ? `${label} ago` : `in ${label}`
  }
  if (s < 60) return fmt(s, 'second')
  if (s < 3600) return fmt(s / 60, 'minute')
  if (s < 86_400) return fmt(s / 3600, 'hour')
  if (s < 86_400 * 30) return fmt(s / 86_400, 'day')
  if (s < 86_400 * 365) return fmt(s / (86_400 * 30), 'month')
  return fmt(s / (86_400 * 365), 'year')
}
