// /dev/analytics — operator-analytics surface.
//
// Layout: a "Protocol statistics" overview
// card (tokens-served hero + interactive time-series chart, settlement/scale
// KPIs, network-reach + revenue-volume mini-grids) over a card per operator
// (tokens / settlement / lifetime-gross headline band + reliability, outcomes,
// latency and revenue detail quadrants), with per-node detail behind a modal.
// Built with Tailwind + shadcn tokens and the ZeroSignal brand layer (the global `--zs-accent` / `--zs-line`
// / glow tokens in styles.css) so the page is theme-aware rather than pinned
// dark.
//
// The derivation algorithm lives in `src/operators/analytics.ts` (a verified
// mirror of zerosignal/go/escrow/operators.go); the reusable data layer is
// exposed independently of this component so a future catalog filter, picker
// badge, or dispatch-eligibility check can reach the same derivations without
// depending on the page.
//
// Hero chart caveat: the design plots "tokens served over time", but the
// contract only keeps a per-day *revenue* ring (`revenueBuckets` /
// `bucketsLastDay`) — token counters are lifetime-only. So the giant headline
// number is the real lifetime tokens-served total, while the chart underneath
// plots the real daily revenue series (labeled as such). Swap HeroChart's data
// source if a daily-token ring is added on chain later.
//
// Not built yet:
// auto-poll cadence, live `/v1/zs/details` fetch, TEE attestation
// surface, sortable columns, threshold-based filtering, chart range selector.
//
// Intentionally ungated, unlike most `/dev/*` siblings: this is a
// public production surface, linked from the marketing footer
// (reachable logged-out) and the model picker, and it renders only
// public on-chain data. Do not add a beforeLoad gate without first
// relocating those links.

import { createFileRoute, Link } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ChevronRight, RefreshCw, Server } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

import { useOperatorCatalog, type CatalogRow, type Reachability } from '../operators/catalog'
import { modelImagePricing, type ImageModePrice, type ModelInfo } from '../stream/operator-details'
import { formatNumber } from '../chat/model-detail'

import { fetchEscrowUserCount } from '../algorand/user-count'
import {
  listNodeContractRecords,
  listOperatorContractRecords,
  type NodeContractEntry,
  type NodeContractRecord,
  type OperatorContractEntry,
  type OperatorContractRecord,
} from '../algorand/operator-records'
import { abbreviateAddress } from '../lib/address'
import {
  deriveNodeAnalytics,
  deriveOperatorAnalytics,
  deriveProtocolAnalytics,
  daysAgoLabel,
  formatDayIndex,
  formatLatencyMs,
  formatPercent,
  formatTokens,
  formatTokensPerSec,
  formatUsdc as formatUsdcPrecise,
  groupNodesByOperator,
  relativeFromNow,
  type DailyRevenue,
  type OperatorAnalytics,
  type ProtocolAnalytics,
} from '../operators/analytics'
import { medianNodeDecodeTokensPerSec } from '../operators/earnings-estimator'
import { OperatorAvatar } from '../operators/operator-avatar'
import { NfdNameLink } from '../operators/operator-nfd-label'
import { OperatorNfdHoverCard } from '../operators/operator-nfd-hover-card'
import { useAllowStaging } from '../operators/routing-prefs'
import { useOperatorNfd } from '../operators/use-operator-nfd'
import { ModelFamilyGlyph } from '../chat/model-family-icon'

// The `.zs-glow` ambient-background class, shared with /dev/calculator.
import './-dev-pages.css'
import { MarketingLink } from '@/components/marketing-link'

export const Route = createFileRoute('/dev/analytics')({
  component: AnalyticsPage,
})

const QUERY_KEY = ['operator-contract-records'] as const
const NODES_QUERY_KEY = ['node-contract-records'] as const
const USERS_QUERY_KEY = ['escrow-user-count'] as const

// ── Operators list: filter + sort controls ──────────────────────────────────

type StatusFilter = 'all' | 'active' | 'evicted'

type SortKey = 'default' | 'tokens' | 'gross' | 'settlement' | 'nodes' | 'activity'

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'default', label: 'Operator # (default)' },
  { value: 'tokens', label: 'Tokens served' },
  { value: 'gross', label: 'Lifetime gross' },
  { value: 'settlement', label: 'Settlement rate' },
  { value: 'nodes', label: 'Live nodes' },
  { value: 'activity', label: 'Last active' },
]

// One sortable row: the contract entry paired with its derived analytics, so
// filter/sort can read the same numbers the cards render without re-deriving
// per comparison. settlementRate is null when nothing has been opened — sort
// those last under a descending rate sort rather than letting NaN scramble the
// order.
interface SortableOperator {
  id: bigint
  record: OperatorContractRecord
  analytics: OperatorAnalytics
}

// Descending comparator on a bigint extractor, breaking ties by ascending id
// so the order is stable and still tracks chain-allocation order within a tie.
function byDescBigint(pick: (o: SortableOperator) => bigint) {
  return (a: SortableOperator, b: SortableOperator) => {
    const av = pick(a)
    const bv = pick(b)
    if (av !== bv) return av > bv ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  }
}

function compareOperators(sort: SortKey): (a: SortableOperator, b: SortableOperator) => number {
  switch (sort) {
    case 'tokens':
      return byDescBigint((o) => o.analytics.totalTokens)
    case 'gross':
      return byDescBigint((o) => o.analytics.totalRevenueGross)
    case 'nodes':
      return byDescBigint((o) => o.analytics.liveNodeCount)
    case 'activity':
      return byDescBigint((o) => o.analytics.lastActivityAt)
    case 'settlement':
      // null rate (nothing opened) sorts last; otherwise highest rate first.
      return (a, b) => {
        const ar = a.analytics.settlementRate
        const br = b.analytics.settlementRate
        if (ar === null && br === null) return a.id < b.id ? -1 : 1
        if (ar === null) return 1
        if (br === null) return -1
        if (ar !== br) return br - ar
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      }
    case 'default':
    default:
      // Chain-allocation order — ascending id, as the contract returns them.
      return (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  }
}

// This surface shows dollar figures rounded to whole cents. The shared
// `formatUsdc` in operators/analytics keeps sub-cent precision for
// funding/balance surfaces where exact micro-USDC matters, which reads as
// noise on an analytics rollup ($14.090847 → $14.09) — so this page overrides
// it with a local 2dp formatter. Rounds half-up on the bigint so values past
// Number's safe range stay correct, then groups the whole part with thousands
// separators.
function formatUsdc(microUsdc: bigint | number): string {
  const n = typeof microUsdc === 'bigint' ? microUsdc : BigInt(Math.trunc(microUsdc))
  const negative = n < 0n
  const abs = negative ? -n : n
  // Round to cents: microUSDC / 10_000 with half-up rounding.
  const cents = (abs + 5_000n) / 10_000n
  const whole = cents / 100n
  const frac = (cents % 100n).toString().padStart(2, '0')
  return `${negative ? '-' : ''}$${whole.toLocaleString()}.${frac}`
}

// Serialization-safe per-model view, built from the catalog's `ModelInfo`
// (which carries bigint-free numbers/strings already, but we pre-format so the
// row components never touch raw numbers either). `rate`/`context` are display
// strings; absence renders as an em-dash. Declared rates are the operator's
// advertised /v1/zs/details figures — NOT fee-adjusted "you pay" (that needs
// chat fee context this public surface doesn't carry).
interface ModelView {
  id: string
  rate: string | null
  // Per-image price, for models exposing a `/v1/images/*` route or an in-loop
  // image tool. Null for text-only models. Without it an image-only model shows
  // a bare em-dash, since its cost isn't denominated in tokens at all.
  imageRate: string | null
  context: string | null
  badges: string[]
}

// Per-node model surface for a node row: the node's reachability and its
// formatted model list. Reachability lets the row show an honest "couldn't
// reach / advertises nothing" state instead of a blank.
interface NodeModelsView {
  // `staging`: a staging node the user hasn't allowed. Discovery never tries
  // one, so its reachability would read as probing for good.
  reachability: Reachability | 'staging'
  models: ModelView[]
}

// Compact `$0.55 · $5.50 /1M` declared-rate string, or null when the operator
// declared neither rate for this model.
function formatModelRate(info: ModelInfo): string | null {
  const hasIn = typeof info.inputUsdPer1m === 'number' && Number.isFinite(info.inputUsdPer1m)
  const hasOut = typeof info.outputUsdPer1m === 'number' && Number.isFinite(info.outputUsdPer1m)
  if (!hasIn && !hasOut) return null
  const inCell = hasIn ? `$${info.inputUsdPer1m!.toFixed(2)}` : '—'
  const outCell = hasOut ? `$${info.outputUsdPer1m!.toFixed(2)}` : '—'
  return `${inCell} · ${outCell} /1M`
}

// Per-image price string, e.g. `$0.04 /img` or `gen $0.04 · edit $0.06 /img`,
// or null when the model serves no image surface. The base→cap resolution
// (dedicated route vs in-loop tool, free routes, uncapped routes) is entirely
// `modelImagePricing`'s job — this only formats what it returns, so the picker's
// image-pricing table and this page can't drift on which surface a price
// came from. `formatUsdcPrecise` (not the page-local whole-cent formatter) so a
// sub-cent per-image price doesn't round away to $0.00.
function formatImagePrice(p: ImageModePrice): string {
  if (p.free) return 'Free'
  const base = formatUsdcPrecise(p.baseMicroUsdc)
  return p.maxMicroUsdc > p.baseMicroUsdc ? `${base}–${formatUsdcPrecise(p.maxMicroUsdc)}` : base
}

function formatModelImageRate(info: ModelInfo): string | null {
  const { generate, edit } = modelImagePricing(info)
  if (generate && edit) {
    return `gen ${formatImagePrice(generate)} · edit ${formatImagePrice(edit)} /img`
  }
  const only = generate ?? edit
  return only ? `${formatImagePrice(only)} /img` : null
}

function modelBadges(info: ModelInfo): string[] {
  const badges: string[] = []
  if (info.outputModalities.includes('image')) badges.push('image')
  if (info.reasoning?.supported) badges.push('reasoning')
  if (info.toolUse) badges.push('tools')
  return badges
}

function toModelView(id: string, info: ModelInfo | undefined): ModelView {
  if (!info) return { id, rate: null, imageRate: null, context: null, badges: [] }
  return {
    id,
    rate: formatModelRate(info),
    imageRate: formatModelImageRate(info),
    context: typeof info.contextWindow === 'number' ? formatNumber(info.contextWindow) : null,
    badges: modelBadges(info),
  }
}

// Fold the flat catalog (one row per node) into the two shapes the cards need:
//   - operatorModels: operatorId → deduped union of model ids it serves
//     (header summary), each resolved to a ModelView from whichever node's
//     modelInfos first carried it.
//   - nodeModels: "operatorId/nodeId" → that node's reachability + model list.
// Both keyed off the catalog's `RoutableNode` ids (bigint), stringified so the
// keys are plain (no bigint in the Map, keeping it dev-serialization-safe).
function buildCatalogViews(
  rows: CatalogRow[],
  allowStaging: boolean,
): {
  operatorModels: Map<string, ModelView[]>
  nodeModels: Map<string, NodeModelsView>
} {
  const operatorModels = new Map<string, ModelView[]>()
  const operatorSeen = new Map<string, Set<string>>()
  const nodeModels = new Map<string, NodeModelsView>()

  for (const row of rows) {
    const opKey = row.operator.id.toString()
    const nodeKey = `${row.operator.id}/${row.operator.nodeId}`

    const nodeViews = row.models.map((id) => toModelView(id, row.modelInfos.get(id)))
    const heldOut = !allowStaging && (row.operator.staging ?? 0) !== 0
    nodeModels.set(nodeKey, {
      reachability: heldOut ? 'staging' : row.reachability,
      models: nodeViews,
    })

    let seen = operatorSeen.get(opKey)
    let acc = operatorModels.get(opKey)
    if (!seen) {
      seen = new Set()
      acc = []
      operatorSeen.set(opKey, seen)
      operatorModels.set(opKey, acc)
    }
    for (const view of nodeViews) {
      if (!seen.has(view.id)) {
        seen.add(view.id)
        acc!.push(view)
      }
    }
  }
  return { operatorModels, nodeModels }
}

// Count the distinct models offered network-wide: the union of unique model ids
// across every reachable node in the catalog. Off-chain and reachability-driven
// (a node that hasn't answered its /v1/zs/details probe, or is unreachable,
// contributes nothing), so this climbs from 0 as probes resolve — the same live
// posture as the per-operator model lists. Deliberately a distinct-id count, not
// a sum of per-operator listings, so a model served by many operators counts
// once rather than inflating the breadth-of-choice number.
function countDistinctModels(rows: CatalogRow[]): number {
  const seen = new Set<string>()
  for (const row of rows) {
    for (const id of row.models) seen.add(id)
  }
  return seen.size
}

function AnalyticsPage() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: listOperatorContractRecords,
    staleTime: 15_000,
  })
  // Node boxes are fetched in parallel and grouped per operator. A node-read
  // failure is non-fatal: operator cards still render their rollup, just
  // without the expandable node breakdown — and the hero's throughput figure
  // reads '—', since it is a median over these records. That em-dash is the
  // honest degradation, not a bug to "fix" by falling back to an operator-box
  // figure: the operator EWMAs cannot be combined into one (see
  // medianNodeDecodeTokensPerSec).
  const nodesQuery = useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: listNodeContractRecords,
    staleTime: 15_000,
  })
  // Users = accounts currently opted in to the escrow app, halved (see
  // `fetchEscrowUserCount`). One GraphQL round-trip, but it gets the longest
  // staleTime of the three because the population moves far slower than the box
  // metrics. Non-fatal like the node read: on failure the tile shows an
  // em-dash and every other number still renders.
  const usersQuery = useQuery({
    queryKey: USERS_QUERY_KEY,
    queryFn: fetchEscrowUserCount,
    staleTime: 60_000,
  })

  // Re-render the "last updated" label every 15s against wall clock so
  // the relative time tracks even when the query itself is fresh.
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 15_000)
    return () => window.clearInterval(id)
  }, [])

  // Operators-list controls. Default keeps chain-allocation order and shows
  // every operator, so the list reads identically until the user touches them.
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [sortKey, setSortKey] = useState<SortKey>('default')

  // Live model discovery: probes each node's /v1/zs/details (honoring the
  // privacy-relay + SSRF rules baked into the catalog). Reused wholesale rather
  // than hand-rolled so this surface inherits that posture. Unreachable nodes
  // surface an honest reachability state, never a silent blank.
  const catalog = useOperatorCatalog()
  const allowStaging = useAllowStaging()
  const { operatorModels, nodeModels } = useMemo(
    () => buildCatalogViews(catalog.rows, allowStaging),
    [catalog.rows, allowStaging],
  )

  const entries: OperatorContractEntry[] = query.data ?? []
  const protocol = useMemo(() => deriveProtocolAnalytics(entries), [entries])
  // Distinct models offered network-wide — derived from the live catalog, so it
  // updates as probes resolve rather than tracking the on-chain `protocol`.
  const modelsOffered = useMemo(() => countDistinctModels(catalog.rows), [catalog.rows])
  // Em-dash while the count is in flight or after it failed — an honest "no
  // number yet". The check is on `undefined`, not truthiness: the query resolves
  // a bare number, so a legitimate 0 would otherwise render as an em-dash.
  const usersLabel = usersQuery.data !== undefined ? usersQuery.data.toLocaleString() : '—'
  // Median over NODE records, not operator ones: an operator box folds its own
  // EWMA over every settle across all of its nodes, so the operator list
  // answers a different question off a smaller sample. Inactive/staging nodes
  // and zero rates are filtered inside the helper.
  const medianDecodeTps = useMemo(
    () => medianNodeDecodeTokensPerSec(nodesQuery.data ?? []),
    [nodesQuery.data],
  )
  const protocolView = useMemo(
    () => toProtocolView(protocol, medianDecodeTps, modelsOffered, usersLabel),
    [protocol, medianDecodeTps, modelsOffered, usersLabel],
  )
  const nodesByOperator = useMemo(
    () => groupNodesByOperator(nodesQuery.data ?? []),
    [nodesQuery.data],
  )

  // Filter + sort the operator list for display. Derive each entry's analytics
  // once here (the cards memoize their own derivation independently) so the
  // comparators read the same numbers without re-deriving per comparison.
  const visibleEntries = useMemo(() => {
    const rows: SortableOperator[] = entries.map(({ id, record }) => ({
      id,
      record,
      analytics: deriveOperatorAnalytics(record),
    }))
    const filtered =
      statusFilter === 'all'
        ? rows
        : rows.filter((r) =>
            statusFilter === 'active' ? r.analytics.statusActive : !r.analytics.statusActive,
          )
    return filtered.sort(compareOperators(sortKey))
  }, [entries, statusFilter, sortKey])

  // Pre-build each operator's serialization-safe card view (reusing the
  // analytics already derived for sorting), so no bigint reaches OperatorCard's
  // props. Model surfaces stay live — they're passed separately at render.
  const visibleViews = useMemo(
    () =>
      visibleEntries.map(({ id, record, analytics }) => ({
        operatorKey: id.toString(),
        view: toOperatorCardView(id, record, analytics, nodesByOperator.get(id)),
      })),
    [visibleEntries, nodesByOperator],
  )

  // Refresh invalidates all three queries, so the button spins until all three
  // land — otherwise it would stop mid-flight while the indexer read is still
  // running and the Users tile hasn't updated.
  const isFetching = query.isFetching || nodesQuery.isFetching || usersQuery.isFetching
  const errorMessage = query.error
    ? query.error instanceof Error
      ? query.error.message
      : String(query.error)
    : null

  const lastUpdatedLabel =
    query.dataUpdatedAt > 0 ? `Updated ${relativeFromNow(query.dataUpdatedAt)}` : null

  return (
    // The page leans on the global ZeroSignal brand tokens (--zs-accent /
    // --zs-line / --zs-glow*, the cyan that tracks --primary) for the accent +
    // hairlines while every structural surface still rides the shadcn theme
    // tokens (bg-card, text-muted-foreground, …). Theme-aware: the tokens adapt
    // to the app's light/dark setting; we don't pin a palette.
    <div className="relative min-h-screen overflow-x-hidden bg-background text-foreground">
      {/* Ambient brand bloom — the theme-aware treatment shared with
          /dev/calculator (-dev-pages.css) rather than a bespoke gradient.
          Decorative, pointer-events-none. */}
      <div className="zs-glow" aria-hidden="true" />

      <main className="relative z-1 mx-auto flex max-w-295 flex-col px-5 py-6 pb-14 md:px-7">
        <header className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-3">
            <Button asChild variant="outline" size="sm" className="rounded-full">
              <Link to="/chat">
                <ArrowLeft />
                <span>Back to chat</span>
              </Link>
            </Button>
            {/* This page is reachable logged-out from the marketing footer, so
                give a non-app exit too — otherwise the only way out is "Back to
                chat" (the app itself). */}
            <Button asChild variant="ghost" size="sm" className="rounded-full">
              <MarketingLink to="/">
                <span>ZeroSignal home</span>
              </MarketingLink>
            </Button>
            <Button asChild variant="ghost" size="sm" className="rounded-full">
              <Link to="/dev/calculator">
                <span>Earnings calculator</span>
              </Link>
            </Button>
          </div>
          <div className="flex items-center gap-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-full"
              onClick={() => {
                void queryClient.invalidateQueries({ queryKey: QUERY_KEY })
                void queryClient.invalidateQueries({ queryKey: NODES_QUERY_KEY })
                void queryClient.invalidateQueries({ queryKey: USERS_QUERY_KEY })
              }}
              disabled={isFetching}
              data-testid="analytics-refresh"
            >
              <RefreshCw className={cn(isFetching && 'animate-spin')} />
              <span>{isFetching ? 'Refreshing…' : 'Refresh'}</span>
            </Button>
            {lastUpdatedLabel ? (
              <span
                className="font-mono text-xs whitespace-nowrap text-muted-foreground"
                data-testid="analytics-last-updated"
              >
                {lastUpdatedLabel}
              </span>
            ) : null}
          </div>
        </header>

        {errorMessage ? (
          <p className="mb-4 text-sm text-destructive" data-testid="analytics-error">
            Error: {errorMessage}
          </p>
        ) : null}

        {!query.isSuccess && !query.isError ? (
          <p className="text-sm text-muted-foreground" data-testid="analytics-loading">
            Loading operators…
          </p>
        ) : null}

        {query.isSuccess ? <ProtocolOverview view={protocolView} /> : null}

        {entries.length > 0 ? (
          <>
            <EyebrowDivider trailing={`${protocol.activeOperatorCount} active`}>
              Operators
            </EyebrowDivider>

            <OperatorListControls
              statusFilter={statusFilter}
              onStatusFilterChange={setStatusFilter}
              sortKey={sortKey}
              onSortKeyChange={setSortKey}
              shown={visibleEntries.length}
              total={entries.length}
            />

            {visibleViews.length > 0 ? (
              <section className="flex flex-col gap-5">
                {visibleViews.map(({ operatorKey, view }) => (
                  <OperatorCard
                    key={operatorKey}
                    view={view}
                    operatorModels={operatorModels.get(operatorKey)}
                    nodeModels={nodeModels}
                  />
                ))}
              </section>
            ) : (
              <p
                className="mt-2 text-sm text-muted-foreground"
                data-testid="analytics-operators-filtered-empty"
              >
                No operators match this filter.
              </p>
            )}
          </>
        ) : null}

        {query.isSuccess && entries.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground" data-testid="analytics-empty">
            No operators are currently registered on the ZeroSignalEscrow contract.
          </p>
        ) : null}
      </main>
    </div>
  )
}

// Filter (by status) + sort controls for the operators list. A segmented
// status toggle on the left, a sort dropdown on the right, with a "showing
// N of M" note when a filter is hiding rows so the count change is legible.
function OperatorListControls({
  statusFilter,
  onStatusFilterChange,
  sortKey,
  onSortKeyChange,
  shown,
  total,
}: {
  statusFilter: StatusFilter
  onStatusFilterChange: (value: StatusFilter) => void
  sortKey: SortKey
  onSortKeyChange: (value: SortKey) => void
  shown: number
  total: number
}) {
  return (
    <div
      className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      data-testid="analytics-operator-controls"
    >
      <div className="flex items-center gap-3">
        <ToggleGroup
          type="single"
          value={statusFilter}
          // Radix clears the value when the active item is re-pressed; treat
          // that as "back to all" rather than an empty, no-results filter.
          onValueChange={(v) => onStatusFilterChange((v || 'all') as StatusFilter)}
          variant="outline"
          size="sm"
          className="rounded-full"
          data-testid="analytics-status-filter"
        >
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="active">Active</ToggleGroupItem>
          <ToggleGroupItem value="evicted">Evicted</ToggleGroupItem>
        </ToggleGroup>
        {shown !== total ? (
          <span
            className="font-mono text-xs whitespace-nowrap text-muted-foreground"
            data-testid="analytics-operator-count"
          >
            {shown} of {total}
          </span>
        ) : null}
      </div>

      <div className="flex items-center gap-2.5">
        <span className="font-mono text-[10.5px] tracking-[0.18em] text-muted-foreground uppercase">
          Sort
        </span>
        <Select value={sortKey} onValueChange={(v) => onSortKeyChange(v as SortKey)}>
          <SelectTrigger
            size="sm"
            className="w-48 rounded-full"
            data-testid="analytics-sort-select"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}

// A monospace section eyebrow with a cyan index, a hairline rule that fills the
// remaining width, and an optional trailing note — the design's signature
// "01 — Operators ————— 3 active" divider.
function EyebrowDivider({
  index,
  children,
  trailing,
}: {
  index?: string
  children: React.ReactNode
  trailing?: string
}) {
  return (
    <div className="mt-7 mb-3.5 flex items-center gap-2.5 font-mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
      {index ? <span className="text-(--zs-accent-soft)">{index}</span> : null}
      <span>{children}</span>
      <span className="h-px flex-1 bg-(--zs-line)" />
      {trailing ? <span>{trailing}</span> : null}
    </div>
  )
}

// ─────────────────────────────── Protocol overview ──────────────────────────

// Serialization-safe view of the network rollup — every bigint pre-formatted to
// a display string so no bigint reaches ProtocolOverview's props (see
// `toNodeRowView`). `settlementRate` stays a number because the component needs
// it for the meter width + health tone, and a number serializes fine.
interface ProtocolView {
  totalTokens: string
  totalInputTokens: string
  totalOutputTokens: string
  // Median decode rate across routable nodes — NOT a network total; see
  // medianNodeDecodeTokensPerSec for why rates cannot be summed and which
  // nodes are excluded. '—' when no node has a rate yet, which now includes
  // the case where the node-record query failed.
  throughput: string
  // Network-wide produced images, or null when nobody has generated any. Sits
  // beside the token figures rather than inside them — different unit.
  imagesServed: string | null
  totalRevenueGross: string
  settlementRate: number | null
  ticketsSettled: string
  ticketsOpened: string
  operatorCount: number
  activeOperatorCount: number
  liveNodeCount: string
  // Distinct models offered network-wide. Sourced from the off-chain catalog
  // probes (not the on-chain rollup `p`), so it's passed in separately and rides
  // the catalog's live reachability state.
  modelsOffered: number
  // Accounts opted in to the escrow app — an indexer read, not part of the
  // on-chain rollup `p`, so it too is passed in separately. Pre-formatted (and
  // '—' when unavailable) like every other string on this view.
  users: string
  revenue24h: string
  revenue7d: string
  revenue30d: string
  chart: ChartView
}

function toProtocolView(
  p: ProtocolAnalytics,
  medianDecodeTps: number | null,
  modelsOffered: number,
  users: string,
): ProtocolView {
  return {
    totalTokens: formatTokens(p.totalTokens),
    totalInputTokens: formatTokens(p.totalInputTokens),
    totalOutputTokens: formatTokens(p.totalOutputTokens),
    // null (no node has a recorded EWMA) collapses to the same em-dash a zero
    // would, which is the honest "no signal yet".
    throughput: formatTokensPerSec(medianDecodeTps ?? 0),
    imagesServed: p.totalOutputImages > 0n ? p.totalOutputImages.toLocaleString() : null,
    totalRevenueGross: formatUsdc(p.totalRevenueGross),
    settlementRate: p.settlementRate,
    ticketsSettled: p.ticketsSettled.toLocaleString(),
    ticketsOpened: p.ticketsOpened.toLocaleString(),
    operatorCount: p.operatorCount,
    activeOperatorCount: p.activeOperatorCount,
    liveNodeCount: p.liveNodeCount.toString(),
    modelsOffered,
    users,
    revenue24h: formatUsdc(p.revenue24h),
    revenue7d: formatUsdc(p.revenue7d),
    revenue30d: formatUsdc(p.revenue30d),
    chart: toChartView(p.daily),
  }
}

function ProtocolOverview({ view }: { view: ProtocolView }) {
  const settledPct = view.settlementRate === null ? 0 : view.settlementRate * 100
  // Tone the settlement rate by health (good/warn/bad), exactly like the
  // operator cards — so cyan here means "healthy", not just decoration, and the
  // metric reads consistently across both surfaces.
  const settleColor =
    view.settlementRate === null
      ? 'var(--zs-accent)'
      : toneVar(settlementRateTone(view.settlementRate))

  return (
    <section
      data-testid="analytics-protocol-overview"
      className="overflow-hidden rounded-[20px] border border-(--zs-line) bg-card shadow-sm"
    >
      {/* heading */}
      <div className="flex flex-col gap-4 px-6 pt-5 md:flex-row md:items-start md:justify-between md:px-7">
        <div>
          <div className="text-2xl font-bold tracking-tight">Protocol statistics</div>
        </div>
        <p className="max-w-85 text-sm leading-relaxed text-muted-foreground md:pt-1 md:text-right">
          Network-wide rollup of every operator
        </p>
      </div>

      {/* hero band — tokens-served headline + revenue time-series chart on the
          left, the trust/scale KPIs on the right. 1px hairline gaps over a
          --zs-line backing make the two panes read as a single inset module. */}
      <div className="mt-5 grid gap-px border-y border-(--zs-line) bg-(--zs-line) lg:grid-cols-[1.55fr_1fr]">
        <div className="bg-card px-6 py-5 md:px-7">
          <div className="flex items-end justify-between gap-4">
            <div>
              <div className="font-mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
                Tokens served · lifetime
              </div>
              <div
                className="mt-3 text-5xl leading-[0.92] font-bold tracking-tighter text-(--zs-accent) sm:text-6xl"
                style={{ textShadow: '0 0 34px var(--zs-glow-faint)' }}
              >
                {view.totalTokens}
              </div>
              <div className="mt-3.5 flex flex-wrap gap-x-5 gap-y-1 font-mono text-xs text-muted-foreground">
                <span>
                  <span className="font-medium text-foreground">{view.totalInputTokens}</span> in
                </span>
                <span>
                  <span className="font-medium text-foreground">{view.totalOutputTokens}</span> out
                </span>
                <span data-testid="analytics-protocol-throughput">
                  <span className="font-medium text-foreground">{view.throughput}</span> median node
                </span>
                {view.imagesServed ? (
                  <span data-testid="analytics-protocol-images">
                    <span className="font-medium text-foreground">{view.imagesServed}</span> images
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <HeroChart chart={view.chart} />
        </div>

        {/* KPI column — the chart pane on the left is taller than these few KPI
            rows, so the column can't fill the band by content alone. Center the
            stack as one tight block: any residual height splits evenly above and
            below as balanced padding, rather than yawning open between the rows
            (which justify-between does). gap-6 keeps the three groups grouped. */}
        <div className="flex flex-col justify-center gap-6 bg-card px-6 py-5 md:px-7">
          <div>
            <div className="font-mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
              Lifetime gross
            </div>
            <div className="mt-2 text-3xl font-bold tracking-tight">{view.totalRevenueGross}</div>
          </div>
          <div className="h-px bg-(--zs-line-2)" />
          <div>
            <div className="font-mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
              Settlement rate
            </div>
            <div className="mt-2 flex items-baseline gap-2.5">
              <div className="text-3xl font-bold tracking-tight" style={{ color: settleColor }}>
                {formatPercent(view.settlementRate)}
              </div>
              <div className="font-mono text-xs text-muted-foreground">
                {view.ticketsSettled} / {view.ticketsOpened}
              </div>
            </div>
            <Meter pct={settledPct} color={settleColor} />
          </div>
          <div className="h-px bg-(--zs-line-2)" />
          {/* 4-up in the narrow half of the hero band, so the labels drop to
              the tighter MiniStat sizing ([10px]/0.13em) — at [11px]/0.2em
              "OPERATORS" overruns its ~90px column at lg. 2-up on phones. */}
          <div className="grid grid-cols-2 gap-6 sm:grid-cols-4">
            <div>
              <div className="font-mono text-[10px] tracking-[0.13em] text-muted-foreground uppercase">
                Users
              </div>
              <div className="mt-1.5 text-xl font-bold tabular-nums" data-testid="analytics-users">
                {view.users}
              </div>
            </div>
            <div>
              <div className="font-mono text-[10px] tracking-[0.13em] text-muted-foreground uppercase">
                Operators
              </div>
              <div className="mt-1.5 text-xl font-bold">{view.operatorCount}</div>
            </div>
            <div>
              <div className="font-mono text-[10px] tracking-[0.13em] text-muted-foreground uppercase">
                Live nodes
              </div>
              <div className="mt-1.5 text-xl font-bold">{view.liveNodeCount}</div>
            </div>
            <div>
              <div className="font-mono text-[10px] tracking-[0.13em] text-muted-foreground uppercase">
                Models
              </div>
              <div className="mt-1.5 text-xl font-bold">{view.modelsOffered}</div>
            </div>
          </div>
        </div>
      </div>

      {/* network reach + revenue volume — one unified 4-up hairline module.
          Each group is exactly 4 cells, so both fill a clean row; folding them
          into one grid drops the gap-x-9 canyon and the two floating-label gaps
          the side-by-side sub-grids left between them. */}
      <div className="px-6 py-5 md:px-7">
        <HairlineGrid cols={4}>
          <GridGroupLabel>Network reach</GridGroupLabel>
          <MiniStat
            label="Tickets settled"
            value={view.ticketsSettled}
            sub={`${view.ticketsOpened} opened`}
          />
          <MiniStat label="Throughput" value={view.throughput} sub="median node decode" />
          <MiniStat
            label="Operators"
            value={view.operatorCount.toString()}
            sub={
              view.activeOperatorCount === view.operatorCount
                ? 'all active'
                : `${view.activeOperatorCount} active`
            }
          />
          <MiniStat label="Live nodes" value={view.liveNodeCount} sub="advertising" />

          <GridGroupLabel>Revenue · volume</GridGroupLabel>
          <MiniStat label="Last 24h" value={view.revenue24h} sub="today (UTC)" />
          <MiniStat label="Last 7d" value={view.revenue7d} />
          <MiniStat label="Last 30d" value={view.revenue30d} />
          <MiniStat label="Lifetime" value={view.totalRevenueGross} />
        </HairlineGrid>
      </div>
    </section>
  )
}

// ─────────────────────────────── Revenue chart view ─────────────────────────

// Serialization-safe view of a daily-revenue series for the chart components.
// Built from the bigint-bearing `DailyRevenue[]` so NO bigint crosses into the
// chart props (see `toNodeRowView` for why the whole page keeps its prop
// surface primitives-only). `frac` is each bar's height as a 0..1 fraction of
// the peak; each chart applies its own min-height clamp.
interface ChartBarView {
  day: number
  dayLabel: string
  usdcLabel: string
  frac: number
}

interface ChartView {
  bars: ChartBarView[]
  empty: boolean
  peakLabel: string
  firstLabel: string
  lastLabel: string
}

function toChartView(daily: DailyRevenue[]): ChartView {
  const maxMicro = daily.reduce((m, d) => (d.microUsdc > m ? d.microUsdc : m), 0n)
  const maxF = Number(maxMicro)
  return {
    empty: daily.length === 0 || maxMicro === 0n,
    peakLabel: formatUsdc(maxMicro),
    firstLabel: daily.length > 0 ? formatDayIndex(daily[0].day) : '',
    lastLabel: daily.length > 0 ? formatDayIndex(daily[daily.length - 1].day) : '',
    bars: daily.map((d) => ({
      day: d.day,
      dayLabel: formatDayIndex(d.day),
      usdcLabel: formatUsdc(d.microUsdc),
      frac: maxF > 0 ? Number(d.microUsdc) / maxF : 0,
    })),
  }
}

// ─────────────────────────────── Hero chart ─────────────────────────────────

// The overview's headline time-series: gradient bars with an interactive hover
// tooltip and dashed gridlines, styled exactly like the design's tokens chart.
// It plots the real on-chain daily *revenue* series (the contract keeps a
// per-day revenue ring but no per-day token ring); the giant tokens-served
// figure above it is the real lifetime total. If a daily-token ring is added on
// chain later, only this component's data source changes.
function HeroChart({ chart }: { chart: ChartView }) {
  const [hover, setHover] = useState<number | null>(null)

  if (chart.empty) {
    return (
      <div className="mt-5 flex h-40 items-center justify-center rounded-xl border border-dashed border-(--zs-line) text-sm text-muted-foreground">
        No settled revenue in the trailing 30 days.
      </div>
    )
  }

  const bars = chart.bars
  const n = bars.length
  const hovered = hover !== null && hover >= 0 && hover < n ? bars[hover] : null

  return (
    <div data-testid="analytics-revenue-chart" className="mt-5">
      <div className="mb-2 flex items-end justify-between gap-4">
        <div className="font-mono text-[10px] tracking-[0.18em] text-muted-foreground uppercase">
          Network revenue · trailing 30d
        </div>
        <div className="text-right whitespace-nowrap">
          <div className="font-mono text-[10px] tracking-[0.18em] text-muted-foreground uppercase">
            Peak / day
          </div>
          <div className="mt-0.5 text-sm font-semibold text-(--zs-accent-soft)">
            {chart.peakLabel}
          </div>
        </div>
      </div>
      <div className="relative h-44">
        {/* dashed gridlines + baseline */}
        <div className="absolute inset-x-0 top-0 h-37.5">
          {[0, 25, 50, 75].map((t) => (
            <div
              key={t}
              className="absolute inset-x-0 border-t border-dashed border-(--zs-line-2)"
              style={{ top: `${t}%` }}
            />
          ))}
          <div className="absolute inset-x-0 bottom-0 border-t border-(--zs-line)" />
        </div>
        {/* bars */}
        <div className="absolute inset-x-0 top-0 flex h-37.5 items-end gap-1.25">
          {bars.map((d, i) => {
            const pct = Math.max(d.frac * 100, 1.5)
            return (
              <div
                key={d.day}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover((h) => (h === i ? null : h))}
                className="min-h-0.75 flex-1 cursor-pointer rounded-t origin-bottom transition-[filter,box-shadow] hover:brightness-[1.35] hover:shadow-[0_0_16px_var(--zs-glow)]"
                style={{
                  height: `${pct}%`,
                  background:
                    'linear-gradient(180deg, var(--zs-accent), oklch(from var(--zs-accent) calc(l - 0.16) c h))',
                }}
              />
            )
          })}
        </div>
        {/* tooltip */}
        {hovered ? (
          <div
            className="pointer-events-none absolute bottom-8 z-10 -translate-x-1/2 rounded-[10px] border border-(--zs-line) bg-popover px-3 py-1.5 whitespace-nowrap shadow-2xl"
            style={{ left: `${((hover! + 0.5) / n) * 100}%` }}
          >
            <div className="font-mono text-[10px] tracking-[0.16em] text-muted-foreground uppercase">
              {hovered.dayLabel}
            </div>
            <div className="mt-0.5 text-base font-bold text-(--zs-accent)">{hovered.usdcLabel}</div>
          </div>
        ) : null}
        {/* axis */}
        <div className="absolute inset-x-0 bottom-0 flex justify-between font-mono text-[11px] text-muted-foreground">
          <span>{chart.firstLabel}</span>
          <span>{chart.lastLabel}</span>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────────── Operator card ──────────────────────────────

// Plain, serialization-safe view-model for an operator card. Built from the
// bigint-bearing on-chain record + derived analytics so NO bigint crosses into
// OperatorCard's props (see `toNodeRowView` for the why). `settlementRate`
// stays a number — the card needs it for the meter width + health tone, and a
// number serializes fine. `nfdAppId` is a decimal string the card rehydrates to
// a bigint for the NFD query. `nodeRows` are the pre-built per-node views.
interface OutcomeStatView {
  value: string
  sub: string
  tone: StatTone
}

interface OperatorCardView {
  idLabel: string
  nfdAppId: string
  // Both forms: `ownerShort` is what the header prints, `ownerAddr` is the
  // reverse-NFD lookup's input when `nfdAppId` is 0.
  ownerAddr: string
  ownerShort: string
  statusActive: boolean
  statusLabel: string
  liveNodeLabel: string
  lastActiveLabel: string
  totalTokens: string
  tokensInOut: string
  tokensPerSec: string
  // Produced-image volume, or null for a text-only operator. Null (rather than
  // "0") because the chip it feeds sits in a flow-laid-out row that can drop a
  // cell without leaving a hole — unlike the node strip's fixed grid.
  imagesLabel: string | null
  settlementRate: number | null
  settledPop: string
  opened: string
  totalRevenueGross: string
  chart: ChartView
  settledRaw: string
  lapsedSettled: string
  inFlight: string
  refunded: OutcomeStatView
  protested: OutcomeStatView
  frozen: OutcomeStatView
  meanLatency: string
  meanLatencySub: string
  ewmaLatency: string
  revenue24h: string
  revenue7d: string
  avgDaily7d: string
  revenue30d: string
  avgDaily30d: string
  // Human rendering of `bucketsLastDay` — "last bucket Jul 23 (yesterday
  // (UTC))", or a "no settlements yet" note when the ring has never been
  // written. Explains an all-zero revenue row.
  bucketLabel: string
  nodeRows: NodeRowView[] | undefined
}

// Render the revenue ring's last-written day as a short human phrase. The field
// is day-granular (floor(unix/86_400)), so both halves stay day-coarse.
function bucketContextLabel(bucketsLastDay: bigint): string {
  if (bucketsLastDay === 0n) return 'no settlements yet'
  const day = Number(bucketsLastDay)
  return `last bucket ${formatDayIndex(day)} (${daysAgoLabel(day)})`
}

function toOperatorCardView(
  id: bigint,
  record: OperatorContractRecord,
  a: OperatorAnalytics,
  nodes: NodeContractEntry[] | undefined,
): OperatorCardView {
  const settledPop = a.ticketsSettled + a.ticketsLapsedSettled
  return {
    idLabel: id.toString(),
    nfdAppId: record.nfdAppId.toString(),
    ownerAddr: record.owner,
    ownerShort: abbreviateAddress(record.owner),
    statusActive: a.statusActive,
    statusLabel: a.statusLabel,
    liveNodeLabel: `${a.liveNodeCount.toString()} node${a.liveNodeCount === 1n ? '' : 's'}`,
    lastActiveLabel:
      a.lastActivityAt > 0n
        ? `active ${relativeFromNow(Number(a.lastActivityAt) * 1000)}`
        : 'active never',
    totalTokens: formatTokens(a.totalTokens),
    tokensInOut: `${formatTokens(a.totalInputTokens)} in · ${formatTokens(a.totalOutputTokens)} out`,
    tokensPerSec: formatTokensPerSec(a.tokensPerSecEwma),
    imagesLabel:
      a.totalOutputImages > 0n
        ? `${a.totalOutputImages.toLocaleString()} image${a.totalOutputImages === 1n ? '' : 's'}`
        : null,
    settlementRate: a.settlementRate,
    settledPop: settledPop.toString(),
    opened: a.ticketsOpened.toString(),
    totalRevenueGross: formatUsdc(a.totalRevenueGross),
    chart: toChartView(a.daily),
    settledRaw: a.ticketsSettled.toString(),
    lapsedSettled: a.ticketsLapsedSettled.toString(),
    inFlight: a.ticketsInFlight.toString(),
    refunded: {
      value: a.ticketsRefundedInactive.toString(),
      sub: formatUsdc(a.totalRefundedInactiveUsdc),
      tone: a.ticketsRefundedInactive > 0n ? 'warn' : 'default',
    },
    protested: {
      value: a.ticketsProtested.toString(),
      sub: formatUsdc(a.totalProtestedUsdc),
      tone: a.ticketsProtested > 0n ? 'warn' : 'default',
    },
    frozen: {
      value: a.ticketsFrozenDispute.toString(),
      sub: formatUsdc(a.totalFrozenDisputeUsdc),
      tone: a.ticketsFrozenDispute > 0n ? 'bad' : 'default',
    },
    meanLatency: formatLatencyMs(a.meanLatencyMs),
    // Name the FORMULA, not a sample count. The numerator accumulates only on
    // token-output settles, but settledPop counts every settle (see the caveat
    // on deriveOperatorAnalytics' meanLatencyMs), so "over N token settles"
    // would report a population the contract doesn't track — an image-primary
    // settle is inside N and contributed no TTFT. Spelling out the mismatched
    // pair is the honest rendering until the record carries a latencySamples
    // counter.
    meanLatencySub: `token TTFT ÷ ${settledPop.toString()} settles`,
    ewmaLatency: formatLatencyMs(a.ewmaLatencyMs),
    revenue24h: formatUsdc(a.revenue24h),
    revenue7d: formatUsdc(a.revenue7d),
    avgDaily7d: formatUsdc(a.avgDaily7d),
    revenue30d: formatUsdc(a.revenue30d),
    avgDaily30d: formatUsdc(a.avgDaily30d),
    bucketLabel: bucketContextLabel(a.bucketsLastDay),
    nodeRows: nodes?.map(({ nodeId, record }) => toNodeRowView(nodeId, record)),
  }
}

// How many model pills to show before collapsing. Operators advertising a deep
// catalog (20+ models) otherwise turn this row into the card's tallest block,
// pushing the performance stats below the fold. Showing the first slice plus a
// "+N more" toggle keeps the row to ~2 lines while staying one click from the
// full list.
const MODELS_COLLAPSE_AT = 8

function OperatorModelList({ models }: { models: ModelView[] }) {
  const [expanded, setExpanded] = useState(false)
  const overflow = models.length - MODELS_COLLAPSE_AT
  const collapsible = overflow > 0
  // When collapsed, render only the leading slice; the toggle reveals the rest
  // in place. When the list fits, there's nothing to collapse — show it all.
  const shown = collapsible && !expanded ? models.slice(0, MODELS_COLLAPSE_AT) : models

  return (
    <div
      className="flex flex-wrap items-center gap-2 px-6 pb-4 md:px-7"
      data-testid="analytics-operator-models"
    >
      <span className="mr-1 font-mono text-[10.5px] tracking-[0.18em] text-muted-foreground uppercase">
        Models
      </span>
      {shown.map((m) => (
        <span
          key={m.id}
          className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2.5 py-1 font-mono text-xs text-foreground"
        >
          <ModelFamilyGlyph modelId={m.id} size={13} className="text-muted-foreground" />
          {m.id}
        </span>
      ))}
      {collapsible ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          data-testid="analytics-operator-models-toggle"
          className="inline-flex items-center rounded-md border border-(--zs-line) px-2.5 py-1 font-mono text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {expanded ? 'Show fewer' : `+${overflow} more`}
        </button>
      ) : null}
    </div>
  )
}

function OperatorCard({
  view,
  operatorModels,
  nodeModels,
}: {
  view: OperatorCardView
  operatorModels: ModelView[] | undefined
  nodeModels: Map<string, NodeModelsView>
}) {
  // The NFD query takes a bigint; rehydrate it from the view's decimal string
  // so the prop surface stays bigint-free.
  const nfdAppId = useMemo(() => BigInt(view.nfdAppId), [view.nfdAppId])
  const nfd = useOperatorNfd(nfdAppId, view.ownerAddr)

  const settledPct = view.settlementRate === null ? 0 : view.settlementRate * 100
  const settleColor =
    view.settlementRate === null
      ? 'var(--zs-accent)'
      : toneVar(settlementRateTone(view.settlementRate))

  return (
    <div
      data-testid="analytics-operator-card"
      data-operator-id={view.idLabel}
      className="overflow-hidden rounded-[18px] border border-(--zs-line) bg-card shadow-sm"
    >
      {/* header */}
      <div className="flex flex-wrap items-center gap-3 px-6 pt-5 pb-4 md:px-7">
        <OperatorNfdHoverCard nfd={nfd.data}>
          <OperatorAvatar nfd={nfd.data} size={44} />
        </OperatorNfdHoverCard>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-lg font-bold tracking-tight">Operator #{view.idLabel}</span>
          <NfdNameLink
            nfd={nfd.data}
            className="font-mono text-xs text-muted-foreground"
            testId="analytics-operator-nfd-name"
          />
          <span className="font-mono text-xs text-muted-foreground/70">{view.ownerShort}</span>
        </div>
        <div className="ml-auto flex items-center gap-3.5 whitespace-nowrap">
          <StatusPill active={view.statusActive}>{view.statusLabel}</StatusPill>
          <span className="font-mono text-xs text-muted-foreground">{view.liveNodeLabel}</span>
          <span className="font-mono text-xs text-muted-foreground" title="Last on-chain activity">
            · {view.lastActiveLabel}
          </span>
        </div>
      </div>

      {/* models */}
      {operatorModels && operatorModels.length > 0 ? (
        <OperatorModelList models={operatorModels} />
      ) : null}

      {/* headline band: tokens · settlement · lifetime gross (+ revenue sparkline) */}
      <div className="grid gap-px border-y border-(--zs-line) bg-(--zs-line) md:grid-cols-2 lg:grid-cols-[1fr_1fr_1.6fr]">
        <div className="bg-card px-6 py-4 md:px-7">
          <BandLabel>Tokens served</BandLabel>
          <div className="mt-2 mb-1.5 text-3xl leading-none font-bold tracking-tight text-(--zs-accent)">
            {view.totalTokens}
          </div>
          <div className="font-mono text-[11.5px] text-muted-foreground">{view.tokensInOut}</div>
          {/* Images are a separate output modality (outputUnits[Images], whole
              images not tokens), so they ride their own chip rather than being
              folded into the tokens-served headline above. */}
          <div className="mt-2.5 flex flex-wrap gap-2">
            <span className="inline-flex rounded-md bg-muted px-2.5 py-1 font-mono text-[11px] text-foreground">
              {view.tokensPerSec} decode
            </span>
            {view.imagesLabel ? (
              <span
                data-testid="analytics-operator-images"
                className="inline-flex rounded-md bg-muted px-2.5 py-1 font-mono text-[11px] text-foreground"
              >
                {view.imagesLabel}
              </span>
            ) : null}
          </div>
        </div>
        <div className="bg-card px-6 py-4 md:px-7">
          <BandLabel>Settlement rate</BandLabel>
          <div
            className="mt-2 mb-1.5 text-3xl leading-none font-bold tracking-tight"
            style={{ color: settleColor }}
          >
            {formatPercent(view.settlementRate)}
          </div>
          <div className="font-mono text-[11.5px] text-muted-foreground">
            {view.settledPop} settled · {view.opened} opened
          </div>
          <Meter pct={settledPct} color={settleColor} />
        </div>
        <div className="flex items-stretch gap-4 bg-card px-6 py-4 md:px-7">
          <div className="min-w-0 flex-1">
            <BandLabel>Lifetime gross</BandLabel>
            <div className="mt-2 text-3xl leading-none font-bold tracking-tight">
              {view.totalRevenueGross}
            </div>
          </div>
          <Sparkline chart={view.chart} />
        </div>
      </div>

      {/* detail metrics — four stacked hairline modules, each sized to its own
          cell count so every row fills completely (no stranded empty cells). The
          old layout paired uneven groups in a md:grid-cols-2 wrapper, leaving a
          full empty MiniStat row under each short group — the dead rectangles.
          Reliability/Revenue are 4-up; Outcomes/Latency are 3-up across the full
          card width, so their three wide cells fill the row with no gaps. */}
      <div className="flex flex-col gap-3 px-6 pt-5 md:px-7">
        <HairlineGrid cols={4}>
          <GridGroupLabel>Reliability · lifetime</GridGroupLabel>
          <MiniStat label="Opened" value={view.opened} />
          <MiniStat label="Settled" value={view.settledRaw} />
          <MiniStat label="Lapsed-settled" value={view.lapsedSettled} />
          <MiniStat label="In-flight (est.)" value={view.inFlight} />
        </HairlineGrid>

        <HairlineGrid cols={3}>
          <GridGroupLabel>Non-happy outcomes</GridGroupLabel>
          <MiniStat
            label="Refunded"
            value={view.refunded.value}
            sub={view.refunded.sub}
            tone={view.refunded.tone}
          />
          <MiniStat
            label="Protested"
            value={view.protested.value}
            sub={view.protested.sub}
            tone={view.protested.tone}
          />
          <MiniStat
            label="Frozen"
            value={view.frozen.value}
            sub={view.frozen.sub}
            tone={view.frozen.tone}
          />
        </HairlineGrid>

        <HairlineGrid cols={3}>
          <GridGroupLabel>Latency &amp; throughput</GridGroupLabel>
          <MiniStat label="Mean TTFT" value={view.meanLatency} sub={view.meanLatencySub} />
          <MiniStat label="Recent TTFT" value={view.ewmaLatency} sub="decay-weighted · routes" />
          <MiniStat label="Decode speed" value={view.tokensPerSec} sub="sustained" />
        </HairlineGrid>

        <HairlineGrid cols={4}>
          {/* The on-chain ring is day-granular, so "Last 24h" is the current UTC
              calendar bucket, not a rolling 24 hours — yesterday's revenue drops
              off at UTC midnight. Say so, and name the last day the contract
              actually wrote, so a $0.00 today isn't read as a dead operator. */}
          <GridGroupLabel>Revenue detail · {view.bucketLabel}</GridGroupLabel>
          <MiniStat label="Last 24h" value={view.revenue24h} sub="today (UTC)" />
          <MiniStat label="Last 7d" value={view.revenue7d} sub={`${view.avgDaily7d} / day`} />
          <MiniStat label="Last 30d" value={view.revenue30d} sub={`${view.avgDaily30d} / day`} />
          <MiniStat label="Lifetime" value={view.totalRevenueGross} />
        </HairlineGrid>
      </div>

      {/* nodes button → modal */}
      {view.nodeRows && view.nodeRows.length > 0 ? (
        <div className="px-6 pt-5 pb-5 md:px-7">
          <NodesSection
            operatorIdLabel={view.idLabel}
            nodes={view.nodeRows}
            nodeModels={nodeModels}
          />
        </div>
      ) : null}
    </div>
  )
}

// Status pill — a pill border with a glowing accent dot for active operators /
// nodes, a muted dot otherwise.
function StatusPill({ active, children }: { active: boolean; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-(--zs-line) px-3 py-1 text-xs font-medium">
      <span
        className="size-1.5 rounded-full"
        style={{
          background: active ? 'var(--zs-accent)' : 'var(--muted-foreground)',
          boxShadow: active ? '0 0 8px var(--zs-glow)' : 'none',
        }}
      />
      {children}
    </span>
  )
}

function BandLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="font-mono text-[10.5px] tracking-[0.18em] text-muted-foreground uppercase">
      {children}
    </div>
  )
}

// A full-width group label that sits as the first (col-span-full) row *inside* a
// HairlineGrid, so the label and its cells read as one inset module sharing the
// same hairline seams — rather than a free-floating label above a detached grid.
// Replaces the old DetailLabel. Each detail group is its own HairlineGrid sized
// to its exact cell count, so rows always fill (no stranded empty cells).
function GridGroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="col-span-full bg-card px-3.5 pt-3 pb-1.5 font-mono text-[10.5px] tracking-[0.18em] text-muted-foreground uppercase">
      {children}
    </div>
  )
}

// Compact dim-accent revenue sparkline for the operator headline band — no
// axis or tooltip (that's the protocol HeroChart's job); just a 30-day shape.
// `label` names what the shape is. It defaults to the window ("Rev · 30d") for
// the operator headline band, where the sparkline sits next to a lifetime
// figure; the node revenue strip overrides it, since a "Rev · 30d" caption
// there would sit directly beside a cell already labeled exactly that.
function Sparkline({ chart, label = 'Rev · 30d' }: { chart: ChartView; label?: string }) {
  if (chart.empty) return null
  return (
    <div className="hidden min-w-37 flex-1 flex-col justify-end sm:flex">
      <div className="mb-1.5 text-right font-mono text-[9.5px] tracking-[0.14em] text-muted-foreground uppercase">
        {label}
      </div>
      <div className="flex h-16 items-end gap-0.5">
        {chart.bars.map((d) => {
          const pct = d.frac > 0 ? Math.max(d.frac * 100, 3) : 1
          return (
            <div
              key={d.day}
              className="min-h-0.5 flex-1 rounded-t bg-(--zs-accent-soft)/45"
              style={{ height: `${pct}%` }}
              title={`${d.dayLabel} — ${d.usdcLabel}`}
            />
          )
        })}
      </div>
    </div>
  )
}

// ─────────────────────────────── Nodes (modal) ──────────────────────────────

// Per-node metrics open in a modal rather than expanding inline: an operator
// with several nodes used to push the rest of the page far down the viewport.
// The trigger keeps the same compact look (and `analytics-nodes-trigger`
// testid); the rows live in a scrollable Dialog so the page height is stable.
function NodesSection({
  operatorIdLabel,
  nodes,
  nodeModels,
}: {
  operatorIdLabel: string
  nodes: NodeRowView[]
  nodeModels: Map<string, NodeModelsView>
}) {
  const nodeLabel = `${nodes.length} node${nodes.length === 1 ? '' : 's'}`
  return (
    <Dialog>
      <DialogTrigger
        data-testid="analytics-nodes-trigger"
        className="group/nodes flex w-full items-center gap-3 rounded-[14px] border border-(--zs-line) bg-muted px-4.5 py-3.5 text-left transition-[background,border-color] hover:border-(--zs-accent-soft)/40 hover:bg-accent"
      >
        <Server className="size-4.5 text-(--zs-accent)" aria-hidden />
        <span className="font-mono text-xs tracking-[0.12em] text-foreground uppercase">
          {nodeLabel}
        </span>
        <span className="ml-auto flex items-center gap-1.5 text-sm font-medium text-(--zs-accent-soft)">
          View per-node metrics
          <ChevronRight className="size-3.5" />
        </span>
      </DialogTrigger>
      <DialogContent className="max-h-[88vh] gap-5 overflow-y-auto rounded-3xl border-(--zs-line) bg-popover p-7 sm:max-w-230">
        <DialogHeader className="flex-row items-start gap-3.5 space-y-0">
          <div className="flex size-10 flex-none items-center justify-center rounded-[11px] bg-muted">
            <Server className="size-4.75 text-(--zs-accent)" aria-hidden />
          </div>
          <div>
            <DialogTitle className="text-xl font-bold tracking-tight">
              Operator #{operatorIdLabel} · {nodeLabel}
            </DialogTitle>
            <DialogDescription className="mt-1 text-sm">
              Per-node settlement, latency, throughput, and models.
            </DialogDescription>
          </div>
        </DialogHeader>
        <div className="flex flex-col gap-3.5">
          {nodes.map((view) => (
            <NodeRow
              key={view.nodeId}
              view={view}
              models={nodeModels.get(`${operatorIdLabel}/${view.nodeId}`)}
            />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

// Plain, serialization-safe view-model for a node row. Built once from the
// bigint-bearing on-chain record so NO bigint ever crosses into React props
// or state on this page — React 19's dev render-logger JSON.stringify's props
// on render, and a stray bigint there throws "Do not know how to serialize a
// BigInt" *synchronously inside the click event*, which aborts the collapsible
// toggle. Keeping the prop surface primitives-only side-steps that entirely.
interface NodeRowView {
  nodeId: string
  statusLabel: string
  statusActive: boolean
  baseUrl: string
  signingAddrShort: string
  signingAddr: string
  lastActiveLabel: string
  opened: string
  settlementRate: string
  settlementTone: StatTone
  meanLatency: string
  settledPop: string
  decodeSpeed: string
  tokensTotal: string
  tokensInOut: string
  // Produced-image volume — outputUnits[Images] on the node box. Rendered
  // unconditionally: this strip is a fixed-column grid, so hiding a zero would
  // strand a cell. (ui/'s node card uses flow-wrapped Stat grids and can afford
  // the `> 0` conditional it applies there — same data, different layout rule.)
  images: string
  revenue24h: string
  revenue7d: string
  avgDaily7d: string
  revenue30d: string
  avgDaily30d: string
  revenueTotal: string
  chart: ChartView
  // Non-happy outcomes + the secondary latency/in-flight figures. Their row is
  // rendered only when something actually went wrong (`hasOutcomes`), so a
  // healthy node keeps the modal short.
  hasOutcomes: boolean
  ewmaLatency: string
  inFlight: string
  refunded: OutcomeStatView
  protested: OutcomeStatView
  frozen: OutcomeStatView
}

function toNodeRowView(nodeId: bigint, record: NodeContractRecord): NodeRowView {
  const n = deriveNodeAnalytics(record)
  const settledPop = n.ticketsSettled + n.ticketsLapsedSettled
  return {
    nodeId: nodeId.toString(),
    statusLabel: n.statusLabel,
    statusActive: n.statusActive,
    baseUrl: n.baseUrl,
    signingAddrShort: abbreviateAddress(n.signingAddr),
    signingAddr: n.signingAddr,
    lastActiveLabel:
      n.lastActivityAt > 0n ? relativeFromNow(Number(n.lastActivityAt) * 1000) : 'never',
    opened: n.ticketsOpened.toString(),
    settlementRate: formatPercent(n.settlementRate),
    settlementTone: settlementRateTone(n.settlementRate),
    meanLatency: formatLatencyMs(n.meanLatencyMs),
    settledPop: settledPop.toString(),
    decodeSpeed: formatTokensPerSec(n.tokensPerSecEwma),
    tokensTotal: formatTokens(n.totalTokens),
    tokensInOut: `${formatTokens(n.totalInputTokens)} in · ${formatTokens(n.totalOutputTokens)} out`,
    images: n.totalOutputImages.toLocaleString(),
    revenue24h: formatUsdc(n.revenue24h),
    revenue7d: formatUsdc(n.revenue7d),
    avgDaily7d: formatUsdc(n.avgDaily7d),
    revenue30d: formatUsdc(n.revenue30d),
    avgDaily30d: formatUsdc(n.avgDaily30d),
    revenueTotal: formatUsdc(n.totalRevenueGross),
    chart: toChartView(n.daily),
    hasOutcomes:
      n.ticketsRefundedInactive > 0n || n.ticketsProtested > 0n || n.ticketsFrozenDispute > 0n,
    ewmaLatency: formatLatencyMs(n.ewmaLatencyMs),
    inFlight: n.ticketsInFlight.toString(),
    refunded: {
      value: n.ticketsRefundedInactive.toString(),
      sub: formatUsdc(n.totalRefundedInactiveUsdc),
      tone: n.ticketsRefundedInactive > 0n ? 'warn' : 'default',
    },
    protested: {
      value: n.ticketsProtested.toString(),
      sub: formatUsdc(n.totalProtestedUsdc),
      tone: n.ticketsProtested > 0n ? 'warn' : 'default',
    },
    frozen: {
      value: n.ticketsFrozenDispute.toString(),
      sub: formatUsdc(n.totalFrozenDisputeUsdc),
      tone: n.ticketsFrozenDispute > 0n ? 'bad' : 'default',
    },
  }
}

function NodeRow({ view: v, models }: { view: NodeRowView; models: NodeModelsView | undefined }) {
  const accent = v.statusActive ? 'var(--zs-accent)' : 'var(--muted-foreground)'
  return (
    <div
      data-testid="analytics-node-row"
      data-node-id={v.nodeId}
      className="flex overflow-hidden rounded-[14px] border border-(--zs-line) bg-card"
    >
      {/* Accent left-rail — the design's at-a-glance liveness cue. */}
      <div className="w-0.75 flex-none" style={{ background: accent }} />
      <div className="min-w-0 flex-1 px-5 py-4.5">
        <div className="mb-3.5 flex flex-wrap items-start gap-3">
          <span className="text-base font-bold">Node #{v.nodeId}</span>
          <StatusPill active={v.statusActive}>{v.statusLabel}</StatusPill>
          <span
            className="ml-auto font-mono text-[11.5px] text-muted-foreground"
            title="Last on-chain activity"
          >
            active {v.lastActiveLabel}
          </span>
          {/* identity line spans full width below */}
          <div className="flex basis-full flex-wrap items-center gap-x-2.5 gap-y-1">
            {v.baseUrl ? (
              <span
                className="truncate font-mono text-xs text-(--zs-accent-soft)"
                title={v.baseUrl}
              >
                {v.baseUrl}
              </span>
            ) : null}
            <span
              className="font-mono text-[11.5px] text-muted-foreground/70"
              title={v.signingAddr}
            >
              · {v.signingAddrShort}
            </span>
          </div>
        </div>

        {/* 6-cell hairline metric strip — service quality + output volume */}
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[11px] border border-(--zs-line) bg-(--zs-line) sm:grid-cols-3 lg:grid-cols-6">
          <NodeStat label="Settled" value={v.settledPop} sub={`${v.opened} opened`} />
          <NodeStat
            label="Rate"
            value={v.settlementRate}
            color={v.settlementRate === '—' ? undefined : toneVar(v.settlementTone)}
          />
          {/* Same mismatched numerator/denominator as the operator card's Mean
              TTFT — see toOperatorCardView's meanLatencySub. */}
          <NodeStat
            label="Mean TTFT"
            value={v.meanLatency}
            sub={`token TTFT ÷ ${v.settledPop} settles`}
          />
          <NodeStat label="Decode" value={v.decodeSpeed} />
          <NodeStat label="Tokens" value={v.tokensTotal} sub={v.tokensInOut} />
          <NodeStat label="Images" value={v.images} sub="Σ generated" />
        </div>

        {/* Revenue windows. The ring is day-granular, so "24h" is really today's
            UTC bucket — it reads $0.00 for a node whose last settle was
            yesterday, which is why the wider windows sit beside it rather than
            the 24h figure standing alone. */}
        <div
          data-testid="analytics-node-revenue"
          className="mt-3 flex items-stretch gap-4 rounded-[11px] border border-(--zs-line) bg-card px-1 py-1"
        >
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-px overflow-hidden rounded-[10px] bg-(--zs-line) sm:grid-cols-4">
            <NodeStat label="Rev · 24h" value={v.revenue24h} sub="today (UTC)" />
            <NodeStat label="Rev · 7d" value={v.revenue7d} sub={`${v.avgDaily7d} / day`} />
            <NodeStat label="Rev · 30d" value={v.revenue30d} sub={`${v.avgDaily30d} / day`} />
            <NodeStat label="Lifetime" value={v.revenueTotal} sub="Σ charged" />
          </div>
          <Sparkline chart={v.chart} label="Daily gross" />
        </div>

        {/* Outcome detail — only when a ticket actually went sideways. */}
        {v.hasOutcomes ? (
          <div
            data-testid="analytics-node-outcomes"
            className="mt-3 grid grid-cols-2 gap-px overflow-hidden rounded-[11px] border border-(--zs-line) bg-(--zs-line) sm:grid-cols-3 lg:grid-cols-5"
          >
            <NodeStat
              label="Refunded"
              value={v.refunded.value}
              sub={v.refunded.sub}
              color={toneVar(v.refunded.tone)}
            />
            <NodeStat
              label="Protested"
              value={v.protested.value}
              sub={v.protested.sub}
              color={toneVar(v.protested.tone)}
            />
            <NodeStat
              label="Frozen"
              value={v.frozen.value}
              sub={v.frozen.sub}
              color={toneVar(v.frozen.tone)}
            />
            <NodeStat label="In-flight (est.)" value={v.inFlight} sub="open or pending" />
            <NodeStat label="Recent TTFT" value={v.ewmaLatency} sub="decay-weighted · routes" />
          </div>
        ) : null}

        <NodeModels models={models} />
      </div>
    </div>
  )
}

// A cell inside the node card's 6-up metric strip — denser than MiniStat (the
// modal packs six across), with an optional tone color on the value.
function NodeStat({
  label,
  value,
  sub,
  color,
}: {
  label: string
  value: string
  sub?: string
  color?: string
}) {
  return (
    <div className="bg-card px-3.5 py-2.5">
      <div className="font-mono text-[9.5px] tracking-widest text-muted-foreground uppercase">
        {label}
      </div>
      <div
        className="mt-1 text-[17px] font-semibold tabular-nums"
        style={color ? { color } : undefined}
      >
        {value}
      </div>
      {sub ? <div className="mt-px font-mono text-[10px] text-muted-foreground">{sub}</div> : null}
    </div>
  )
}

// Per-node model list (names + declared rate + context + capability badges).
// Reachability-aware: a node the catalog couldn't reach, or that's still
// probing, says so rather than rendering an empty "Models" header.
function NodeModels({ models }: { models: NodeModelsView | undefined }) {
  // No catalog row matched this node yet (chain read landed before the probe
  // pass). Stay silent — the metrics above are still meaningful.
  if (!models) return null

  let note: string | null = null
  if (models.models.length === 0) {
    switch (models.reachability) {
      case 'staging':
        note = 'Staging node: its models aren’t checked unless you allow staging nodes in Settings.'
        break
      case 'probing':
        note = 'Probing models…'
        break
      case 'failing':
        note = 'Models unavailable — node unreachable.'
        break
      case 'no-relay':
        note = 'Models unavailable — no relay to probe through.'
        break
      case 'incompatible':
        note = 'Node advertises an incompatible protocol version.'
        break
      default:
        note = 'No models advertised.'
    }
  }

  if (note) {
    return (
      <div
        className="mt-3.5 rounded-[9px] bg-muted px-3.5 py-2.5 font-mono text-xs text-muted-foreground"
        data-testid="analytics-node-models"
      >
        {note}
      </div>
    )
  }

  return (
    <div className="mt-4" data-testid="analytics-node-models">
      {/* Column header — labels the right two columns once; units (/1M, ctx)
          live here so the rows stay clean and the values align as columns. */}
      <div className="flex border-b border-(--zs-line-2) pb-2 font-mono text-[9.5px] tracking-[0.14em] text-muted-foreground uppercase">
        <span className="flex-1">Models</span>
        <span className="w-42.5 text-right">Rate</span>
        <span className="w-22.5 text-right">Context</span>
      </div>
      {models.models.map((m) => (
        <div
          key={m.id}
          className="flex items-center border-b border-(--zs-line-2) py-2.5"
          data-testid="analytics-node-model"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <ModelFamilyGlyph modelId={m.id} size={15} className="shrink-0 text-muted-foreground" />
            <span className="truncate font-mono text-[13px]">{m.id}</span>
            {m.badges.map((b) => (
              <span
                key={b}
                className="rounded-[5px] bg-muted px-1.5 py-0.5 font-mono text-[9.5px] tracking-[0.08em] text-muted-foreground uppercase"
              >
                {b}
              </span>
            ))}
          </span>
          {/* Token and per-image rates stack: a model can serve both (chat plus
              an in-loop image tool), and an image-only model has no token rate
              at all — showing only the /1M figure would render it as "—". */}
          <span className="w-42.5 text-right font-mono text-[12.5px] text-muted-foreground">
            {m.rate ? <span className="block">{m.rate}</span> : null}
            {m.imageRate ? (
              <span className="block" data-testid="analytics-model-image-rate">
                {m.imageRate}
              </span>
            ) : null}
            {!m.rate && !m.imageRate ? '—' : null}
          </span>
          <span
            className="w-22.5 text-right font-mono text-[12.5px] text-muted-foreground"
            title="Context window"
          >
            {m.context ?? '—'}
          </span>
        </div>
      ))}
    </div>
  )
}

// ─────────────────────────────── Primitives ─────────────────────────────────

type StatTone = 'default' | 'good' | 'warn' | 'bad'

function settlementRateTone(rate: number | null): StatTone {
  if (rate === null) return 'default'
  if (rate >= 0.98) return 'good'
  if (rate >= 0.9) return 'warn'
  return 'bad'
}

// Tone → CSS color expression, for inline `style.color` (the design colors a
// few headline numbers / meters directly). `good`/`default` ride the brand
// accent and foreground; warn/bad use an amber and the theme destructive.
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

// A thin progress meter (settlement rate). Brand-accent fill by default; an
// explicit color overrides it (operator cards tint it by settlement tone).
function Meter({ pct, color = 'var(--zs-accent)' }: { pct: number; color?: string }) {
  const w = Math.max(0, Math.min(100, pct))
  return (
    <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-muted">
      <div
        className="h-full rounded-full"
        style={{
          width: `${w}%`,
          background:
            color === 'var(--zs-accent)'
              ? 'linear-gradient(90deg, oklch(from var(--zs-accent) calc(l - 0.05) c h), var(--zs-accent))'
              : color,
        }}
      />
    </div>
  )
}

// The design's signature stat grid: cells separated by 1px hairline gaps over a
// --zs-line backing, rounded + clipped so the seams read as a single inset
// module. `cols` sets the track count (the row count follows from children).
function HairlineGrid({ cols, children }: { cols: 2 | 3 | 4; children: React.ReactNode }) {
  const colClass =
    cols === 2
      ? 'grid-cols-2'
      : cols === 3
        ? 'grid-cols-3'
        : // 2-up on phones, 4-up at sm+ — mirrors the NodeRow strip idiom.
          'grid-cols-2 sm:grid-cols-4'
  return (
    <div
      className={cn(
        'grid gap-px overflow-hidden rounded-xl border border-(--zs-line) bg-(--zs-line)',
        colClass,
      )}
    >
      {children}
    </div>
  )
}

// A single cell inside a HairlineGrid: mono micro-label, a value, and an
// optional sub line. The value is plain foreground by default and only takes
// color via `tone` (a health signal — warn/bad), never as decoration: on this
// page cyan is reserved for the lead/hero numbers and liveness, matching the
// rest of the app, so arbitrary stats stay calm.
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
      {/* The sub line always reserves its row even when empty, so cells with a
          sub and cells without keep the same height — that's what lets two
          MiniStat grids (e.g. Network reach + Revenue · volume) line up
          instead of one sitting shorter than the other. */}
      <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground">{sub ?? ' '}</div>
    </div>
  )
}
