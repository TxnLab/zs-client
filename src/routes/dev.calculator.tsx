// /dev/calculator — operator earnings calculator.
//
// A what-if surface for prospective (and current) operators. Left card: the
// three assumption groups (01 pricing, 02 capacity & demand, 03 node cost as
// an owned-hardware sheet or a rental price). Right card: the verdict — net
// profit over 30 days, a profit-vs-utilization curve with the break-even
// crossing marked, and the supporting stats. The pure math (projection,
// market rollup, node-cost breakdown) lives in
// `src/operators/earnings-estimator.ts`; this page is layout + live-data
// plumbing.
//
// The earnings model is the additive-fee settlement flow: the rate an operator
// advertises is its NET take — payers pay the protocol fee (feeBps) on top,
// straight to the treasury — so there is no revenue split to model. Cached
// input is first-class, mirroring the protocol's cache-read pricing (details
// `cache_read_rate_usd_per_1m`, ticket `cache_read_rate`, receipt
// `cached_input_count`): the cache-hit share of input bills at the advertised
// cached rate, and in passthrough mode the same tokens cost the provider's
// cached price — on cache-heavy workloads that swing dominates unit economics.
// The dominant unknown is demand (utilization), which no calculator can promise;
// the surface grounds that honestly (break-even markers, the vs-network
// demand multiple flagged as a ceiling) instead of letting a hopeful slider
// imply guaranteed income.
//
// Intentionally ungated, like /dev/analytics: it renders only public data
// (on-chain rollups + /v1/zs/details probes) plus purely local what-if inputs,
// and it's meant to be linkable for operator recruitment.
//
// Known limitation shared with /dev/analytics: under privacy mode the
// /v1/zs/details probes need the ambient relay pool, which only ChatView's
// SyncActiveOperatorBinding populates today — on a direct load of this page
// the model market row hides (no probed models) until that's fixed.

import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, Copy, Info, TriangleAlert } from 'lucide-react'

import { DocsLink } from '@/components/docs-link'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

import { useOperatorCatalog } from '../operators/catalog'
import {
  deriveEarningsEstimate,
  deriveModelMarkets,
  deriveNodeCostPerHour,
  formatUsdEstimate,
  medianNodeDecodeTokensPerSec,
  networkInputPerOutput,
  type EarningsEstimate,
} from '../operators/earnings-estimator'
import { serializeNodeConfig, type CalculatorScenario } from '../operators/export-config'
import { deriveProtocolAnalytics, formatTokens } from '../operators/analytics'
import { listNodeContractRecords, listOperatorContractRecords } from '../algorand/operator-records'
import { useProtocolFeeBps } from '../algorand/use-settlement-fee'
import { ModelFamilyGlyph } from '../chat/model-family-icon'

// Shares the analytics page's ambient background treatment (`.zs-glow`).
import './-dev-pages.css'
import { MarketingLink } from '@/components/marketing-link'

export const Route = createFileRoute('/dev/calculator')({
  // One provider for every info bubble on the page, so hovering across them
  // shares a single open delay (mirrors the composer strip's arrangement).
  component: () => (
    <TooltipProvider>
      <CalculatorPage />
    </TooltipProvider>
  ),
})

// Same query keys as /dev/analytics, so navigating between the two surfaces
// reuses one cache entry instead of re-reading the chain.
const OPERATORS_QUERY_KEY = ['operator-contract-records'] as const
const NODES_QUERY_KEY = ['node-contract-records'] as const

// Sentinel Select value for "no model picked — rates are hand-entered".
const CUSTOM_MODEL = '__custom__'

// Rough workload archetypes for the input:output ratio AND the cache-hit
// share — one-click seeds, not billing truth. Chat re-sends the growing
// conversation every turn; RAG and agent loops re-read long documents/tool
// context per call, so they bill far more input per generated token. The
// same re-reading is why cache hits run high: everything but the newest turn
// or tool result is a warm prefix served from cache.
const RATIO_PRESETS = [
  {
    label: 'Chat',
    ratio: 3,
    cachedPct: 70,
    title: 'conversation re-sent each turn — the prior turns are cache hits',
  },
  {
    label: 'RAG / docs',
    ratio: 12,
    cachedPct: 50,
    title: 'long documents re-read on every question — warm doc prefixes hit cache',
  },
  {
    label: 'Agents',
    ratio: 25,
    cachedPct: 85,
    title: 'tool loops re-reading the growing context each step — nearly all of it cached',
  },
] as const

// Cents-precision USD renderer for the on-chain microUSDC reality-check
// figures (same 2dp override rationale as /dev/analytics: micro-precision
// reads as noise on a rollup).
function formatUsdcCents(microUsdc: bigint): string {
  const negative = microUsdc < 0n
  const abs = negative ? -microUsdc : microUsdc
  const cents = (abs + 5_000n) / 10_000n
  const whole = cents / 100n
  const frac = (cents % 100n).toString().padStart(2, '0')
  return `${negative ? '-' : ''}$${whole.toLocaleString()}.${frac}`
}

function parseField(s: string): number {
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// For the cache-read rate fields, where absence and zero mean different
// things (protocol semantics): '' / invalid → null = no discount (cached
// reads bill at the full input rate), 0 → free cached reads (the maximum
// discount). parseField can't express that — it folds both to 0.
function parseOptionalRate(s: string): number | null {
  if (s.trim() === '') return null
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? n : null
}

// Payer-side rate: 3dp under a dollar (sub-cent fee deltas stay visible), 2dp above.
function formatPayerRate(v: number): string {
  return `$${v < 1 ? v.toFixed(3) : v.toFixed(2)}`
}

// Trimmed percent label for a bps value: 1000 → "10%", 125 → "1.25%".
function formatFeePct(feeBps: number): string {
  const pct = (feeBps / 100).toFixed(2).replace(/\.?0+$/, '')
  return `${pct}%`
}

// 'own' — self-hosted hardware (depreciation + energy). 'rental' — a GPU cloud
// instance billed hourly. 'passthrough' — reselling an upstream provider's API
// (e.g. GLM / z.ai): no compute cost of your own, you pay the provider per token
// served plus flat overhead. Passthrough cost scales with volume, the other two
// are fixed 24/7.
type CostMode = 'own' | 'rental' | 'passthrough'

function CalculatorPage() {
  const operatorsQuery = useQuery({
    queryKey: OPERATORS_QUERY_KEY,
    queryFn: listOperatorContractRecords,
    staleTime: 15_000,
  })
  const nodesQuery = useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: listNodeContractRecords,
    staleTime: 15_000,
  })
  const catalog = useOperatorCatalog()
  const { feeBps } = useProtocolFeeBps()

  const markets = useMemo(() => deriveModelMarkets(catalog.rows), [catalog.rows])
  const protocol = useMemo(
    () => deriveProtocolAnalytics(operatorsQuery.data ?? []),
    [operatorsQuery.data],
  )

  // Network-observed defaults, offered as one-click hints rather than
  // auto-applied — an async fill must never overwrite a number the user is
  // mid-typing.
  const networkTokensPerSec = useMemo(
    () => medianNodeDecodeTokensPerSec(nodesQuery.data ?? []),
    [nodesQuery.data],
  )
  const networkRatio = useMemo(
    () => networkInputPerOutput(protocol.totalInputTokens, protocol.totalOutputTokens),
    [protocol.totalInputTokens, protocol.totalOutputTokens],
  )

  // Assumptions. Numeric fields ride string state so partially typed values
  // ("0.", "") never fight the input; utilization is a slider.
  const [selectedModelId, setSelectedModelId] = useState<string>(CUSTOM_MODEL)
  const [inputRate, setInputRate] = useState('0.50')
  const [outputRate, setOutputRate] = useState('2.00')
  // Advertised cache-read discount (details `cache_read_rate_usd_per_1m`).
  // Blank = no discount; 0 = free cached reads. Seeded at ~20% of the default
  // input rate — the ratio upstream providers themselves price cached input
  // at (z.ai bills cached input at ~18% of fresh across the GLM line).
  const [cacheReadRate, setCacheReadRate] = useState('0.10')
  const [tokensPerSec, setTokensPerSec] = useState('40')
  const [utilizationPct, setUtilizationPct] = useState(10)
  const [ratio, setRatio] = useState('3')
  // Share of billed input tokens that are prefix-cache hits — defaults to the
  // Chat archetype, matching the default ratio.
  const [cachedShare, setCachedShare] = useState('70')

  // Node cost: either a rental price + overhead, or an owned-hardware cost
  // sheet, both folded down to $/hr. All fields keep their state across mode
  // flips so toggling to compare doesn't wipe entries; `otherMonthly` is
  // shared (internet/colo overhead exists either way).
  const [costMode, setCostMode] = useState<CostMode>('own')
  const [rentalPerHour, setRentalPerHour] = useState('0.35')
  const [hardwareUsd, setHardwareUsd] = useState('1800')
  const [hardwareYears, setHardwareYears] = useState('3')
  const [powerWatts, setPowerWatts] = useState('350')
  const [powerPrice, setPowerPrice] = useState('0.15')
  const [otherMonthly, setOtherMonthly] = useState('10')
  // Passthrough: what the operator pays the upstream provider per 1M tokens.
  // Defaults sit BELOW the default resale rates ($0.50 in / $2.00 out) so the
  // starting state is a realistic markup (buy low, resell higher) rather than a
  // loss — an operator reselling below their own cost is a misconfiguration, not
  // a sensible default. GLM-4.6-ish wholesale pricing; the cached-input price
  // follows the same sheet (z.ai bills cached input at ~15-20% of fresh).
  // Blank = the provider gives no cache discount.
  const [passInRate, setPassInRate] = useState('0.20')
  const [passOutRate, setPassOutRate] = useState('0.90')
  const [passCachedRate, setPassCachedRate] = useState('0.03')

  const costBreakdown = useMemo(
    () =>
      deriveNodeCostPerHour({
        hardwareUsd: parseField(hardwareUsd),
        depreciationYears: parseField(hardwareYears),
        powerDrawWatts: parseField(powerWatts),
        electricityUsdPerKwh: parseField(powerPrice),
        otherMonthlyUsd: parseField(otherMonthly),
      }),
    [hardwareUsd, hardwareYears, powerWatts, powerPrice, otherMonthly],
  )
  const rentalCostPerHour = parseField(rentalPerHour) + costBreakdown.otherUsdPerHour
  // Fixed hourly cost by mode. Passthrough has NO fixed compute cost — only the
  // flat overhead — since its real cost is per-token and flows through the
  // estimator's passthrough rates below, not this hourly figure.
  const effectiveCostPerHour =
    costMode === 'rental'
      ? rentalCostPerHour
      : costMode === 'passthrough'
        ? costBreakdown.otherUsdPerHour
        : costBreakdown.totalUsdPerHour

  const selectedMarket = useMemo(
    () => markets.find((m) => m.modelId === selectedModelId) ?? null,
    [markets, selectedModelId],
  )

  // Picking a model preloads the LOWEST advertised rates — selection is
  // price-sorted (lowest input rate wins routing by default), so the floor is
  // the number a new entrant actually has to beat.
  function onSelectModel(modelId: string) {
    setSelectedModelId(modelId)
    if (modelId === CUSTOM_MODEL) return
    const market = markets.find((m) => m.modelId === modelId)
    if (!market) return
    if (market.minInputUsdPer1m !== null) setInputRate(String(market.minInputUsdPer1m))
    if (market.minOutputUsdPer1m !== null) setOutputRate(String(market.minOutputUsdPer1m))
    // Unlike in/out (which keep the prior entry when the market is silent),
    // the cache field CLEARS when no serving operator advertises a discount —
    // "no discount" is a real market state, and a stale discount would
    // misprice the what-if.
    setCacheReadRate(
      market.minCacheReadUsdPer1m !== null ? String(market.minCacheReadUsdPer1m) : '',
    )
  }

  const estimate = useMemo(
    () =>
      deriveEarningsEstimate({
        inputUsdPer1m: parseField(inputRate),
        outputUsdPer1m: parseField(outputRate),
        cacheReadUsdPer1m: parseOptionalRate(cacheReadRate),
        cachedShareOfInput: Math.min(parseField(cachedShare), 100) / 100,
        tokensPerSec: parseField(tokensPerSec),
        utilization: utilizationPct / 100,
        inputTokensPerOutput: parseField(ratio),
        costUsdPerHour: effectiveCostPerHour,
        passthroughInputUsdPer1m: costMode === 'passthrough' ? parseField(passInRate) : 0,
        passthroughOutputUsdPer1m: costMode === 'passthrough' ? parseField(passOutRate) : 0,
        passthroughCachedInputUsdPer1m:
          costMode === 'passthrough' ? parseOptionalRate(passCachedRate) : null,
      }),
    [
      inputRate,
      outputRate,
      cacheReadRate,
      cachedShare,
      tokensPerSec,
      utilizationPct,
      ratio,
      effectiveCostPerHour,
      costMode,
      passInRate,
      passOutRate,
      passCachedRate,
    ],
  )

  // The exportable scenario — parsed values (not raw strings), so a saved
  // config carries exactly what the math consumed. `null` model id when rates
  // are hand-entered; `null` cache rates preserve the no-discount-vs-free
  // distinction the wire draws.
  const scenario = useMemo<CalculatorScenario>(
    () => ({
      modelId: selectedModelId === CUSTOM_MODEL ? null : selectedModelId,
      inputUsdPer1m: parseField(inputRate),
      outputUsdPer1m: parseField(outputRate),
      cacheReadUsdPer1m: parseOptionalRate(cacheReadRate),
      tokensPerSec: parseField(tokensPerSec),
      utilizationPct,
      inputTokensPerOutput: parseField(ratio),
      cachedSharePct: Math.min(parseField(cachedShare), 100),
      costMode,
      otherMonthlyUsd: parseField(otherMonthly),
      hardwareUsd: parseField(hardwareUsd),
      hardwareYears: parseField(hardwareYears),
      powerWatts: parseField(powerWatts),
      electricityUsdPerKwh: parseField(powerPrice),
      rentalUsdPerHour: parseField(rentalPerHour),
      passthroughInputUsdPer1m: parseField(passInRate),
      passthroughOutputUsdPer1m: parseField(passOutRate),
      passthroughCachedInputUsdPer1m: parseOptionalRate(passCachedRate),
    }),
    [
      selectedModelId,
      inputRate,
      outputRate,
      cacheReadRate,
      tokensPerSec,
      utilizationPct,
      ratio,
      cachedShare,
      costMode,
      otherMonthly,
      hardwareUsd,
      hardwareYears,
      powerWatts,
      powerPrice,
      rentalPerHour,
      passInRate,
      passOutRate,
      passCachedRate,
    ],
  )

  // Reality check: the projection vs what the ENTIRE network actually settles
  // per day. Averaged over the trailing 7 days, NOT 30: on a network younger
  // than the 30-slot revenue ring, dividing lifetime revenue by a full 30 days
  // dilutes the real run-rate (e.g. a week of $23 settled read as "$1/day").
  // A multiple above 1 means the assumptions require more demand than the
  // whole network currently has.
  const networkAvgDailyMicro = protocol.revenue7d / 7n
  const networkAvgDailyUsd = Number(networkAvgDailyMicro) / 1e6
  const demandMultiple = networkAvgDailyUsd > 0 ? estimate.revenuePerDay / networkAvgDailyUsd : null

  // Payer-side cache rate mirrors cost-summary's formatCacheIn: grossed up by
  // the same fee factor as the input leg, 'free' at 0, omitted when no
  // discount is advertised.
  const cacheReadNum = parseOptionalRate(cacheReadRate)
  const payerLine =
    feeBps !== null && feeBps > 0
      ? {
          feePct: formatFeePct(feeBps),
          inRate: formatPayerRate(parseField(inputRate) * (1 + feeBps / 10_000)),
          outRate: formatPayerRate(parseField(outputRate) * (1 + feeBps / 10_000)),
          cacheRate:
            cacheReadNum === null
              ? null
              : cacheReadNum === 0
                ? 'free'
                : formatPayerRate(cacheReadNum * (1 + feeBps / 10_000)),
        }
      : null

  // Break-even as a 0..100 percent for the slider marker + chart. null when
  // undefined (no revenue possible) or off-scale (>100%: can't break even).
  const breakevenPct =
    estimate.breakevenUtilization !== null &&
    estimate.breakevenUtilization > 0 &&
    estimate.breakevenUtilization <= 1
      ? Math.ceil(estimate.breakevenUtilization * 100)
      : null

  return (
    <div className="relative min-h-screen overflow-x-hidden bg-background text-foreground">
      <div className="zs-glow" aria-hidden="true" />

      <main className="relative z-1 mx-auto flex max-w-295 flex-col px-5 py-6 pb-14 md:px-7">
        <header className="mb-6 flex flex-wrap items-center gap-3">
          <Button asChild variant="outline" size="sm" className="rounded-full">
            <Link to="/dev/analytics">
              <ArrowLeft />
              <span>Network analytics</span>
            </Link>
          </Button>
          <Button asChild variant="ghost" size="sm" className="rounded-full">
            <MarketingLink to="/">
              <span>ZeroSignal home</span>
            </MarketingLink>
          </Button>
        </header>

        <div className="mb-6">
          <h1 className="text-3xl font-bold tracking-tight">Operator earnings calculator</h1>
          <p className="mt-2 max-w-160 text-sm leading-relaxed text-muted-foreground">
            You keep 100% of your rates. Payers cover the protocol fee on top. Your profit depends
            on your prices, your throughput, and the demand you capture.
          </p>
        </div>

        <div className="grid items-start gap-6 lg:grid-cols-[1.12fr_1fr]">
          {/* ── Assumptions ── */}
          <section
            data-testid="calculator-assumptions"
            className="rounded-[20px] border border-(--zs-line) bg-card shadow-sm"
          >
            {/* 01 · Pricing */}
            <div className="px-6 py-5 md:px-7">
              <SectionHeader index="01" title="Pricing" />

              {markets.length > 0 ? (
                <div className="mb-4">
                  <Select value={selectedModelId} onValueChange={onSelectModel}>
                    <SelectTrigger
                      size="sm"
                      className="w-full rounded-xl"
                      data-testid="calculator-model-select"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={CUSTOM_MODEL}>Custom — enter rates manually</SelectItem>
                      {markets.map((m) => (
                        <SelectItem key={m.modelId} value={m.modelId}>
                          <span className="flex items-center gap-2">
                            <ModelFamilyGlyph
                              modelId={m.modelId}
                              size={14}
                              className="text-muted-foreground"
                            />
                            <span className="font-mono text-[13px]">{m.modelId}</span>
                            <span className="font-mono text-[11px] text-muted-foreground">
                              · {m.operatorCount} op{m.operatorCount === 1 ? '' : 's'}
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {selectedMarket ? (
                    <p className="mt-2 font-mono text-[10.5px] text-muted-foreground">
                      floor{' '}
                      <span className="text-foreground">
                        {selectedMarket.minInputUsdPer1m === null
                          ? '—'
                          : `$${selectedMarket.minInputUsdPer1m.toFixed(2)}`}{' '}
                        ·{' '}
                        {selectedMarket.minOutputUsdPer1m === null
                          ? '—'
                          : `$${selectedMarket.minOutputUsdPer1m.toFixed(2)}`}
                        {selectedMarket.minCacheReadUsdPer1m !== null ? (
                          <>
                            {' · '}
                            {selectedMarket.minCacheReadUsdPer1m === 0
                              ? 'free'
                              : `$${selectedMarket.minCacheReadUsdPer1m.toFixed(2)}`}{' '}
                            cached
                          </>
                        ) : null}
                      </span>{' '}
                      /1M across {selectedMarket.operatorCount} operator
                      {selectedMarket.operatorCount === 1 ? '' : 's'} — preloaded below
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-4">
                <Field
                  id="calc-input-rate"
                  testid="calculator-input-rate"
                  label="Input rate"
                  suffix="$ / 1M tok"
                  step="0.01"
                  value={inputRate}
                  onChange={setInputRate}
                />
                <Field
                  id="calc-output-rate"
                  testid="calculator-output-rate"
                  label="Output rate"
                  suffix="$ / 1M tok"
                  step="0.01"
                  value={outputRate}
                  onChange={setOutputRate}
                />
                <Field
                  id="calc-cache-rate"
                  testid="calculator-cache-rate"
                  label="Cached input rate"
                  suffix="$ / 1M tok"
                  step="0.01"
                  value={cacheReadRate}
                  onChange={setCacheReadRate}
                  info={
                    <InfoHint label="About the cached input rate">
                      Your discounted rate for the cache-hit share of input tokens — cached prefixes
                      cost you almost nothing to serve, and a lower cached rate wins the input-heavy
                      traffic. Blank = no discount (cached reads bill at your full input rate); 0 =
                      free.
                    </InfoHint>
                  }
                />
              </div>

              {payerLine ? (
                <p
                  data-testid="calculator-payer-note"
                  className="mt-3.5 font-mono text-[10.5px] leading-relaxed text-muted-foreground"
                >
                  payers see <span className="font-medium text-foreground">{payerLine.inRate}</span>{' '}
                  in ·{' '}
                  {payerLine.cacheRate !== null ? (
                    <>
                      <span className="font-medium text-foreground">{payerLine.cacheRate}</span>{' '}
                      cached ·{' '}
                    </>
                  ) : null}
                  <span className="font-medium text-foreground">{payerLine.outRate}</span> out —
                  your rate + {payerLine.feePct} protocol fee
                </p>
              ) : null}
            </div>

            {/* 02 · Capacity & demand */}
            <div className="border-t border-(--zs-line) px-6 py-5 md:px-7">
              <SectionHeader index="02" title="Capacity & demand" />

              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <Label htmlFor="calc-tps" className="text-sm font-medium">
                  Decode throughput
                </Label>
                {networkTokensPerSec !== null ? (
                  <Chip onClick={() => setTokensPerSec(String(networkTokensPerSec))}>
                    median {formatTokens(networkTokensPerSec)} tok/s
                  </Chip>
                ) : null}
              </div>
              <SuffixInput
                id="calc-tps"
                data-testid="calculator-tps"
                suffix="output tok / sec"
                step="1"
                value={tokensPerSec}
                onChange={(e) => setTokensPerSec(e.target.value)}
              />

              <div className="mt-5">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <Label htmlFor="calc-utilization" className="text-sm font-medium">
                      Utilization
                    </Label>
                    <InfoHint label="About utilization">
                      Utilization is the unknown that decides everything: the share of each day
                      spent decoding billable work. Assume low single digits on a young network.
                    </InfoHint>
                  </span>
                  <span className="font-mono text-base font-bold text-(--zs-accent)">
                    {utilizationPct}%
                  </span>
                </div>
                {/* Slider with the break-even crossing marked on the track, so
                    the target is visible while dragging. */}
                <div className="relative mt-3">
                  <Slider
                    id="calc-utilization"
                    data-testid="calculator-utilization"
                    value={[utilizationPct]}
                    min={0}
                    max={100}
                    step={1}
                    onValueChange={([v]) => setUtilizationPct(v)}
                  />
                  {breakevenPct !== null ? (
                    <div
                      className="pointer-events-none absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-destructive"
                      style={{ left: `${breakevenPct}%` }}
                      aria-hidden
                    />
                  ) : null}
                </div>
                {/* End labels yield to the break-even marker when it sits near
                    an edge, so the two never collide. */}
                <div className="relative mt-1.5 h-4 font-mono text-[9.5px] tracking-widest text-muted-foreground uppercase">
                  {breakevenPct === null || breakevenPct >= 22 ? (
                    <span className="absolute left-0">0%</span>
                  ) : null}
                  {breakevenPct !== null ? (
                    <span
                      className="absolute -translate-x-1/2 whitespace-nowrap text-destructive"
                      style={{ left: `${Math.min(86, Math.max(9, breakevenPct))}%` }}
                      data-testid="calculator-breakeven-marker"
                    >
                      break-even {breakevenPct}%
                    </span>
                  ) : null}
                  {breakevenPct === null || breakevenPct <= 78 ? (
                    <span className="absolute right-0">100%</span>
                  ) : null}
                </div>
              </div>

              <div className="mt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <Label htmlFor="calc-ratio" className="text-sm font-medium">
                      Workload mix{' '}
                      <span className="font-normal text-muted-foreground">— input : output</span>
                    </Label>
                    <InfoHint label="About the workload mix">
                      Chat re-sends the conversation each turn; RAG and agents re-read long
                      documents — input-heavy traffic pays more. Presets seed the cache-hit share
                      below too.
                    </InfoHint>
                  </span>
                  <div className="w-28">
                    <SuffixInput
                      id="calc-ratio"
                      data-testid="calculator-ratio"
                      suffix=": 1"
                      step="0.1"
                      className="pr-9"
                      value={ratio}
                      onChange={(e) => setRatio(e.target.value)}
                    />
                  </div>
                </div>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {networkRatio !== null ? (
                    <Chip
                      title="the network's actual billed input-to-output ratio, trailing"
                      onClick={() => setRatio(String(networkRatio))}
                      data-testid="calculator-ratio-network"
                    >
                      Protocol avg {networkRatio} : 1
                    </Chip>
                  ) : null}
                  {RATIO_PRESETS.map((p) => (
                    <Chip
                      key={p.label}
                      title={p.title}
                      onClick={() => {
                        setRatio(String(p.ratio))
                        setCachedShare(String(p.cachedPct))
                      }}
                    >
                      {p.label} {p.ratio} : 1
                    </Chip>
                  ))}
                </div>
              </div>

              <div className="mt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <Label htmlFor="calc-cached-share" className="text-sm font-medium">
                      Cache hits{' '}
                      <span className="font-normal text-muted-foreground">— share of input</span>
                    </Label>
                    <InfoHint label="About cache hits">
                      Input tokens re-read from a warm prefix cache. They bill payers at your cached
                      rate — and in passthrough mode they're also the tokens your provider
                      discounts.
                    </InfoHint>
                  </span>
                  <div className="w-28">
                    <SuffixInput
                      id="calc-cached-share"
                      data-testid="calculator-cached-share"
                      suffix="%"
                      step="5"
                      max={100}
                      className="pr-8"
                      value={cachedShare}
                      onChange={(e) => setCachedShare(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* 03 · Node cost */}
            <div className="border-t border-(--zs-line) px-6 py-5 md:px-7">
              <SectionHeader
                index="03"
                title="Node cost"
                info={
                  <InfoHint label="About this cost mode">
                    {costMode === 'passthrough'
                      ? "Serving through a provider's API (e.g. GLM / z.ai) with your own key — you pay them per token served, so cost scales with volume, not uptime. Only overhead is fixed. Cache hits bill at the provider's cached-input price (leave blank if they don't discount) — with cache-heavy traffic that's most of your input cost gone."
                      : costMode === 'rental'
                        ? "Rental billed around the clock — a serving node stays online whether or not it's busy."
                        : "Straight-line write-off; power at average draw, 24/7 — a serving node stays online whether or not it's busy."}
                  </InfoHint>
                }
                hint={
                  <ToggleGroup
                    type="single"
                    value={costMode}
                    // Radix clears the value when the active item is re-pressed;
                    // ignore that instead of dropping to no mode.
                    onValueChange={(v) => {
                      if (v) setCostMode(v as CostMode)
                    }}
                    variant="outline"
                    size="sm"
                    className="rounded-full"
                    data-testid="calculator-cost-mode"
                  >
                    <ToggleGroupItem value="own">Own hardware</ToggleGroupItem>
                    <ToggleGroupItem value="rental">Cloud rental</ToggleGroupItem>
                    <ToggleGroupItem value="passthrough">Passthrough</ToggleGroupItem>
                  </ToggleGroup>
                }
              />

              {costMode === 'passthrough' ? (
                <>
                  <div className="grid grid-cols-2 gap-4">
                    <Field
                      id="calc-pass-in"
                      testid="calculator-pass-in"
                      label="Provider input"
                      suffix="$ / 1M tok"
                      step="0.05"
                      value={passInRate}
                      onChange={setPassInRate}
                    />
                    <Field
                      id="calc-pass-out"
                      testid="calculator-pass-out"
                      label="Provider output"
                      suffix="$ / 1M tok"
                      step="0.05"
                      value={passOutRate}
                      onChange={setPassOutRate}
                    />
                    <Field
                      id="calc-pass-cached"
                      testid="calculator-pass-cached"
                      label="Provider cached input"
                      suffix="$ / 1M tok"
                      step="0.01"
                      value={passCachedRate}
                      onChange={setPassCachedRate}
                    />
                    <Field
                      id="calc-other-pass"
                      testid="calculator-other-monthly"
                      label="Other overhead"
                      suffix="$ / month"
                      step="5"
                      value={otherMonthly}
                      onChange={setOtherMonthly}
                    />
                  </div>
                  {/* Per-token unit economics — the number that matters most in
                      resale mode, since there's no fixed compute cost to amortize:
                      each 1M tokens nets this after paying the provider. */}
                  <div
                    className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-(--zs-line) bg-(--zs-line) sm:grid-cols-3"
                    data-testid="calculator-cost-breakdown"
                  >
                    {/* Blended per-1M-output figure from the estimator, so the
                        cache-hit share and the provider's cached price flow in
                        (a high hit rate on a discounting provider slashes this). */}
                    <CostCell
                      label="Provider cost"
                      value={`${formatUsdEstimate(estimate.passthroughUsdPer1mOutput)}/1M`}
                    />
                    <CostCell
                      label="Overhead"
                      value={`${formatCostPerHour(costBreakdown.otherUsdPerHour)}/hr`}
                    />
                    <CostCell
                      label="You net"
                      accent
                      value={
                        estimate.netMarginUsdPer1mOutput === null
                          ? '—'
                          : `${formatUsdEstimate(estimate.netMarginUsdPer1mOutput)}/1M`
                      }
                    />
                  </div>
                  <p
                    data-testid="calculator-passthrough-tos"
                    className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed text-destructive"
                  >
                    <TriangleAlert className="mt-0.5 size-3.5 flex-none" aria-hidden />
                    <span>
                      Reselling API access violates some providers' terms of service. It's your
                      responsibility as an operator to confirm your upstream provider permits it.
                      Serving against their TOS risks your API access being revoked and/or your node
                      being slashed.
                    </span>
                  </p>
                </>
              ) : costMode === 'rental' ? (
                <>
                  <div className="grid grid-cols-2 gap-4">
                    <Field
                      id="calc-rental"
                      testid="calculator-rental"
                      label="Rental rate"
                      suffix="$ / hr"
                      step="0.05"
                      value={rentalPerHour}
                      onChange={setRentalPerHour}
                    />
                    <Field
                      id="calc-other-rental"
                      testid="calculator-other-monthly"
                      label="Other overhead"
                      suffix="$ / month"
                      step="5"
                      value={otherMonthly}
                      onChange={setOtherMonthly}
                    />
                  </div>
                  <div
                    className="mt-4 grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-(--zs-line) bg-(--zs-line)"
                    data-testid="calculator-cost-breakdown"
                  >
                    <CostCell label="Rental" usdPerHour={parseField(rentalPerHour)} />
                    <CostCell label="Other" usdPerHour={costBreakdown.otherUsdPerHour} />
                    <CostCell label="Total" usdPerHour={rentalCostPerHour} accent />
                  </div>
                </>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-4">
                    <Field
                      id="calc-hw"
                      testid="calculator-hardware-cost"
                      label="Hardware cost"
                      suffix="$ upfront"
                      step="50"
                      value={hardwareUsd}
                      onChange={setHardwareUsd}
                    />
                    <Field
                      id="calc-hw-years"
                      testid="calculator-hardware-years"
                      label="Write-off horizon"
                      suffix="years"
                      step="0.5"
                      value={hardwareYears}
                      onChange={setHardwareYears}
                    />
                    <Field
                      id="calc-watts"
                      testid="calculator-watts"
                      label="Power draw"
                      suffix="avg watts"
                      step="10"
                      value={powerWatts}
                      onChange={setPowerWatts}
                    />
                    <Field
                      id="calc-kwh"
                      testid="calculator-kwh"
                      label="Electricity"
                      suffix="$ / kWh"
                      step="0.01"
                      value={powerPrice}
                      onChange={setPowerPrice}
                    />
                    <Field
                      id="calc-other"
                      testid="calculator-other-monthly"
                      label="Other overhead"
                      suffix="$ / month"
                      step="5"
                      value={otherMonthly}
                      onChange={setOtherMonthly}
                    />
                  </div>
                  <div
                    className="mt-4 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-(--zs-line) bg-(--zs-line) sm:grid-cols-4"
                    data-testid="calculator-cost-breakdown"
                  >
                    <CostCell
                      label="Depreciation"
                      usdPerHour={costBreakdown.depreciationUsdPerHour}
                    />
                    <CostCell label="Energy" usdPerHour={costBreakdown.energyUsdPerHour} />
                    <CostCell label="Other" usdPerHour={costBreakdown.otherUsdPerHour} />
                    <CostCell label="Total" usdPerHour={costBreakdown.totalUsdPerHour} accent />
                  </div>
                </>
              )}
            </div>
          </section>

          {/* ── Verdict ── */}
          <div className="flex flex-col gap-3">
            <VerdictCard
              estimate={estimate}
              utilizationPct={utilizationPct}
              breakevenPct={breakevenPct}
              costMode={costMode}
              hardwareUsd={parseField(hardwareUsd)}
              effectiveCostPerHour={effectiveCostPerHour}
              networkAvgDaily={
                operatorsQuery.isSuccess ? formatUsdcCents(networkAvgDailyMicro) : null
              }
              demandMultiple={demandMultiple}
            />
            <NodeConfigCard scenario={scenario} />
            {/* Renders nothing while DOCS_BASE_URL is unset, like every DocsLink. */}
            <DocsLink
              topic="operators"
              data-testid="calculator-docs-link"
              className="self-start px-1 text-xs text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
            >
              Learn about routing, staking, and settlement
            </DocsLink>
          </div>
        </div>
      </main>
    </div>
  )
}

// ────────────────────────────── Node config card ────────────────────────────

// Render one YAML line as a syntax-tinted code fragment: the `key:` in the
// accent, list-dashes/values in foreground, so the block reads as code rather
// than as prose. The serializer only ever emits `key: value`, `- key: value`,
// or `models:`, so this small split is enough — no full highlighter.
function yamlLine(line: string) {
  const colon = line.indexOf(':')
  if (colon === -1) return <span className="text-foreground/85">{line}</span>
  // Split leading indent + optional `- ` dash from the `key`.
  const head = line.slice(0, colon)
  const dashMatch = head.match(/^(\s*)(- )?(.*)$/)
  const indent = dashMatch?.[1] ?? ''
  const dash = dashMatch?.[2] ?? ''
  const key = dashMatch?.[3] ?? head.trimStart()
  const value = line.slice(colon + 1)
  return (
    <>
      {indent}
      {dash ? <span className="text-muted-foreground">{dash}</span> : null}
      <span className="text-(--zs-accent-soft)">{key}</span>
      <span className="text-muted-foreground">:</span>
      {value ? <span className="text-foreground/85">{value}</span> : null}
    </>
  )
}

// The `models:` block a node's pricing config actually reads — no planning
// notes, no format picker. A plain code block: a slim header bar naming the
// file with a copy button, and a syntax-tinted mono body the operator pastes
// straight in. (No macOS window dots — those read as fake window controls.)
function NodeConfigCard({ scenario }: { scenario: CalculatorScenario }) {
  const yaml = serializeNodeConfig(scenario)
  const [copied, setCopied] = useState(false)
  const onCopy = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(yaml)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard write can reject (permissions, non-secure context); the
      // button just stays in its un-copied state.
    }
  }, [yaml])

  // Drop the trailing newline so the last line doesn't render an empty row.
  const lines = yaml.replace(/\n$/, '').split('\n')

  return (
    <section
      data-testid="calculator-node-config"
      className="overflow-hidden rounded-[14px] border border-(--zs-line) bg-card shadow-sm"
    >
      {/* header bar: filename · copy */}
      <div className="flex items-center gap-3 border-b border-(--zs-line-2) bg-muted px-3.75 py-2.75">
        <span className="font-mono text-[11.5px] tracking-[0.04em] text-muted-foreground">
          node-config.yaml
        </span>
        <button
          type="button"
          onClick={onCopy}
          data-testid="calculator-node-config-copy"
          aria-label={copied ? 'Copied' : 'Copy node config'}
          className="ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-[11px] tracking-[0.03em] text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      {/* body */}
      <pre className="overflow-x-auto px-5.5 py-4.5 font-mono text-[12.5px] leading-[1.9]">
        <code>
          {lines.map((line, i) => (
            <div key={i} className="whitespace-pre">
              {yamlLine(line)}
            </div>
          ))}
        </code>
      </pre>
    </section>
  )
}

// ─────────────────────────────── Verdict card ───────────────────────────────

function describeVerdict(
  e: EarningsEstimate,
  utilizationPct: number,
  breakevenPct: number | null,
  costMode: CostMode,
): string {
  // In resale mode the curve climbs at CONTRIBUTION (revenue − passthrough), so
  // a zero ceiling means the provider costs ≥ the resale rate: a per-token loss,
  // not an idle-capacity problem. Call that out specifically.
  const perTokenLoss =
    costMode === 'passthrough' &&
    e.netMarginUsdPer1mOutput !== null &&
    e.netMarginUsdPer1mOutput <= 0

  if (e.revenuePerDayAtFullUtilization <= 0 && e.costPerDay === 0 && !perTokenLoss) {
    return 'Set a rate and throughput to see a projection.'
  }
  if (perTokenLoss) {
    return 'You pay the provider more than you charge — every token served loses money. Raise your rates or find cheaper upstream pricing.'
  }
  if (e.revenuePerDayAtFullUtilization <= 0) {
    return 'No contribution at any utilization — costs run regardless. Set a rate and throughput.'
  }
  if (e.profitPerDay >= 0) {
    if (e.costPerDay === 0) return 'Every dollar is margin — this node is cost-free.'
    return `Profitable at ${utilizationPct}% utilization. Break-even is ${breakevenPct}% — every point above it is margin.`
  }
  if (breakevenPct !== null) {
    return `Under water at ${utilizationPct}% utilization. Break-even needs ${breakevenPct}% — every point above it is margin.`
  }
  // Fixed-cost mode that can't reach break-even is a capacity story; passthrough
  // that got here (positive per-token margin but still short) is a volume story.
  return costMode === 'passthrough'
    ? `Under water at ${utilizationPct}% utilization — per-token margin is positive but can't cover overhead at this volume.`
    : `Under water at ${utilizationPct}% utilization — this configuration can't break even, even decoding 24/7.`
}

function paybackView(
  costMode: CostMode,
  hardwareUsd: number,
  profitPerDay: number,
): { value: string; sub: string; tone: StatTone } {
  // Only owned hardware has an upfront capital cost to recoup; rental and API
  // resell are pure opex.
  if (costMode !== 'own') {
    return { value: '—', sub: 'no upfront cost to recoup', tone: 'default' }
  }
  const upfront = `${formatUsdEstimate(hardwareUsd)} upfront`
  if (hardwareUsd === 0) return { value: '—', sub: 'no hardware cost entered', tone: 'default' }
  if (profitPerDay <= 0) return { value: 'Never', sub: upfront, tone: 'bad' }
  const days = hardwareUsd / profitPerDay
  const value = days < 60 ? `${Math.ceil(days)} days` : `${Math.round(days / 30)} months`
  return { value, sub: upfront, tone: 'default' }
}

function VerdictCard({
  estimate,
  utilizationPct,
  breakevenPct,
  costMode,
  hardwareUsd,
  effectiveCostPerHour,
  networkAvgDaily,
  demandMultiple,
}: {
  estimate: EarningsEstimate
  utilizationPct: number
  breakevenPct: number | null
  costMode: CostMode
  hardwareUsd: number
  effectiveCostPerHour: number
  networkAvgDaily: string | null
  demandMultiple: number | null
}) {
  const losing = estimate.profitPerMonth < 0
  const accent = losing ? 'var(--destructive)' : 'var(--zs-accent)'
  const payback = paybackView(costMode, hardwareUsd, estimate.profitPerDay)
  const demandLabel =
    demandMultiple === null
      ? '—'
      : `${demandMultiple >= 10 ? Math.round(demandMultiple) : demandMultiple.toFixed(2)}×`
  const tokensTotalDay = estimate.outputTokensPerDay + estimate.inputTokensPerDay

  return (
    <section
      data-testid="calculator-projection"
      className="overflow-hidden rounded-[20px] border border-(--zs-line) bg-card shadow-sm lg:sticky lg:top-6"
    >
      {/* headline */}
      <div className="relative px-6 pt-5 pb-5 md:px-7">
        {/* soft bloom behind the verdict, tinted by its sign */}
        <div
          aria-hidden
          className="pointer-events-none absolute -top-16 -right-16 size-56 rounded-full opacity-[0.13]"
          style={{ background: `radial-gradient(circle, ${accent}, transparent 70%)` }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
            Net profit · 30 days
          </span>
          {estimate.margin !== null ? (
            <span
              data-testid="calculator-margin-badge"
              className="rounded-full border px-2.5 py-0.5 font-mono text-[10.5px]"
              style={{ borderColor: accent, color: accent }}
            >
              {Math.round(estimate.margin * 100)}% margin
            </span>
          ) : null}
        </div>
        <div
          data-testid="calculator-profit-month"
          className="mt-2.5 text-5xl leading-[0.95] font-bold tracking-tighter"
          style={{
            color: accent,
            textShadow: `0 0 34px color-mix(in oklab, ${accent} 35%, transparent)`,
          }}
        >
          {formatUsdEstimate(estimate.profitPerMonth)}
        </div>
        <p className="mt-3 max-w-100 text-sm leading-relaxed text-foreground/90">
          {describeVerdict(estimate, utilizationPct, breakevenPct, costMode)}
        </p>
      </div>

      {/* profit vs utilization */}
      <div className="border-t border-(--zs-line) px-6 py-5 md:px-7">
        <div className="mb-3 flex items-baseline justify-between">
          <span className="font-mono text-[10.5px] tracking-[0.18em] text-muted-foreground uppercase">
            Profit vs utilization
          </span>
          <span className="font-mono text-[10.5px] text-muted-foreground">30 days</span>
        </div>
        <ProfitChart
          costMonth={estimate.fixedCostPerDay * 30}
          revenueFullMonth={estimate.revenuePerDayAtFullUtilization * 30}
          breakevenUtilization={estimate.breakevenUtilization}
          utilizationPct={utilizationPct}
        />
      </div>

      {/* stats */}
      <div className="border-t border-(--zs-line) px-6 py-5 md:px-7">
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-(--zs-line) bg-(--zs-line) sm:grid-cols-3">
          <MiniStat
            label="Revenue · 30d"
            value={formatUsdEstimate(estimate.revenuePerMonth)}
            sub={`${formatUsdEstimate(estimate.revenuePerDay)} / day`}
          />
          <MiniStat
            label="Costs · 30d"
            value={formatUsdEstimate(estimate.costPerMonth)}
            // In resale mode most of the cost is volume-scaled provider spend,
            // so name that split instead of a misleading fixed $/hr.
            sub={
              costMode === 'passthrough'
                ? `${formatUsdEstimate(estimate.passthroughCostPerDay * 30)} provider`
                : `${formatUsdEstimate(effectiveCostPerHour)} / hr`
            }
          />
          <MiniStat
            label="Tokens · day"
            value={formatTokens(tokensTotalDay)}
            sub={
              estimate.cachedInputTokensPerDay > 0
                ? `${formatTokens(estimate.outputTokensPerDay)} out · ${formatTokens(estimate.inputTokensPerDay)} in (${formatTokens(estimate.cachedInputTokensPerDay)} cached)`
                : `${formatTokens(estimate.outputTokensPerDay)} out · ${formatTokens(estimate.inputTokensPerDay)} in`
            }
          />
          <MiniStat
            label="Full hour"
            value={formatUsdEstimate(estimate.revenuePerBusyHour)}
            sub="gross ceiling"
          />
          <MiniStat label="Payback" value={payback.value} sub={payback.sub} tone={payback.tone} />
          <MiniStat
            label="Vs network"
            value={demandLabel}
            sub={
              networkAvgDaily !== null && demandMultiple !== null
                ? `7d avg ${networkAvgDaily} / day`
                : 'no settled revenue yet'
            }
            tone={
              demandMultiple !== null && demandMultiple > 1
                ? 'bad'
                : demandMultiple !== null && demandMultiple > 0.25
                  ? 'warn'
                  : 'default'
            }
          />
        </div>

        {demandMultiple !== null && demandMultiple > 1 ? (
          <p
            data-testid="calculator-demand-warning"
            className="mt-3 font-mono text-[10.5px] leading-relaxed text-destructive"
          >
            · assumes {demandLabel} the whole network's current demand — a ceiling, not a forecast
          </p>
        ) : null}
      </div>
    </section>
  )
}

// ─────────────────────────────── Profit chart ───────────────────────────────

// profit(u) = revenueFullMonth × u − costMonth, drawn over u ∈ [0, 100%]:
// loss-red below the $0 baseline, brand-cyan above, break-even crossing marked
// with a dashed vertical + hollow dot, and the current-assumption dot on the
// line. Single series — the section title names it, so no legend; hover reads
// out profit at any utilization. Colors ride theme tokens, so light mode and
// the theme toggle both work.
//
// `costMonth` is the FIXED monthly cost only and `revenueFullMonth` is the
// full-utilization CONTRIBUTION (revenue − volume-scaled passthrough): the
// passthrough cost is already netted out of the slope, so it must NOT reappear
// in the constant term — folding total cost in here would double-count it and
// make the plotted dot disagree with the headline in passthrough mode. The
// break-even crossing comes straight from the estimator (`breakevenUtilization`)
// rather than re-dividing here, so the chart and the slider marker never drift
// apart.
function ProfitChart({
  costMonth,
  revenueFullMonth,
  breakevenUtilization,
  utilizationPct,
}: {
  costMonth: number
  revenueFullMonth: number
  breakevenUtilization: number | null
  utilizationPct: number
}) {
  const [hoverU, setHoverU] = useState<number | null>(null)
  const areaRef = useRef<HTMLDivElement | null>(null)

  const profitAt = (u: number) => revenueFullMonth * u - costMonth
  const p0 = profitAt(0)
  const p1 = profitAt(1)
  let lo = Math.min(p0, 0, p1)
  let hi = Math.max(p0, 0, p1)
  if (hi === lo) {
    lo -= 1
    hi += 1
  }
  // Plot area insets (viewBox %): keep the line off the exact edges so dots
  // and labels have room.
  const yPct = (v: number) => 10 + (1 - (v - lo) / (hi - lo)) * 80
  const y0 = yPct(0)
  // Break-even crossing in x%, from the estimator's single source of truth —
  // only drawn when it actually falls inside the plotted 0..100% range (null =
  // unreachable, 0 = cost-free, >1 = can't break even 24/7 all read as "no
  // in-view crossing").
  const xc =
    breakevenUtilization !== null && breakevenUtilization > 0 && breakevenUtilization < 1
      ? breakevenUtilization * 100
      : null

  const uNow = utilizationPct / 100
  const pNow = profitAt(uNow)
  const xNow = utilizationPct
  const yNow = yPct(pNow)

  const lossLine: string[] = []
  const gainLine: string[] = []
  if (p0 < 0) {
    lossLine.push(`0,${yPct(p0)}`)
    lossLine.push(xc !== null ? `${xc},${y0}` : `100,${yPct(p1)}`)
  }
  if (p1 > 0) {
    gainLine.push(xc !== null ? `${xc},${y0}` : `0,${yPct(p0)}`)
    gainLine.push(`100,${yPct(p1)}`)
  }
  if (p0 >= 0 && p1 <= 0) {
    // Flat or all-zero degenerate cases not covered above (e.g. both 0).
    gainLine.push(`0,${yPct(p0)}`, `100,${yPct(p1)}`)
  }

  const hover = hoverU !== null ? { u: hoverU, p: profitAt(hoverU) } : null

  return (
    <div data-testid="calculator-profit-chart">
      <div
        ref={areaRef}
        className="relative h-40 cursor-crosshair"
        onMouseMove={(e) => {
          const rect = areaRef.current?.getBoundingClientRect()
          if (!rect || rect.width === 0) return
          setHoverU(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)))
        }}
        onMouseLeave={() => setHoverU(null)}
      >
        <svg
          className="absolute inset-0 h-full w-full"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden
        >
          {/* Vertical gridlines at the labeled x ticks (25/50/75%). */}
          {[25, 50, 75].map((x) => (
            <line
              key={x}
              x1={x}
              y1="10"
              x2={x}
              y2="90"
              stroke="var(--zs-line-2)"
              strokeDasharray="2 4"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {/* $0 baseline */}
          <line
            x1="0"
            y1={y0}
            x2="100"
            y2={y0}
            stroke="var(--zs-line)"
            strokeDasharray="2 3"
            vectorEffect="non-scaling-stroke"
          />
          {/* loss region + gain region fills */}
          {p0 < 0 ? (
            <polygon
              points={`0,${y0} 0,${yPct(p0)} ${xc !== null ? `${xc},${y0}` : `100,${yPct(p1)} 100,${y0}`}`}
              fill="var(--destructive)"
              opacity="0.09"
            />
          ) : null}
          {p1 > 0 ? (
            <polygon
              points={`${xc !== null ? `${xc},${y0}` : `0,${yPct(Math.max(p0, 0))}`} 100,${yPct(p1)} 100,${y0}`}
              fill="var(--zs-accent)"
              opacity="0.12"
            />
          ) : null}
          {/* the profit line, split at the crossing */}
          {lossLine.length === 2 ? (
            <polyline
              points={lossLine.join(' ')}
              fill="none"
              stroke="var(--destructive)"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {gainLine.length === 2 ? (
            <polyline
              points={gainLine.join(' ')}
              fill="none"
              stroke="var(--zs-accent)"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>

        {/* break-even: dashed vertical + hollow dot + label */}
        {xc !== null ? (
          <>
            <div
              aria-hidden
              className="absolute border-l border-dashed border-(--zs-line)"
              style={{ left: `${xc}%`, top: '12%', height: `${Math.max(0, y0 - 12)}%` }}
            />
            <span
              className="absolute -translate-x-1/2 font-mono text-[9px] tracking-[0.14em] text-(--zs-accent-soft) uppercase"
              style={{ left: `${Math.min(86, Math.max(14, xc))}%`, top: 0 }}
            >
              break-even
            </span>
            <div
              aria-hidden
              className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-(--zs-accent) bg-card"
              style={{ left: `${xc}%`, top: `${y0}%` }}
            />
          </>
        ) : null}

        {/* the current-assumption dot */}
        <div
          aria-hidden
          className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-card"
          style={{
            left: `${xNow}%`,
            top: `${yNow}%`,
            borderColor: pNow < 0 ? 'var(--destructive)' : 'var(--zs-accent)',
          }}
        />
        <span
          className="absolute -translate-x-1/2 font-mono text-[9px] tracking-[0.12em] uppercase"
          style={{
            left: `${Math.min(90, Math.max(10, xNow))}%`,
            top: `calc(${yNow}% + 9px)`,
            color: pNow < 0 ? 'var(--destructive)' : 'var(--zs-accent)',
          }}
        >
          you {utilizationPct}%
        </span>

        {/* $0 label pinned to the baseline */}
        <span
          className="absolute left-0 -translate-y-full pb-0.5 font-mono text-[9px] text-muted-foreground"
          style={{ top: `${y0}%` }}
        >
          $0
        </span>

        {/* hover readout */}
        {hover ? (
          <>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-y-2 border-l border-(--zs-line-2)"
              style={{ left: `${hover.u * 100}%` }}
            />
            <div
              className="pointer-events-none absolute z-10 -translate-x-1/2 rounded-[9px] border border-(--zs-line) bg-popover px-2.5 py-1 whitespace-nowrap shadow-xl"
              style={{
                left: `${Math.min(82, Math.max(18, hover.u * 100))}%`,
                top: `${Math.max(4, yPct(hover.p) - 24)}%`,
              }}
            >
              <span className="font-mono text-[10.5px] text-muted-foreground">
                {Math.round(hover.u * 100)}% ·{' '}
              </span>
              <span
                className="font-mono text-[11px] font-semibold"
                style={{ color: hover.p < 0 ? 'var(--destructive)' : 'var(--zs-accent)' }}
              >
                {formatUsdEstimate(hover.p)}
              </span>
            </div>
          </>
        ) : null}
      </div>
      <div className="mt-1 flex justify-between font-mono text-[9.5px] text-muted-foreground">
        <span>0%</span>
        <span>50%</span>
        <span>100%</span>
      </div>
    </div>
  )
}

// ─────────────────────────────── Form primitives ────────────────────────────

// `type="number"` without the browser spin buttons — the up/down arrows are
// noise at this size and the values are typed, not stepped.
function NumberInput({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <Input
      type="number"
      inputMode="decimal"
      min="0"
      className={cn(
        '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
        className,
      )}
      {...props}
    />
  )
}

// A NumberInput with its unit inlined as a right-aligned mono suffix.
function SuffixInput({
  suffix,
  className,
  ...props
}: React.ComponentProps<'input'> & { suffix: string }) {
  return (
    <div className="relative">
      <NumberInput className={cn('rounded-xl pr-24', className)} {...props} />
      <span className="pointer-events-none absolute inset-y-0 right-3.5 flex items-center font-mono text-[9px] tracking-[0.12em] text-muted-foreground uppercase">
        {suffix}
      </span>
    </div>
  )
}

// Label + suffixed input, the repeated form row. `info` renders an ⓘ bubble
// beside the label (outside the <Label> so hovering it never focuses the input).
function Field({
  id,
  testid,
  label,
  suffix,
  step,
  value,
  onChange,
  info,
}: {
  id: string
  testid: string
  label: string
  suffix: string
  step: string
  value: string
  onChange: (value: string) => void
  info?: React.ReactNode
}) {
  return (
    <div>
      <div className="mb-2 flex items-center gap-1.5">
        <Label htmlFor={id} className="text-sm font-medium">
          {label}
        </Label>
        {info ?? null}
      </div>
      <SuffixInput
        id={id}
        data-testid={testid}
        suffix={suffix}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  )
}

// Little ⓘ bubble that tucks a section's explainer copy behind hover/focus —
// the assumption cards stay dense while the "why" stays one hover away.
// Expects an ancestor TooltipProvider (the route component supplies it).
function InfoHint({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="inline-flex size-4 flex-none items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <Info className="size-3.5" aria-hidden />
        </button>
      </TooltipTrigger>
      <TooltipContent className="block max-w-70 text-left leading-relaxed">
        {children}
      </TooltipContent>
    </Tooltip>
  )
}

// One-click assumption chip (network-observed values, workload presets).
function Chip({ onClick, title, className, children, ...props }: React.ComponentProps<'button'>) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={cn(
        'rounded-full border px-2.5 py-1 font-mono text-[10px] whitespace-nowrap transition-colors',
        'border-(--zs-line) text-muted-foreground hover:bg-muted hover:text-foreground',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}

// Hourly cost line items live in the cents-to-dimes range; 3dp trimmed keeps
// them legible ($0.00694 reads as $0.007, $0.070 as $0.07) without the longer
// tail formatUsdEstimate preserves for revenue projections.
function formatCostPerHour(v: number): string {
  if (!Number.isFinite(v)) return '—'
  if (v >= 1)
    return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const trimmed = v.toFixed(3).replace(/0$/, '')
  return `$${trimmed}`
}

// A cell in the node-cost readout strip. Pass EITHER `usdPerHour` (renders the
// trimmed $/hr figure) OR a preformatted `value` (already carries its own unit,
// e.g. a per-1M-token figure) — `value` wins when both are given.
function CostCell({
  label,
  usdPerHour,
  value,
  accent = false,
}: {
  label: string
  usdPerHour?: number
  value?: string
  accent?: boolean
}) {
  return (
    <div className="bg-card px-3.5 py-2">
      <div className="font-mono text-[9.5px] tracking-widest text-muted-foreground uppercase">
        {label}
      </div>
      <div
        className={cn(
          'mt-0.5 text-[15px] font-semibold tabular-nums',
          accent && 'text-(--zs-accent)',
        )}
      >
        {value !== undefined ? (
          value
        ) : (
          <>
            {formatCostPerHour(usdPerHour ?? 0)}
            <span className="ml-0.5 font-mono text-[10px] font-normal text-muted-foreground">
              /hr
            </span>
          </>
        )}
      </div>
    </div>
  )
}

// ─────────────────────────────── Shared-look primitives ─────────────────────
// Mirrors of /dev/analytics' route-local look (mono eyebrows, hairline stat
// grid cells, tones) so the two operator surfaces read as one design system.

type StatTone = 'default' | 'good' | 'warn' | 'bad'

function toneVar(tone: StatTone): string {
  switch (tone) {
    case 'good':
      return 'var(--zs-accent)'
    case 'warn':
      return 'oklch(0.78 0.135 78)'
    case 'bad':
      return 'var(--destructive)'
    default:
      return 'var(--foreground)'
  }
}

// In-card section eyebrow: cyan index + tracked title on the left, a mono hint
// (or a control, e.g. the cost-mode toggle) on the right. `info` renders an ⓘ
// bubble right after the title (e.g. the cost-mode explainer).
function SectionHeader({
  index,
  title,
  hint,
  info,
}: {
  index: string
  title: string
  hint?: React.ReactNode
  info?: React.ReactNode
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <span className="flex items-center gap-1.5 font-mono text-[11px] font-medium tracking-[0.22em] uppercase">
        <span>
          <span className="text-(--zs-accent-soft)">{index}</span>{' '}
          <span className="text-foreground/80">{title}</span>
        </span>
        {info ?? null}
      </span>
      {typeof hint === 'string' ? (
        <span className="font-mono text-[10.5px] text-muted-foreground">{hint}</span>
      ) : (
        (hint ?? null)
      )}
    </div>
  )
}

function MiniStat({
  label,
  value,
  sub,
  tone = 'default',
}: {
  label: string
  value: string
  sub?: string
  tone?: StatTone
}) {
  const color = tone === 'default' ? undefined : toneVar(tone)
  return (
    <div className="bg-card px-3.5 py-2.5">
      <div className="font-mono text-[10px] tracking-[0.13em] text-muted-foreground uppercase">
        {label}
      </div>
      <div
        className="mt-1 text-lg font-semibold tabular-nums"
        style={color ? { color } : undefined}
      >
        {value}
      </div>
      <div className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">
        {sub ?? ' '}
      </div>
    </div>
  )
}
