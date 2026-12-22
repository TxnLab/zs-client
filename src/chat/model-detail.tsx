import {
  AlertTriangle,
  Bone,
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  Code,
  CircleDashed,
  Cross,
  Eye,
  EyeOff,
  ExternalLink,
  Flame,
  HardDrive,
  ImagePlus,
  Info,
  type LucideIcon,
  Pencil,
  Shield,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Star,
  Wand,
  Wrench,
} from 'lucide-react'

import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import type { Reachability, UniqueModelRow } from '../operators/catalog'
import {
  DETAILS_EXPAND_DIGEST,
  deriveFunctionalCapabilities,
  fetchModelDeepDetails,
  type FunctionalCapability,
  type ZsBuiltinToolEntry,
  type ImageModePrice,
  type ModelInfo,
  modelDeepDetailsQueryKey,
  modelImagePricing,
  modelInfoOutputsImages,
  stripSourceScheme,
} from '../stream/operator-details'
import { OperatorNfdLabel } from '../operators/operator-nfd-label'
import { useProtocolFeeBps } from '../algorand/use-settlement-fee'
import { payerDeployment } from '../operators/discovery.ts'
import { idToNumber } from '../operators/selection-adapter.ts'
import {
  teeSealedToModelEnclaves,
  teeUpstreamAppraised,
  useTeeAttestation,
  useTeeAttestedForDisplay,
  type TeeAttestationState,
  type TeeBinding,
  type TeeNodeRef,
  type TeeUncheckedReason,
  phalaNodeInfoUrl,
  phalaTrustCenterUrl,
} from '../operators/tee-attestation.ts'
import { resolveRelayDecision } from '../operators/relay-decision.ts'
import { isWebSearchTool, useWebSearchEnabled } from '../stream/web-search-toggle'
import {
  type NodeSideEvidence,
  nodeSideEvidence,
  RETENTION_UNSTATED,
  type RetentionCopy,
  type RetentionTier,
  effectiveRetentionTier,
  retentionCopy,
  retentionNodeSide,
} from '../operators/retention.ts'
import {
  formatImageRate,
  formatRateBreakdown,
  formatRateCells,
  type RateBreakdown,
  type RateCells,
} from './cost-summary'
import { Button } from '@/components/ui/button'
import { DetailPopup, DetailPopupContent, DetailPopupTrigger } from '@/components/ui/detail-popup'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { ModelFamilyTile } from './model-family-icon'
import { TEE_ATTESTED_CHIP } from './tee-attested-chip'

// One model-detail body for the desktop flyout and the mobile drill-in, so the
// two can't drift. It is the only place the fee split is shown.

// An allowlist: tags are free-form operator text, and unknown ones are
// dropped rather than printed. `nsfw` is a classification, not a warning, so it
// gets a neutral chip.
const KNOWN_TAGS: Record<
  string,
  { label: string; warning?: boolean; icon?: LucideIcon; iconClassName?: string }
> = {
  nsfw: { label: 'Nsfw', icon: Flame },
  uncensored: { label: 'Uncensored', icon: ShieldOff },
  medical: { label: 'Medical', icon: Cross },
  'x-ray': { label: 'X-ray', icon: Bone },
  code: { label: 'Code', icon: Code },
}

// The tags automatic model selection ranks last (the SDK's
// compareUniqueModelRows). Each needs a KNOWN_TAGS chip, and both sides match
// case-insensitively;
// model-detail.test.tsx pins the two together.
export { SPECIALIST_TAGS, modelInfoIsSpecialist } from '@txnlab/zerosignal/catalog'

// Tags match case-insensitively.
function lowercasedTags(info: ModelInfo | null | undefined): string[] {
  return (info?.tags ?? []).map((raw) => raw.toLowerCase())
}

export interface CapabilityChip {
  key: string
  label: string
  warning: boolean
  // Optional leading glyph. Every capability chip and allowlisted tag now
  // declares one; the destructive `AlertTriangle` fallback in `CapabilityChips`
  // survives only as a guard for any future `warning` chip.
  icon?: LucideIcon
  // Per-chip icon sizing override; defaults to the shared `size-3`.
  iconClassName?: string
}

/** Capability + allowlisted-tag chip derivation — moved verbatim from
 *  the pre-redesign `ModelRow` badge stack so the detail surface and
 *  the old rows agree on semantics. `Generation`/`Edit` ride the
 *  dedicated-route factors; `Image tools` rides the in-loop tool
 *  factors (deliberately separate signals — see operator-details.ts). */
const FUNCTIONAL_CAPABILITY_ICONS: Record<FunctionalCapability['key'], LucideIcon> = {
  vision: Eye,
  generation: ImagePlus,
  edit: Pencil,
  'image-tools': Wand,
  reasoning: Brain,
  tools: Wrench,
}

export function deriveCapabilityChips(info: ModelInfo | null | undefined): CapabilityChip[] {
  // Functional capabilities share their semantics with the `<active_model>`
  // wire renderer via `deriveFunctionalCapabilities`; here we map each to its
  // glyph. Classification tags (below) are picker-side only and never reach
  // the wire renderer.
  const chips: CapabilityChip[] = deriveFunctionalCapabilities(info).map((cap) => ({
    key: cap.key,
    label: cap.label,
    warning: false,
    icon: FUNCTIONAL_CAPABILITY_ICONS[cap.key],
  }))
  // Allowlisted tags only, case-insensitive, de-duped, declared order kept.
  const seen = new Set<string>()
  for (const key of lowercasedTags(info)) {
    const def = KNOWN_TAGS[key]
    if (!def || seen.has(key)) continue
    seen.add(key)
    chips.push({
      key,
      label: def.label,
      warning: def.warning === true,
      icon: def.icon,
      iconClassName: def.iconClassName,
    })
  }
  return chips
}

export function CapabilityChips({ chips }: { chips: readonly CapabilityChip[] }) {
  if (chips.length === 0) return null
  return (
    <div data-testid="model-picker-detail-chips" className="flex flex-wrap gap-1">
      {chips.map((chip) => {
        // Custom tag glyph wins; warning chips without one keep the
        // destructive AlertTriangle they've always shown.
        const Icon = chip.icon ?? (chip.warning ? AlertTriangle : null)
        return (
          <span
            key={chip.key}
            data-testid="model-picker-detail-chip"
            data-chip={chip.key}
            className={cn(
              'inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px]',
              chip.warning
                ? 'bg-destructive/10 text-destructive'
                : 'bg-muted text-muted-foreground',
            )}
          >
            {Icon ? <Icon className={chip.iconClassName ?? 'size-3'} aria-hidden="true" /> : null}
            {chip.label}
          </span>
        )
      })}
    </div>
  )
}

export const REACH_LABEL: Record<Reachability, string> = {
  ok: 'reachable',
  probing: 'probing…',
  // The operator is online but speaks a wire-protocol major this build
  // can't interop with — SPEC.md §3c "Protocol version negotiation".
  // Distinct from 'probe failing' (transport / parse error) so users
  // see an actionable "upgrade required" rather than a transient
  // network-error message. `reachLabelFor` appends the advertised
  // version (e.g. "incompatible protocol (v9.0)") when the operator
  // surfaced one, so users can tell *which* major is mismatching.
  incompatible: 'incompatible protocol',
  failing: 'probe failing',
  // Privacy mode is on but no eligible relay operator could be found to
  // probe this one through (relay ≠ target, owner-key diversity, version-
  // compatible). Distinct from 'probe failing' so the user sees it's a
  // privacy-relay gap, not a dead operator. Only ever shows under
  // VITE_ZS_PRIVACY; transient at cold start.
  'no-relay': 'no relay (privacy)',
}

export function reachLabelFor(reachability: Reachability, protoVersion?: string): string {
  if (reachability === 'incompatible' && protoVersion) {
    return `${REACH_LABEL.incompatible} (v${protoVersion})`
  }
  return REACH_LABEL[reachability]
}

/** None of these tiers is unforgeable: the label says how much local
 *  computation backs the digest, not whether the operator is honest.
 *
 *  EVERY tier the node can emit needs a case here. An unlabelled tier falls
 *  through to `undefined`, which renders as no clause at all — i.e. the same
 *  chip a pre-feature node gets — so a node reporting a STRONG tier this switch
 *  hasn't heard of reads as weaker than one reporting `operator_pinned`, which
 *  is exactly backwards. That is what happened to `runtime_attested` when the
 *  node grew it. */
export function weightsTrustLabel(trust: string | undefined): string | undefined {
  switch (trust) {
    case 'node_supervised':
      return 'node-verified locally'
    case 'runtime_attested':
      // The node hashed nothing; the serving runtime reported the artifact it
      // loaded and vouched for its digest. "runtime-verified" rather than
      // "node-verified", and "when last checked" because the runtime attests
      // from an earlier hash plus file-metadata tracking, never a live re-hash.
      return 'runtime-verified when last checked'
    case 'operator_declared':
      return 'operator-declared file'
    case 'operator_pinned':
      return 'operator-declared pin, not locally verified'
    default:
      return undefined
  }
}

/** Orthogonal to the tier: the tier says how the digest was produced, this
 *  says whether the declared source repo publishes it.
 *
 *  Deliberately hedged wording on both verdicts. A match inherits the tier's
 *  weakness (an operator who can report a digest they don't serve can report
 *  one the registry publishes), and a mismatch is a flag for a human, not a
 *  fraud finding — a locally requantized copy mismatches honestly. */
export function weightsRegistryLabel(match: string | undefined): string | undefined {
  switch (match) {
    case 'matched':
      return 'matches its source repo'
    case 'mismatch':
      return 'not published by its source repo'
    default:
      return undefined
  }
}

/** The HuggingFace blob page prints the file's own SHA256, so it can settle
 *  whether the digest is that repo's artifact; the model card can't, which is
 *  why there is no fallback to it. Null unless the node gave both an `hf:`
 *  source and a matched path: a link that proves nothing is worse than none.
 *  The revision defaults to `main`, as the node's lookup does. */
export function huggingFaceBlobUrl(
  source: string | undefined,
  path: string | undefined,
): string | null {
  if (!source?.startsWith('hf:') || !path) return null
  const slug = stripSourceScheme(source)
  if (!slug) return null
  const at = source.indexOf('@')
  const revision = at >= 0 ? source.slice(at + 1) : ''
  const rev = revision.length > 0 ? revision : 'main'
  // Each path segment is encoded separately: the separators are structural, and
  // encoding them would produce a 404 on any artifact in a subdirectory.
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  return `https://huggingface.co/${slug}/blob/${encodeURIComponent(rev)}/${encoded}`
}

/** Rendering every tier in one muted grey made `operator_pinned`, a string
 *  checked against nothing, look like a node that hashed its own file.
 *
 *  - **Emerald only where a process hashed local bytes** (`node_supervised`,
 *    `runtime_attested`): "somebody actually looked", not a proof.
 *  - **Amber only for contradictions**, and it overrides the tier.
 *  - **`weights_registry_match` never moves the tone.** It is node-authored
 *    like the tier, so a self-reported `matched` turning green would reward the
 *    boldest claim (SPEC § 3c bars it from raising routing placement for the same reason). */
export function weightsToneFor(
  trust: string | undefined,
  alert: boolean,
): { Icon: LucideIcon; tone: string } {
  if (alert) return { Icon: AlertTriangle, tone: 'text-amber-700 dark:text-amber-300' }
  switch (trust) {
    case 'node_supervised':
    case 'runtime_attested':
      return { Icon: ShieldCheck, tone: 'text-emerald-700 dark:text-emerald-300' }
    case 'operator_declared':
      return { Icon: Shield, tone: 'text-muted-foreground' }
    case 'operator_pinned':
      // Deliberately NOT amber: a pin is unverified, not alarming, and spending
      // the alarm colour here would blunt it where a real contradiction needs it.
      // The struck shield carries the "nothing checked this" signal instead.
      return { Icon: ShieldOff, tone: 'text-muted-foreground' }
    default:
      return { Icon: Info, tone: 'text-muted-foreground' }
  }
}

/** Two independent axes, because the tiers are ordered by evidence, not
 *  privacy: one ramp would paint `no_upstream` (reaches no third party) worse
 *  than `upstream_confirmed` (reaches one).
 *
 *  - **The glyph is the destination**: `HardDrive` stays local, `EyeOff` leaves
 *    but isn't kept. So `tee_attested` and `no_upstream` differ only in colour,
 *    and that difference IS the TEE.
 *  - **The colour is the evidence**: emerald where a mechanism checks the
 *    claim every request, muted where it is only asserted.
 *  - **Never amber**: no peer corroborates a retention claim, so there is no
 *    contradiction to mark, and "unverified" isn't an alarm.
 *
 *  An absent tier can't reach here (the unstated chip isn't a `RetentionCopy`):
 *  either glyph would claim a destination nobody described. */
export function retentionToneFor(copy: RetentionCopy): {
  Icon: LucideIcon
  glyph: string
  tone: string
} {
  const Icon = copy.staysLocal ? HardDrive : EyeOff
  return {
    Icon,
    // Derived from the RESOLVED component, never from `copy.staysLocal` again.
    // A marker computed independently at the call site pins only the predicate,
    // leaving the icon actually on screen observed by nobody — the two ternaries
    // could then be inverted against each other, rendering "never leaves the
    // box" for the tiers that ship the prompt to a third party, with every test
    // green.
    glyph: Icon === HardDrive ? 'local' : 'leaves',
    tone: copy.mechanismBacked ? 'text-emerald-700 dark:text-emerald-300' : 'text-muted-foreground',
  }
}

/** Human-readable label for a `weightsUnverifiableReason` enum. Until this
 *  existed the raw snake_case enum was the only thing the UI could show, which
 *  is why the unverifiable state was never worth rendering.
 *
 *  Keep exhaustive against `config.WeightsReason*` on the node. An unknown
 *  reason returns undefined and the caller states the bare verdict — correct
 *  for a node newer than this client, and never a raw enum on screen. */
export function weightsReasonLabel(reason: string | undefined): string | undefined {
  switch (reason) {
    case 'no_local_weights':
      return 'no local weights to hash'
    case 'runtime_unverified':
      return "the serving runtime won't vouch for its own artifact"
    case 'split_weights':
      return 'multi-part weight set, no single-file digest'
    case 'image_model':
      return 'image model — its identity is a workflow, not a weights file'
    case 'hash_failed':
      return 'hashing the declared file failed'
    default:
      return undefined
  }
}

/** Caution only for a reachable operator in a real mismatch: a stale digest
 *  from an unreachable one was left out of the consensus, so it is never
 *  flagged. `trust` and `registryMatch` arrive only with the drill-in fetch. */
export type OperatorWeightsChip =
  | {
      kind: 'digest'
      short: string
      full: string
      caution: boolean
      trust?: string
      registryMatch?: string
      /** Registry page for the artifact that matched, or null. */
      href?: string | null
      /** The operator's own runtime reported loading a different artifact than
       *  they declared, so `full` is the runtime's value. Surfaced separately
       *  from `caution` because it is a *self*-contradiction rather than a
       *  disagreement with peers, and it is the one signal a digest copied off
       *  a public registry page cannot suppress. */
      conflict: boolean
    }
  | { kind: 'unverifiable'; reason?: string }
  | null

export function deriveOperatorWeightsChip(
  info: ModelInfo | null | undefined,
  rowWeightsMismatch: boolean,
  isOk: boolean,
): OperatorWeightsChip {
  const digest = info?.weightsDigest
  if (digest) {
    return {
      kind: 'digest',
      short: digest.replace(/^sha256:/, '').slice(0, 8),
      full: digest,
      caution: rowWeightsMismatch && isOk,
      trust: info?.weightsDigestTrust,
      registryMatch: info?.weightsRegistryMatch,
      conflict: info?.weightsDeclarationConflict === true,
      // Where a reader can go verify the claim themselves. Null unless the node
      // reported BOTH a matched artifact path and an `hf:` source to hang it on.
      href: huggingFaceBlobUrl(info?.source, info?.weightsRegistryPath),
    }
  }
  if (info?.weightsUnverifiable) {
    return { kind: 'unverifiable', reason: info.weightsUnverifiableReason }
  }
  return null
}

// Picker-wide payer-net rate formatters. Resolve `protocolFeeBps` from
// the escrow globals (address-independent); it feeds the shared
// `computeRateSplit` identity so the row cells and the fee table land
// on the same basis as the per-turn settled meter. React Query dedupes
// the read across rows.
export function useRateCellsFormatter(): (
  inputUsd: number | undefined,
  outputUsd: number | undefined,
  minChargeMicroUsdc?: number,
) => RateCells | null {
  const { feeBps } = useProtocolFeeBps()
  return (inputUsd, outputUsd, minChargeMicroUsdc) =>
    formatRateCells({
      inputUsd,
      outputUsd,
      feeBps,
      minChargeMicroUsdc,
    })
}

export function useRateBreakdownFormatter(): (
  inputUsd: number | undefined,
  outputUsd: number | undefined,
  cacheReadUsd?: number,
  minChargeMicroUsdc?: number,
  longContext?: {
    thresholdTokens?: number
    inputUsd?: number
    outputUsd?: number
    cacheReadUsd?: number
  },
) => RateBreakdown | null {
  const { feeBps } = useProtocolFeeBps()
  return (inputUsd, outputUsd, cacheReadUsd, minChargeMicroUsdc, longContext) =>
    formatRateBreakdown({
      inputUsd,
      outputUsd,
      feeBps,
      cacheReadUsd,
      minChargeMicroUsdc,
      longContextThresholdTokens: longContext?.thresholdTokens,
      longContextInputUsd: longContext?.inputUsd,
      longContextOutputUsd: longContext?.outputUsd,
      longContextCacheReadUsd: longContext?.cacheReadUsd,
    })
}

/** Payer-net per-image price formatter — the image-route analog of
 *  `useRateCellsFormatter`, sharing the same `feeBps` so the image-pricing
 *  table grosses up on the identical basis as the token fee table's "You
 *  pay" row. */
export function useImageRateFormatter(): (microUsdc: number | null | undefined) => string {
  const { feeBps } = useProtocolFeeBps()
  return (microUsdc) => formatImageRate({ microUsdc, feeBps })
}

/** An image model's token rates are always `$0.00` on the wire and would read
 *  as free, so its row shows the per-image price instead. */
export function useImageRowRateFormatter(): (
  info: ModelInfo | null | undefined,
) => ImageRowRate | null {
  const formatImage = useImageRateFormatter()
  return (info) => {
    const pricing = modelImagePricing(info ?? null)
    const mode = pricing.generate ?? pricing.edit
    if (!mode) return null
    return { label: formatImageMode(mode, formatImage), free: mode.free }
  }
}

export interface ImageRowRate {
  label: string
  free: boolean
}

/** Row-edge counterpart to `RateCellsLine` for image-output models: a single
 *  per-image figure. A deliberately-free route renders bare `free` — the
 *  "/ image" unit would read as a price. */
export function ImageRateLine({
  price,
  testId,
  className,
}: {
  price: ImageRowRate
  testId?: string
  className?: string
}) {
  return (
    <span
      data-testid={testId}
      className={cn('font-mono whitespace-nowrap tabular-nums text-muted-foreground', className)}
    >
      {price.label}
      {price.free ? null : <span className="opacity-65"> / image</span>}
    </span>
  )
}

/** Compact `$0.55 · $5.50 /1M` rate cells (row right edge + per-
 *  operator entries). Unit at reduced opacity. */
export function RateCellsLine({
  cells,
  testId,
  className,
}: {
  cells: RateCells | null
  testId?: string
  className?: string
}) {
  if (cells === null) {
    return (
      <span data-testid={testId} className={cn('font-mono text-muted-foreground', className)}>
        rate not declared
      </span>
    )
  }
  if (cells.free) {
    return <FreeBadge testId={testId} />
  }
  return (
    <span
      data-testid={testId}
      className={cn('font-mono whitespace-nowrap tabular-nums text-muted-foreground', className)}
    >
      {cells.in} · {cells.out}
      <span className="opacity-65"> {cells.unit}</span>
    </span>
  )
}

/** A `FREE` pill for a truly-free route (both token rates $0, no minimum
 *  charge — see `formatRateCells`). Replaces the `$0.00 · $0.00 /1M` cells,
 *  which read as a suspiciously precise price rather than "costs nothing". Wears
 *  the primary accent — the same `bg-primary/12 text-primary` as the Auto tile,
 *  so both theme-adapt to light/dark without per-scheme overrides. */
export function FreeBadge({ testId, className }: { testId?: string; className?: string }) {
  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex shrink-0 items-center rounded bg-[color-mix(in_oklch,var(--zs-accent)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none tracking-wide text-(--zs-accent)',
        className,
      )}
    >
      Free
    </span>
  )
}

/** 3-cell etched spec grid: Context / Max output / Operators. */
function SpecGrid({ info, operatorCount }: { info: ModelInfo | null; operatorCount: number }) {
  const cells: Array<{ key: string; value: string; label: string }> = [
    {
      key: 'context',
      value: typeof info?.contextWindow === 'number' ? formatNumber(info.contextWindow) : '—',
      label: 'Context',
    },
    {
      key: 'max-output',
      value: typeof info?.maxOutputTokens === 'number' ? formatNumber(info.maxOutputTokens) : '—',
      label: 'Max output',
    },
    {
      key: 'operators',
      value: String(operatorCount),
      label: operatorCount === 1 ? 'Operator' : 'Operators',
    },
  ]
  return (
    <div
      data-testid="model-picker-detail-specs"
      className="grid grid-cols-3 gap-px overflow-hidden rounded-lg border border-foreground/10 bg-foreground/10"
    >
      {cells.map((cell) => (
        <div key={cell.key} className="flex flex-col gap-0.5 bg-popover px-2.5 py-2">
          <span
            data-testid={`model-picker-detail-spec-${cell.key}`}
            className="font-mono text-[13px] tabular-nums text-foreground"
          >
            {cell.value}
          </span>
          <span className="text-[11px] text-muted-foreground">{cell.label}</span>
        </div>
      ))}
    </div>
  )
}

/** The operator/protocol fee split table — the sole disclosure surface
 *  for the additive-fee breakdown after the row tooltip's retirement.
 *  Degrades to header + "You pay" when fee context hasn't resolved. */
function FeeTable({ breakdown }: { breakdown: RateBreakdown | null }) {
  if (breakdown === null) {
    return (
      <div
        data-testid="model-picker-fee-table"
        data-state="undeclared"
        className="rounded-lg border border-foreground/10 px-2.5 py-2 font-mono text-xs text-muted-foreground"
      >
        rate not declared
      </div>
    )
  }
  // A truly-free route has nothing to break down — an all-$0 operator/protocol/
  // net grid reads as a price. Show the badge and say plainly what "free" means.
  if (breakdown.free) {
    return (
      <div
        data-testid="model-picker-fee-table"
        data-state="free"
        className="flex items-center gap-2 rounded-lg border border-foreground/10 px-2.5 py-2 text-xs text-muted-foreground"
      >
        <FreeBadge testId="model-picker-fee-free" />
        <span>No token charges — no minimum, no protocol fee.</span>
      </div>
    )
  }
  // Fixed-width value columns: each row is its own grid, so `auto`
  // columns would size independently per row and the header would
  // drift out of line with the data. 5.5rem fits both the widest whole-
  // dollar cell (`+$27.50`) and the trimmed sub-cent cells that appear
  // for cheap models (`+$0.00145`) — the parent is `overflow-hidden`, so
  // an under-sized column would clip these rather than wrap.
  const row = 'grid grid-cols-[1fr_5.5rem_5.5rem] items-center px-2.5 py-1.5'
  return (
    <div
      data-testid="model-picker-fee-table"
      className="divide-y divide-foreground/10 overflow-hidden rounded-lg border border-foreground/10 font-mono text-xs tabular-nums"
    >
      <div className={cn(row, 'text-[11px] text-muted-foreground')}>
        <span />
        <span className="text-right">IN {breakdown.unit}</span>
        <span className="text-right">OUT {breakdown.unit}</span>
      </div>
      {breakdown.split ? (
        <>
          <div className={cn(row, 'text-muted-foreground')}>
            <span>Operator</span>
            <span className="text-right">{breakdown.split.baseIn}</span>
            <span className="text-right">{breakdown.split.baseOut}</span>
          </div>
          <div className={cn(row, 'text-muted-foreground')}>
            <span>Protocol {breakdown.split.feePctLabel}</span>
            <span className="text-right">{breakdown.split.feeIn}</span>
            <span className="text-right">{breakdown.split.feeOut}</span>
          </div>
        </>
      ) : null}
      <div className={cn(row, 'bg-primary/7 font-medium text-foreground')}>
        <span>You pay</span>
        <span data-testid="model-picker-fee-net-in" className="text-right">
          {breakdown.netIn}
        </span>
        <span data-testid="model-picker-fee-net-out" className="text-right">
          {breakdown.netOut}
        </span>
      </div>
      {breakdown.cacheIn !== undefined ? (
        // Cache-read discount: input-only (cached reads have no output analog),
        // so the OUT cell is a dash. Shown on the same payer-net basis as the
        // "You pay" IN figure. Only rendered when the operator advertises a
        // discount (details cache_read_rate_usd_per_1m).
        <div className={cn(row, 'text-muted-foreground')}>
          <span>Cached input</span>
          <span data-testid="model-picker-fee-cache-in" className="text-right">
            {breakdown.cacheIn}
          </span>
          <span className="text-right opacity-40">—</span>
        </div>
      ) : null}
      {breakdown.longContext !== undefined ? (
        // Long-context (surcharge) tier: once a prompt's input reaches the
        // threshold, the WHOLE request bills at these higher rates (input, cached,
        // and output). Shown on the same payer-net basis as "You pay".
        <>
          <div className={cn(row, 'text-muted-foreground')}>
            <span>Above {formatNumber(breakdown.longContext.thresholdTokens)}</span>
            <span data-testid="model-picker-fee-longctx-in" className="text-right">
              {breakdown.longContext.netIn}
            </span>
            <span data-testid="model-picker-fee-longctx-out" className="text-right">
              {breakdown.longContext.netOut}
            </span>
          </div>
          {/* The cached-input rate steps up with the tier too. Without this row a
              reader pairs the base "Cached input" figure with the surcharged
              in/out above it and under-reads the long-context price — the base
              discount does NOT carry into the high tier. Rendered whenever the
              tier row is (an absent high cache rate means no high-tier discount,
              which formatLongContext leaves undefined, so the cell falls back to
              the tier's own input rate rather than silently reading as the base
              discount). */}
          <div className={cn(row, 'text-muted-foreground')}>
            <span className="pl-3">Cached input</span>
            <span data-testid="model-picker-fee-longctx-cache-in" className="text-right">
              {breakdown.longContext.cacheIn ?? breakdown.longContext.netIn}
            </span>
            <span className="text-right opacity-40">—</span>
          </div>
        </>
      ) : null}
    </div>
  )
}

/** Per-image price string for one resolved mode: `free`, a single `$X`, or a
 *  condensed `$base–$max` range (in-loop tool whose operator raised its
 *  size/quality cap above 1024² standard). */
function formatImageMode(mode: ImageModePrice, formatImage: (m: number) => string): string {
  if (mode.free) return 'free'
  const base = formatImage(mode.baseMicroUsdc)
  if (mode.maxMicroUsdc > mode.baseMicroUsdc) return `${base}–${formatImage(mode.maxMicroUsdc)}`
  return base
}

/** Generation and edit stay separate rather than collapsing to one max. Each
 *  figure is grossed to payer-net on the token fee table's basis. */
function ImagePricingTable({ info }: { info: ModelInfo | null }) {
  const formatImage = useImageRateFormatter()
  const pricing = modelImagePricing(info)
  const modes: Array<{ key: string; label: string; icon: LucideIcon; mode: ImageModePrice }> = []
  if (pricing.generate) {
    modes.push({ key: 'generate', label: 'Generate', icon: Sparkles, mode: pricing.generate })
  }
  if (pricing.edit) modes.push({ key: 'edit', label: 'Edit', icon: Pencil, mode: pricing.edit })

  if (modes.length === 0) {
    // The tab exists because a *sibling* operator offers image tools, but this
    // one declares none — keep the card height stable with a quiet placeholder
    // rather than an empty box.
    return (
      <div
        data-testid="model-picker-image-pricing"
        data-state="none"
        className="rounded-lg border border-foreground/10 px-2.5 py-2 font-mono text-xs text-muted-foreground"
      >
        no image pricing for this operator
      </div>
    )
  }

  const row = 'grid grid-cols-[1fr_auto] items-center gap-2 px-2.5 py-1.5'
  return (
    <div
      data-testid="model-picker-image-pricing"
      className="divide-y divide-foreground/10 overflow-hidden rounded-lg border border-foreground/10 font-mono text-xs tabular-nums"
    >
      {modes.map((m) => (
        <div key={m.key} data-image-mode={m.key} className={cn(row, 'text-foreground')}>
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <m.icon className="size-3.5 shrink-0" aria-hidden="true" />
            {m.label}
          </span>
          <span data-testid={`model-picker-image-price-${m.key}`} className="text-right">
            {formatImageMode(m.mode, formatImage)}
            {/* A free route reads as a price with the unit attached. */}
            {m.mode.free ? null : <span className="opacity-65"> / image</span>}
          </span>
        </div>
      ))}
    </div>
  )
}

// Deep-details values are computed once at node startup (see
// node/internal/server/weights.go), so they change only across a node
// restart — a much longer staleTime than the 60s hot-list heartbeat is
// appropriate; it avoids re-issuing the drill-in fetch every time a user
// re-opens the same model's detail panel within a session.
const DEEP_DETAILS_STALE_MS = 10 * 60 * 1000

export interface DeepWeights {
  /** The drill-in response, or null before it lands / when it failed. */
  info: ModelInfo | null
  /** A request is in flight right now. Deliberately `isFetching`, NOT
   *  `isPending`: a DISABLED query (an unreachable operator) sits in
   *  status 'pending' forever, so `isPending` would report a fetch that will
   *  never happen. The consumer uses this only to tell "still checking" apart
   *  from "this node reported no provenance", which are otherwise identical on
   *  screen — a bare digest with no clause. */
  pending: boolean
}

/** One fetch per serving operator while the panel is open, not per poll.
 *  Advisory and fail-open per operator. Under privacy it tries one relay hop and
 *  no rotation: a miss only costs enrichment, not a reachability verdict.
 *  'no-relay' skips the fetch rather than connect directly. */
export function useDeepWeightsDigest(row: UniqueModelRow): Map<string, DeepWeights> {
  const queries = useQueries({
    queries: row.servingOperators.map((s) => ({
      queryKey: modelDeepDetailsQueryKey(s.operator.baseUrl, s.modelId, [DETAILS_EXPAND_DIGEST]),
      queryFn: async () => {
        const op = idToNumber(s.operator.id)
        const node = idToNumber(s.operator.nodeId)
        // Not caught: a null here would stay cached as this node's answer.
        const deployment = await payerDeployment()
        const decision = resolveRelayDecision({ operatorId: op, nodeId: node })
        if (decision.mode === 'no-relay') return null
        const hop = decision.mode === 'relay' ? decision.hop : null
        return fetchModelDeepDetails(
          s.operator.baseUrl,
          { op, node, signingKey: s.operator.signingPubKey, deployment },
          s.modelId,
          [DETAILS_EXPAND_DIGEST],
          undefined,
          hop,
        )
      },
      // Only reachable operators are worth drilling into.
      enabled: s.reachability === 'ok',
      staleTime: DEEP_DETAILS_STALE_MS,
    })),
  })
  const map = new Map<string, DeepWeights>()
  row.servingOperators.forEach((s, i) => {
    map.set(String(s.operator.id), {
      info: queries[i]?.data ?? null,
      pending: queries[i]?.isFetching ?? false,
    })
  })
  return map
}

type ServingOperator = UniqueModelRow['servingOperators'][number]

/** An operator's user-facing label — NFD avatar + profile-linked NFD name,
 *  falling back to the abbreviated owner address (see OperatorNfdLabel). A
 *  component so each call site owns its hook; the pager only ever renders the
 *  viewed (and selected) operator, so this stays a bounded number of hooks.
 *  Local only to pin this surface's test id to the shared label. */
function OperatorLabel({
  operator,
  className,
}: {
  operator: ServingOperator['operator']
  className?: string
}) {
  return (
    <OperatorNfdLabel
      operator={operator}
      className={className}
      testId="model-picker-detail-operator-name"
    />
  )
}

/** Emerald when the operator is reachable, amber otherwise — the 6px status
 *  dot shown beside the operator label in both the identity line and pager. */
function StatusDot({ ok }: { ok: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn('size-1.5 shrink-0 rounded-full', ok ? 'bg-emerald-400' : 'bg-amber-400')}
    />
  )
}

/** Rendered in both operator branches (a pager-only chip showed nothing for a
 *  single-operator model, the case `runtime_attested` exists for), and every
 *  signal is additive text: a `title` collapsed four tiers, a registry verdict
 *  and a runtime contradiction into one hover string.
 *
 *  Advisory in the sense that matters — none of it gates admission or price —
 *  though a digest contradicting the peer consensus does cost the operator
 *  placement in dispatch (operators/weights-trust.ts). */
function OperatorWeightsSummary({
  chip,
  pending,
}: {
  chip: OperatorWeightsChip
  pending: boolean
}) {
  if (!chip) return null

  // Shared with the capability chips beside it (h-5 rounded-full px-2 text-[11px]),
  // so the weights verdict reads as one more attribute of the model rather than
  // a separate widget.
  //
  // `shrink-0 whitespace-nowrap` because every label here is a single unbreakable
  // word: a flex line short of room compresses the pill below its text instead of
  // wrapping, and the word then spills out of its own rounded background.
  const pill =
    'inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px]'

  if (chip.kind === 'unverifiable') {
    const reason = weightsReasonLabel(chip.reason)
    return (
      <DetailPopup>
        <DetailPopupTrigger>
          <span
            data-testid="model-picker-detail-operator-unverifiable"
            className={cn(pill, 'cursor-help bg-muted text-muted-foreground')}
          >
            <ShieldOff className="size-3 shrink-0" aria-hidden="true" />
            unverifiable
          </span>
        </DetailPopupTrigger>
        <DetailPopupContent
          data-testid="model-picker-detail-operator-unverifiable-detail"
          side="bottom"
          align="start"
          className="w-72 text-xs"
        >
          No weights digest for this model{reason ? ` — ${reason}` : ''}.
        </DetailPopupContent>
      </DetailPopup>
    )
  }

  // Tier first, registry verdict second: "how was this digest produced", then
  // "does an independent party corroborate it". Either may be absent (an older
  // node, an unchecked lookup, or the drill-in not landed yet), so they are
  // joined by what is actually present rather than positionally.
  const clauses = [weightsTrustLabel(chip.trust), weightsRegistryLabel(chip.registryMatch)].filter(
    (c) => c !== undefined,
  )
  // The two contradictions are DIFFERENT claims and both are stated. `caution`
  // is "your peers disagree with this operator"; `conflict` is "this operator's
  // own runtime disagrees with them", which no copied digest can suppress.
  const alerts = [
    chip.caution ? 'Operators serving this model disagree on these weights.' : undefined,
    chip.conflict
      ? "This operator's own runtime reports loading a different artifact than they declared."
      : undefined,
  ].filter((a) => a !== undefined)
  const flagged = alerts.length > 0
  const { Icon, tone } = weightsToneFor(chip.trust, flagged)

  // A bare hash with no clause is ambiguous — the digest rides the lean catalog
  // list while the tier and registry verdict need the per-operator
  // `?expand=digest` drill-in, so "still fetching" and "this node never answered
  // that question" look identical. Say which, or the operator-facing question
  // "is my node not reporting it, or is the UI not showing it?" has no answer.
  const provenance =
    clauses.length > 0
      ? `${clauses.join(' · ')}.`
      : pending
        ? 'Checking provenance…'
        : 'This node reported no provenance for the digest.'

  const body = (
    <>
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      <span className="font-mono">{chip.short}</span>
    </>
  )
  const surface = cn(
    pill,
    flagged ? 'bg-amber-400/15' : tone.includes('emerald') ? 'bg-emerald-500/10' : 'bg-muted',
    tone,
  )
  const testProps = {
    'data-testid': 'model-picker-detail-operator-digest',
    'data-caution': flagged ? 'true' : 'false',
    'data-tone': flagged ? 'alert' : (chip.trust ?? 'unknown'),
  }

  // A HoverCard rather than a Tooltip: this content is structured (a wrapping
  // hash, several clauses, a caveat) and its trigger may be a link, which is
  // exactly what HoverCard is for — and it is the popup primitive this codebase
  // can drive in tests, so the evidence stays assertable instead of drifting
  // back into an unreadable `title`.
  return (
    <HoverCard openDelay={120} closeDelay={80}>
      <HoverCardTrigger asChild>
        {/* A link ONLY when the node named the matched artifact. Anything else
            would be a link to a page that can't settle the claim. */}
        {chip.href ? (
          <a
            {...testProps}
            href={chip.href}
            target="_blank"
            rel="noreferrer noopener"
            onClick={(e) => e.stopPropagation()}
            className={cn(surface, 'hover:underline')}
          >
            {body}
            <ExternalLink className="size-2.5 shrink-0 opacity-70" aria-hidden="true" />
          </a>
        ) : (
          <span {...testProps} className={cn(surface, 'cursor-help')}>
            {body}
          </span>
        )}
      </HoverCardTrigger>
      {/* Anchored below-left rather than centered above: the badge sits near the
          top of a dense panel, and a centered top-side popup left the card. */}
      <HoverCardContent
        data-testid="model-picker-detail-operator-digest-detail"
        side="bottom"
        align="start"
        className="w-72 space-y-1.5 text-xs"
      >
        <span className="block font-mono text-[10px] break-all opacity-80">{chip.full}</span>
        <span className="block">{provenance}</span>
        {alerts.map((a) => (
          <span key={a} className="block text-amber-600 dark:text-amber-300">
            {a}
          </span>
        ))}
        <span className="block text-muted-foreground">
          Self-reported by the operator&rsquo;s node: this says how much checking backs the digest,
          not that the served bytes are proven.
        </span>
        {chip.href ? (
          <span className="block text-muted-foreground">
            Click the badge to open the artifact on Hugging Face, which lists the same digest.
          </span>
        ) : null}
      </HoverCardContent>
    </HoverCard>
  )
}

export type OperatorRetentionChip =
  /** `tier` is what is RENDERED, which is not always what the node advertised:
   *  see `effectiveRetentionTier`. It is carried explicitly because it is also
   *  what reaches `data-tier` in the DOM, and putting the wire value there
   *  after a demotion would publish the claim the demotion just refused. */
  { kind: 'tier'; tier: RetentionTier; copy: RetentionCopy } | { kind: 'unstated' } | null

/** **`retention` being undefined has FOUR causes, and only two of them mean
 *  "this operator stated nothing".** The other two are the reason `isOk` is a
 *  parameter rather than something this could read off the tier alone:
 *
 *  1. the node answered and gave no tier — unstated, correctly;
 *  2. it gave a tier this build does not know, dropped at the parse site —
 *     unstated too, which is proto's own rule (a UI cannot tell a newer node
 *     from an operator's invention, and both honestly mean "unknown");
 *  3. `modelInfo` is null — a wildcard operator, or a merged-row spelling. We
 *     never asked, so saying they stated nothing is a claim about a
 *     conversation that did not happen;
 *  4. the operator is not reachable (`probing` rendering from persisted state,
 *     or failing). We asked and have not finished hearing back.
 *
 *  Cases 3 and 4 render nothing, and the caller collapses both into `isOk`.
 *
 *  **`teeAttested` is this browser's own verdict, and it is what stops a node
 *  lying its way onto `tee_attested`.** That tier's copy claims hardware
 *  evidence; the node emits it for any `tee.mode` that is not `none`, `stub`
 *  included. Without a verdict the tier is demoted to `no_upstream` — same
 *  destination claim, no evidence claim — by `effectiveRetentionTier`, which
 *  carries the full reasoning. Pass `false` and the chip can only ever
 *  understate.
 *
 *  **`upstreamAppraised` gates the other tier that claims a check.**
 *  `upstream_attested` renders only when it and `teeAttested` both hold, and
 *  as the unstated chip otherwise (SPEC § 3c). `sealedToModelEnclaves` then
 *  picks that tier's wording, and changes no other tier. */
export function deriveOperatorRetentionChip(
  retention: string | undefined,
  isOk: boolean,
  teeAttested: boolean,
  upstreamAppraised: boolean,
  sealedToModelEnclaves = false,
): OperatorRetentionChip {
  if (!isOk) return null
  const tier = effectiveRetentionTier(retention, teeAttested, upstreamAppraised)
  // Reading copy off the EFFECTIVE tier, never off `retention`. Deriving the
  // two from different values is how the badge would come to show
  // `no_upstream`'s word beside `tee_attested`'s sentence.
  const copy = tier ? retentionCopy(tier, sealedToModelEnclaves) : null
  return tier && copy ? { kind: 'tier', tier, copy } : { kind: 'unstated' }
}

/** Three deliberate absences, each of which would be a claim:
 *  - **no `data-tier`**, the only path a node-authored value takes to the DOM;
 *  - **no `retentionToneFor`**, whose glyphs both claim a destination;
 *  - **no emerald or amber**: nothing checks this, and absence isn't an alarm.
 *  It looks close to `operator_declared` on purpose; the word tells them apart. */
function OperatorRetentionUnstatedChip({ nodeSide }: { nodeSide: NodeSideEvidence }) {
  return (
    <DetailPopup>
      <DetailPopupTrigger>
        <span
          data-testid="model-picker-detail-operator-retention"
          data-tone="unstated"
          aria-label={RETENTION_UNSTATED.label}
          className={cn(
            'inline-flex h-5 cursor-help items-center gap-1 rounded-full px-2 text-[11px]',
            'bg-muted text-muted-foreground',
          )}
        >
          <CircleDashed data-glyph="unstated" className="size-3 shrink-0" aria-hidden="true" />
          {RETENTION_UNSTATED.word}
        </span>
      </DetailPopupTrigger>
      <DetailPopupContent
        data-testid="model-picker-detail-operator-retention-detail"
        side="bottom"
        align="start"
        className="w-72 space-y-1.5 text-xs"
      >
        {/* Same two-paragraph structure as the tier card, so the node-side
            caveat stays a separate statement rather than being absorbed into
            the first sentence. */}
        <p data-testid="model-picker-detail-retention-upstream" className="m-0">
          {RETENTION_UNSTATED.detail}
        </p>
        <p
          data-testid="model-picker-detail-retention-nodeside"
          className="m-0 text-muted-foreground"
        >
          {/* The node-side sentence is about the NODE, so it is stated even when
              the operator described no upstream posture — this browser's
              attestation verdict does not depend on what the node claimed. */}
          {retentionNodeSide(nodeSide)}
        </p>
      </DetailPopupContent>
    </DetailPopup>
  )
}

/** On the operator line because it describes the node, so it pages with it.
 *
 *  **An absent or unrecognised tier renders the neutral "not stated" chip.** A
 *  warning would make an operator who says nothing look worse than one making
 *  an unverifiable claim; nothing at all made the badge vanish while paging,
 *  which reads as broken, and hides a choice the operator made.
 *
 *  Display only, and it must stay that way: see operators/retention.ts. */
function OperatorRetentionBadge({
  retention,
  isOk,
  nodeRef,
  binding,
  builtinTools,
}: {
  retention: string | undefined
  isOk: boolean
  /** THIS node's advertised `zs_*` tools, for the egress caveat below. Passed
   *  per serving operator, never off the row — the row's list is the default
   *  operator's. */
  builtinTools: readonly ZsBuiltinToolEntry[]
  /** The node, present whenever it advertises a TEE. Subscribed to here rather
   *  than passed as a boolean so the chip upgrades in place the moment a verdict
   *  lands — a `tee_attested` node that has never been attested shows
   *  `no_upstream` until one does, and an `upstream_attested` one the unstated
   *  chip. */
  nodeRef?: TeeNodeRef
  /** Its current confidential-mode binding, absent between key rotations. */
  binding?: TeeBinding
}) {
  // The DISPLAY predicate, so a node that is genuinely attested does not have
  // its privacy claim demoted and restored every time its ephemeral rotates
  // (every 20 minutes). The attestation badge beside this one keeps showing the true live
  // status (including "checking"), which is the right division of labour: that
  // badge reports what is happening, this chip states a standing claim. A
  // re-check that comes back non-attested drops both at once.
  const teeAttested = useTeeAttestedForDisplay(nodeRef, binding)
  // Whether THIS user's next request to THIS node would carry a web tool. Both
  // halves are required and neither is redundant: the switch alone is true on a
  // node that advertises no web tool (pipeline.ts filters the node's advert BY
  // the switch, so nothing is sent), and the advert alone is true for a user
  // who turned search off. Either half on its own prints a caveat about an
  // egress that cannot happen. Subscribed via the hook so the card updates when
  // the composer popover flips the switch under it.
  const webSearchOn = useWebSearchEnabled()
  const mayEgressTool = webSearchOn && builtinTools.some((t) => isWebSearchTool(t.type))
  // What this browser actually knows about the node side, from the two facts it
  // has: `nodeRef` is present iff the node advertises confidential mode at all,
  // and `teeAttested` is this browser's own verdict on that advertisement. Not
  // derived from the tier — see `nodeSideEvidence`.
  const nodeSide = nodeSideEvidence(nodeRef !== undefined, teeAttested)
  const chip = deriveOperatorRetentionChip(
    retention,
    isOk,
    teeAttested,
    teeUpstreamAppraised(nodeRef, binding),
    teeSealedToModelEnclaves(nodeRef, binding),
  )
  if (!chip) return null
  if (chip.kind === 'unstated') return <OperatorRetentionUnstatedChip nodeSide={nodeSide} />
  const copy = chip.copy
  const { Icon, glyph, tone } = retentionToneFor(copy)
  return (
    <DetailPopup>
      <DetailPopupTrigger>
        <span
          data-testid="model-picker-detail-operator-retention"
          // The EFFECTIVE tier, not the wire value. This attribute is the only
          // place a tier reaches the DOM, so emitting `retention` here would
          // republish `tee_attested` for a node whose claim was just demoted —
          // invisible on screen, and exactly what a scraper or a test would
          // read as the verdict.
          data-tier={chip.tier}
          data-tone={copy.mechanismBacked ? 'mechanism' : 'asserted'}
          // The pill text is one word, so the fuller phrase is the accessible
          // name. The glyph and the colour both carry meaning here and neither
          // reaches a screen reader.
          aria-label={copy.label}
          className={cn(
            // Shared with the weights pill beside it, so the two read as one
            // row of attributes rather than two competing widgets — including
            // `shrink-0 whitespace-nowrap`, for the reason spelled out there.
            'inline-flex h-5 shrink-0 cursor-help items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px]',
            copy.mechanismBacked ? 'bg-emerald-500/10' : 'bg-muted',
            tone,
          )}
        >
          {/* `data-glyph` is what makes the DESTINATION axis observable in the
              DOM — and it comes from retentionToneFor, which derives it from the
              component it resolved. Recomputing it here from `copy.staysLocal`
              would pin the predicate while leaving the rendered icon unobserved,
              which is how the two could be inverted against each other. */}
          <Icon data-glyph={glyph} className="size-3 shrink-0" aria-hidden="true" />
          {copy.word}
        </span>
      </DetailPopupTrigger>
      <DetailPopupContent
        data-testid="model-picker-detail-operator-retention-detail"
        side="bottom"
        align="start"
        className="w-72 space-y-1.5 text-xs"
      >
        {/* Two block-level <p> elements, vertically separated by the container's
            `space-y-1.5`. The two sentences must not run together: every rung
            but the TEE one describes the DESTINATION, so an emerald badge with
            the caveat absorbed into the same paragraph reads as more
            reassurance instead of as the qualification it is. This was two
            <span>s carrying a `block` class each, where dropping either class
            merged them back while both elements and both testids still
            resolved — invisible to any assertion that queries by testid. The
            tag, the order and the spacing are all asserted for that reason. */}
        <p data-testid="model-picker-detail-retention-upstream" className="m-0">
          {copy.detail}
        </p>
        <p
          data-testid="model-picker-detail-retention-nodeside"
          className="m-0 text-muted-foreground"
        >
          {retentionNodeSide(nodeSide)}
        </p>
        {/* TIER-NEUTRAL, and deliberately not folded into any tier's `detail`.
            Every tier describes the INFERENCE route — how this node answers you
            — while a built-in tool is egress the CALLER adds (SPEC § 3c, § 3d),
            so this qualifies every rung equally. Putting the sentence in
            `tee_attested`'s copy, the obvious shortcut, would state it on the
            one confidential shape we DON'T ship (the Phala recipe is
            attested_passthrough, i.e. `upstream_confirmed` or
            `upstream_attested`) and omit it from the tiers where it is just as
            true. Its own <p> for the same
            reason the two above are separate: absorbed into the node-side
            paragraph it reads as more reassurance rather than as the
            qualification it is. */}
        {mayEgressTool && (
          <p
            data-testid="model-picker-detail-retention-tool-egress"
            className="m-0 text-muted-foreground"
          >
            Web search is on, so this node also sends your query out to the web. That is your
            switch, and it is outside what the tier above describes.
          </p>
        )}
      </DetailPopupContent>
    </DetailPopup>
  )
}

/**
 * Whether the model on this card is in the node's signed model list, appended
 * to the `attested` detail only. It never changes `word`, `tone`, `Icon` or
 * `emerald`.
 *
 * The signed list is a snapshot from the last mint. A node that added a model,
 * or is still loading at boot, serves ids outside it until it re-mints, so a
 * miss must not turn the badge amber: that would flag honest nodes after every
 * catalog change. And this browser holds a verdict until the node's key
 * rotates (see tee-attestation's RECHECK_AFTER_MS), so a miss can outlast the
 * node's own re-mint by up to a rotation, about 20 minutes.
 *
 * `undefined` prints nothing. Today every passing verdict is dstack and carries
 * the list; this guards a future verifier that passes without one. `[]` prints
 * the not-on-the-list sentence.
 */
function attestedSetNote(attestedIds: string[] | undefined, modelId: string | undefined): string {
  if (!attestedIds || !modelId) return ''
  if (attestedIds.includes(modelId)) {
    return ` Its evidence also covers the node's model list, and ${modelId} is on it.`
  }
  return ` Its evidence also covers the node's model list, and ${modelId} is not on it. That is normal for up to half an hour after the node adds a model or restarts, until this browser re-checks the evidence. If it lasts longer, the node is serving a model its evidence does not cover.`
}

/** **The colour rule is inherited, not re-invented.** Emerald means a mechanism
 *  checked the claim; muted means nothing has yet; amber is the alarm and is
 *  spent on exactly the two states where the node's OWN advertisement outruns
 *  what this browser could confirm. `verified`-without-`attested` is one of
 *  them, and it is the state most likely to be mistaken for success: real
 *  confidential silicon, running software nobody published. That is what an
 *  attacker gets for the price of a CVM, and while it is on screen the
 *  retention chip beside it is saying "attested by hardware" on the node's own
 *  say-so. Muting it would leave the contradiction unmarked.
 *
 *  **The two no-verdict states are muted, never amber.** `unchecked` is about
 *  US — our collateral source, our relay, our fetch — and painting our outage
 *  as the operator's fault would accuse every confidential node at once the
 *  next time Intel's PCS has a bad minute. */
export function teeAttestationChip(
  state: TeeAttestationState,
  /** True when this browser has attested this node before and is between
   *  verdicts — the reload and key-rotation windows. Affects the `pending`
   *  wording ONLY: it never upgrades a state, and no other branch reads it. */
  recheck = false,
  /** The model this card is about, for the attested-set sentence. Affects the
   *  `attested` branch's PROSE only — see `attestedSetNote` for why it cannot
   *  move the status. Absent means the card has no model to ask about, so
   *  nothing is printed. */
  modelId?: string,
): {
  word: string
  label: string
  detail: string
  Icon: LucideIcon
  tone: string
  emerald: boolean
} {
  const muted = 'text-muted-foreground'
  const amber = 'text-amber-700 dark:text-amber-300'
  switch (state.status) {
    case 'attested':
      return {
        // Word, glyph and tone come from the shared constant so this card and the
        // picker row cannot drift into two different-looking "attested"s; the
        // prose stays here, because it is about THIS node and the row's is not.
        word: TEE_ATTESTED_CHIP.word,
        label: 'Hardware attestation verified',
        detail:
          'This browser verified the node’s attestation: genuine confidential hardware, a production guest image, and a workload matching a published ZeroSignal release — bound to the very key your prompt is sealed to. The operator cannot read what runs inside it.' +
          attestedSetNote(state.verdict?.attestedModelIds, modelId),
        Icon: TEE_ATTESTED_CHIP.Icon,
        tone: TEE_ATTESTED_CHIP.tone,
        emerald: true,
      }
    case 'verified':
      return {
        word: 'unknown build',
        label: 'Confidential hardware, unrecognized software',
        detail:
          'The hardware checks out, but the software it is running is not a ZeroSignal release this browser recognizes. Anyone can rent a confidential VM and run their own image in it, so this says nothing about what the node does with your prompt.',
        Icon: AlertTriangle,
        tone: amber,
        emerald: false,
      }
    case 'failed':
      // aux_binding_absent means the node runs a release older than proto 9.9.
      // The fix is a node upgrade, so the generic "evidence did not check out"
      // copy would misdescribe it. The verdict is still a refusal.
      if (state.verdict?.failureTag === 'aux_binding_absent') {
        return {
          word: 'unattested',
          label: 'Node software out of date',
          detail:
            'This node advertises confidential mode, but its software is too old for this browser to verify. Your prompt is still encrypted to the node, but nothing here confirms where it is decrypted. The operator needs to update the node.',
          Icon: AlertTriangle,
          tone: amber,
          emerald: false,
        }
      }
      // The hardware and the software both verified here; what failed is the
      // upstream the node forwards to, most often because its own appraisal of
      // that upstream lapsed. "Evidence did not check out" would blame the node.
      if (state.verdict?.failureTag === 'posture_upstream_unverifiable') {
        return {
          word: 'unattested',
          label: 'Upstream not verifiable',
          detail:
            'This node runs verified confidential software, but it forwards your prompt to an upstream service this browser cannot hold to a no-retention or attested-enclave claim. Your prompt is still encrypted to the node; nothing here confirms what the upstream does with it.',
          Icon: AlertTriangle,
          tone: amber,
          emerald: false,
        }
      }
      return {
        word: 'unattested',
        label: 'Hardware attestation failed',
        detail: `This node advertises confidential mode, but its evidence did not check out (${state.verdict?.failureTag ?? 'unknown'}). Your prompt is still encrypted to it; nothing here confirms where it is decrypted.${
          state.verdict?.detail?.composeViolations?.length
            ? ` Compose: ${state.verdict.detail.composeViolations.join(', ')}.`
            : ''
        }`,
        Icon: AlertTriangle,
        tone: amber,
        emerald: false,
      }
    case 'unchecked':
      return {
        word: 'not checked',
        label: 'Attestation could not be checked',
        detail: `${TEE_UNCHECKED_DETAIL[state.reason ?? 'evidence_unreachable']} That is a gap on this side, not a finding about the operator.`,
        Icon: CircleDashed,
        tone: muted,
        emerald: false,
      }
    default:
      // Two spellings of `pending`, because they read very differently to
      // someone watching. A node this browser has attested before is being
      // RE-checked — its key rotated, or the page reloaded — and calling that
      // "checking" made a node that had just shown green look like it had lost
      // something. A node we have never attested is genuinely just checking.
      // Neither claims anything; the difference is only what the reader has
      // already been told.
      return recheck
        ? {
            word: 're-checking',
            label: 'Re-checking hardware attestation',
            detail:
              'This browser attested this node earlier and is checking again — evidence is bound to a key the node re-mints every few minutes, and a reload starts over. The previous result is not being shown as current.',
            Icon: CircleDashed,
            tone: muted,
            emerald: false,
          }
        : {
            word: 'checking',
            label: 'Checking hardware attestation',
            detail:
              'Fetching this node’s attestation evidence and verifying it against Intel’s certificate chain. Nothing is claimed until it resolves.',
            Icon: CircleDashed,
            tone: muted,
            emerald: false,
          }
  }
}

/** One sentence per non-verdict reason. Each names what failed on OUR side
 *  precisely enough to act on: an unreachable bundle is the operator's
 *  endpoint, a collateral outage is not and will clear on its own. */
const TEE_UNCHECKED_DETAIL: Record<TeeUncheckedReason, string> = {
  evidence_unreachable: 'The node’s attestation endpoint could not be reached.',
  collateral_unreachable:
    'Intel’s certificate-status service, or the verifier itself, could not be reached.',
}

/** **Renders nothing for a node that advertises no TEE — which is nearly all of
 *  them — and that absence is deliberate.** A "not attested" pill on every
 *  operator would make the norm look like a finding.
 *
 *  It keys off `nodeRef`, not `binding`, so the badge does not blink out once
 *  per key rotation: the node still advertises a TEE while its signed ephemeral
 *  is between mints, and the honest thing to show through that minute is
 *  "checking" (a held failed or verified verdict stays on screen). A verdict
 *  for the current key still wins when there is one (`useTeeAttestation`). */
function OperatorAttestationBadge({
  nodeRef,
  binding,
  baseUrl,
  modelId,
}: {
  nodeRef?: TeeNodeRef
  binding?: TeeBinding
  /** This node's id for the model on the card, used only by `attestedSetNote`.
   *  Membership depends on both this node and the model, and this badge is the
   *  only per-node element on the card. */
  modelId?: string
  /** The node's on-chain `baseUrl`, from the catalog row rather than from
   *  `binding`. Not for the rotation gap — there the whole verdict is withheld
   *  and BOTH links go with it. It is for the two statuses whose verdict
   *  outlives the gap (`failed` and `verified`, per `useTeeAttestation`): those
   *  render with no binding at all, so a binding-keyed URL would be undefined
   *  in exactly the states the card still has something to say. Same catalog
   *  row that supplies `nodeRef`/`binding`, so the URL and the verdict cannot
   *  come to describe different nodes. */
  baseUrl?: string
}) {
  const state = useTeeAttestation(nodeRef, binding)
  // The display predicate, used here only to choose between "checking" and
  // "re-checking". `teeAttestationChip` cannot upgrade a state on it.
  const attestedBefore = useTeeAttestedForDisplay(nodeRef, binding)
  if (!state) return null
  const chip = teeAttestationChip(state, attestedBefore, modelId)
  const trustUrl = phalaTrustCenterUrl(state.verdict)
  const nodeInfoUrl = phalaNodeInfoUrl(state.verdict, baseUrl)
  const { Icon } = chip
  return (
    <DetailPopup>
      <DetailPopupTrigger>
        <span
          data-testid="model-picker-detail-operator-attestation"
          data-status={state.status}
          data-mode={state.mode}
          // One word in the pill, so the fuller phrase is the accessible name —
          // the glyph and colour both carry meaning and neither reaches a
          // screen reader.
          aria-label={chip.label}
          className={cn(
            // Same shape as the weights and retention pills beside it, so the
            // three read as one row of attributes.
            'inline-flex h-5 shrink-0 cursor-help items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px]',
            chip.emerald ? 'bg-emerald-500/10' : 'bg-muted',
            chip.tone,
          )}
        >
          <Icon className="size-3 shrink-0" aria-hidden="true" />
          {chip.word}
        </span>
      </DetailPopupTrigger>
      <DetailPopupContent
        data-testid="model-picker-detail-operator-attestation-detail"
        side="bottom"
        align="start"
        className="w-72 space-y-1.5 text-xs"
      >
        <p data-testid="model-picker-detail-attestation-summary" className="m-0">
          {chip.detail}
        </p>
        {/* The mode, on its own line and always present. It is the one thing
            here that names WHICH verifier reached the verdict above, and on a
            `verifier_not_implemented` failure it is the entire explanation. */}
        <p className="m-0 font-mono text-[11px] text-muted-foreground">{state.mode}</p>
        {/* A third party's view of the same CVM. Present only for a verdict
            whose replay matched, because that is the only state in which the
            app id is Intel-backed rather than something the node said — see
            `phalaTrustCenterUrl`. It is worth the row precisely because it is
            NOT us: every other line in this card is our own verifier's word. */}
        {trustUrl ? (
          <a
            data-testid="model-picker-detail-attestation-trust-center"
            href={trustUrl}
            target="_blank"
            rel="noreferrer noopener"
            onClick={(e) => e.stopPropagation()}
            className="m-0 inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:underline"
          >
            Look it up on Phala&apos;s trust center
            <ExternalLink className="size-2.5 shrink-0 opacity-70" aria-hidden="true" />
          </a>
        ) : null}
        {/* Phala's own view of what is running in the CVM, on the platform's
            information port. Same reasoning as the row above — it earns the
            space because it is NOT us — with one extra condition: the host has
            to be a Phala gateway naming this exact attested app, or the link
            is an operator-authored URL wearing Phala's name. See
            `phalaNodeInfoUrl`. */}
        {nodeInfoUrl ? (
          <a
            data-testid="model-picker-detail-attestation-node-info"
            href={nodeInfoUrl}
            target="_blank"
            rel="noreferrer noopener"
            onClick={(e) => e.stopPropagation()}
            className="m-0 inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:underline"
          >
            Look up Phala&apos;s node information page
            <ExternalLink className="size-2.5 shrink-0 opacity-70" aria-hidden="true" />
          </a>
        ) : null}
      </DetailPopupContent>
    </DetailPopup>
  )
}

/** State A — single operator: a static left-aligned "Served by <op>" line, no
 *  pager. The operator is implicitly the one in use. */
function OperatorIdentity({
  entry,
  displayModelId,
  weightsBadge,
  retentionBadge,
  attestationBadge,
}: {
  entry: ServingOperator
  /** The row's label — so a lone operator serving the model under a different
   *  id (a merged row whose spellings all belong to one provider, which
   *  collapses to a single entry and so never reaches OperatorPager) still
   *  shows the id it is actually reserved under. */
  displayModelId: string
  /** The weights badge for THIS operator, rendered inline on the identity line.
   *  See the prop of the same name on OperatorPager for why it rides here. */
  weightsBadge?: React.ReactNode
  /** The upstream-retention badge for THIS operator, beside the weights one.
   *  Same reasoning, and passed in from the same place for the same reason. */
  retentionBadge?: React.ReactNode
  /** The hardware-attestation badge for THIS operator. Third of the three, and
   *  the only one that is usually absent — see OperatorAttestationBadge. */
  attestationBadge?: React.ReactNode
}) {
  const ok = entry.reachability === 'ok'
  return (
    <div
      data-testid="model-picker-detail-operator"
      data-operator-id={String(entry.operator.id)}
      data-reachability={entry.reachability}
      className="flex flex-col items-start gap-1 text-[12.5px] text-muted-foreground"
    >
      <div className="flex max-w-full flex-wrap items-center gap-2">
        <StatusDot ok={ok} />
        <span>Served by</span>
        <OperatorLabel operator={entry.operator} className="font-mono text-foreground" />
        {!ok ? (
          <span className="text-[11px]">
            ({reachLabelFor(entry.reachability, entry.protoVersion)})
          </span>
        ) : null}
        {entry.modelId !== displayModelId ? (
          <span
            data-testid="model-picker-detail-operator-model-id"
            className="font-mono text-[11px]"
          >
            as {entry.modelId}
          </span>
        ) : null}
      </div>
      {/* Own line, for the reason spelled out in OperatorPager. One shared wrap
          line is worse than either alternative here: "Served by <nfd>" plus two
          pills fits no width this panel is rendered at, so the badges break
          mid-pair and one is orphaned under a half-empty line. `empty:hidden`
          for the same reason as the pager's. */}
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
        {weightsBadge}
        {retentionBadge}
        {attestationBadge}
      </div>
    </div>
  )
}

/** State B — multiple operators: chevron pager over the serving operators with
 *  a dot indicator. The pricing table below always belongs to the operator
 *  named here, so nothing is repeated. Reachability + weights are preserved:
 *  a non-`ok` operator shows an amber dot and its reason, and its select button
 *  (rendered by the owner) is disabled. */
function OperatorPager({
  entries,
  viewedIndex,
  onPage,
  displayModelId,
  weightsBadge,
  retentionBadge,
  attestationBadge,
}: {
  entries: ServingOperator[]
  viewedIndex: number
  onPage: (dir: -1 | 1) => void
  /** The row's label, so an operator whose OWN wire id differs (a merged row
   *  spanning several spellings) can show the id it actually serves under. */
  displayModelId: string
  /** Passed in so OperatorIdentity renders the same element: a single-operator
   *  model never reaches the pager. Under the operator, never in the
   *  capability row, where a node fact would seem to contradict model chips. */
  weightsBadge?: React.ReactNode
  retentionBadge?: React.ReactNode
  attestationBadge?: React.ReactNode
}) {
  const viewed = entries[viewedIndex]
  const ok = viewed.reachability === 'ok'
  const chevron =
    'inline-flex size-[26px] shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'
  return (
    <div className="flex flex-col items-center gap-1">
      {/* `items-start` + a `min-h-[26px]` name line is what keeps the chevrons
          still. Everything under the name — badges, reach reason, "serves as" —
          is per-operator and comes and goes as you page, so anchoring the
          chevrons to the whole identity block (centering it, or letting the row
          size to it) walks them up and down between pages. Pinned to the top of
          a line whose height equals the buttons', nothing below can move them. */}
      <div className="flex w-full items-start gap-1.5">
        <button
          type="button"
          aria-label="Previous operator"
          data-testid="model-picker-detail-operator-prev"
          onClick={(e) => {
            e.stopPropagation()
            onPage(-1)
          }}
          className={chevron}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
        <div
          data-testid="model-picker-detail-operator"
          data-operator-id={String(viewed.operator.id)}
          data-reachability={viewed.reachability}
          className="flex min-w-0 flex-1 flex-col items-center gap-1"
        >
          <div className="flex min-h-[26px] w-full min-w-0 items-center justify-center gap-1.5 font-mono text-[12.5px] text-foreground">
            <StatusDot ok={ok} />
            <OperatorLabel operator={viewed.operator} />
          </div>
          {/* The badges get a line of their own rather than sharing the name's.
              Two pills (~196px) plus the chevrons overrun the 320px card on
              their own, and the name is the flex item that yields — it carries
              `truncate`, so it collapsed to nothing while the pills stayed.
              `empty:hidden` and not a JS presence check because both props are
              always-truthy elements whose components decide at render whether
              to emit anything; testing them here would mean a second call to
              `deriveOperatorWeightsChip` / `retentionCopy` that could disagree
              with the one that actually rendered. */}
          <div className="flex flex-wrap items-center justify-center gap-1.5 empty:hidden">
            {weightsBadge}
            {retentionBadge}
            {attestationBadge}
          </div>
          {/* Reach status and/or the id an operator serves under — rendered only
              when present, so an operator without either leaves no gap. */}
          {!ok || viewed.modelId !== displayModelId ? (
            <div className="flex max-w-full flex-col items-center gap-0.5 text-[10.5px] text-muted-foreground">
              {!ok ? <div>{reachLabelFor(viewed.reachability, viewed.protoVersion)}</div> : null}
              {viewed.modelId !== displayModelId ? (
                <div
                  data-testid="model-picker-detail-operator-model-id"
                  className="max-w-full truncate font-mono"
                >
                  serves as {viewed.modelId}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="Next operator"
          data-testid="model-picker-detail-operator-next"
          onClick={(e) => {
            e.stopPropagation()
            onPage(1)
          }}
          className={chevron}
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div className="flex items-center gap-1.5" aria-hidden="true">
        {entries.map((e, idx) => (
          <span
            key={String(e.operator.id)}
            className={cn(
              'h-1.5 rounded-full transition-[width,background-color] duration-200',
              idx === viewedIndex ? 'w-3.75 bg-(--zs-accent)' : 'w-1.5 bg-foreground/20',
            )}
          />
        ))}
      </div>
    </div>
  )
}

export type PricingTab = 'tokens' | 'image'

/** The Tokens / Image segmented pill. Only rendered when a model has BOTH
 *  kinds of pricing; a single-kind model shows its one table with no pill. */
function PricingTabs({
  activeTab,
  onChange,
}: {
  activeTab: PricingTab
  onChange: (tab: PricingTab) => void
}) {
  const tab = (key: PricingTab, label: string) => {
    const active = activeTab === key
    return (
      <button
        type="button"
        role="tab"
        aria-selected={active}
        data-testid={`model-picker-detail-pricing-tab-${key}`}
        data-active={active ? 'true' : 'false'}
        onClick={(e) => {
          e.stopPropagation()
          onChange(key)
        }}
        className={cn(
          'flex-1 rounded-full py-1.5 text-[13px] font-medium transition-colors',
          active
            ? 'bg-popover text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.3)]'
            : 'text-muted-foreground hover:text-foreground',
        )}
      >
        {label}
      </button>
    )
  }
  return (
    <div role="tablist" className="flex gap-0.5 rounded-full bg-muted p-0.75">
      {tab('tokens', 'Tokens')}
      {tab('image', 'Image')}
    </div>
  )
}

/** Build the model's Hugging Face model-card URL from its declared `source`
 *  (`hf:org/model[@revision]`). Guarded on the `hf:` scheme so a non-HF source
 *  (or none) yields no link — `stripSourceScheme` tolerates bare values, so the
 *  scheme check is what keeps a non-HF pointer from producing a wrong URL. */
function huggingFaceUrl(source: string | undefined): string | null {
  if (!source || !source.startsWith('hf:')) return null
  const slug = stripSourceScheme(source)
  return slug ? `https://huggingface.co/${slug}` : null
}

function HuggingFaceFooter({ url }: { url: string }) {
  return (
    <div className="border-t border-(--zs-line-2) pt-3">
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="model-picker-detail-hf-link"
        onClick={(e) => e.stopPropagation()}
        className="inline-flex items-center gap-1.75 text-[12.5px] text-(--zs-accent) hover:underline"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        View model card on Hugging Face
      </a>
    </div>
  )
}

/** Full detail body — composed by the desktop flyout and the mobile
 *  drill-in pane. The favorite star's only home post-redesign. */
export function ModelDetail({
  row,
  isFavorited,
  onToggleFavorite,
  selectedModelId,
  selectedOperatorId,
  unaffordable = false,
  onPickOperator,
  onDepositLocked,
}: {
  row: UniqueModelRow
  isFavorited: boolean
  onToggleFavorite: () => void
  selectedModelId: string | null
  selectedOperatorId: bigint | null
  /** The user can't afford a fresh turn on this model — rates are still shown,
   *  but the "Use this operator" pick is blocked. */
  unaffordable?: boolean
  onPickOperator: (operatorId: bigint, modelId: string) => void
  /** Locked-model CTA action: dismiss the picker and open the Deposit modal.
   *  Optional so non-picker callers of ModelDetail need not supply it. */
  onDepositLocked?: () => void
}) {
  // Overlay the deep-only §5b fields onto each serving operator's lean catalog
  // info — the rest of `modelInfo` (rates, modalities, ...) stays the catalog's
  // cross-operator-aware view; the drill-in response is scoped to one node's own
  // facts and shouldn't replace it wholesale. Re-check reachability (not just
  // useDeepWeightsDigest's `enabled` gate): a query cached from when the operator
  // WAS reachable keeps its last `data` after `enabled` flips false, so without
  // this a since-gone-unreachable operator could show a stale trust/reason label.
  const deepWeights = useDeepWeightsDigest(row)
  const entries: ServingOperator[] = row.servingOperators.map((s) => {
    const deep =
      s.reachability === 'ok' ? (deepWeights.get(String(s.operator.id))?.info ?? null) : null
    return deep && s.modelInfo
      ? {
          ...s,
          modelInfo: {
            ...s.modelInfo,
            weightsUnverifiableReason: deep.weightsUnverifiableReason,
            weightsDigestTrust: deep.weightsDigestTrust,
            weightsRegistryMatch: deep.weightsRegistryMatch,
            weightsRegistryPath: deep.weightsRegistryPath,
            weightsDeclarationConflict: deep.weightsDeclarationConflict,
          },
        }
      : s
  })
  const multi = entries.length > 1

  const info = row.defaultModelInfo
  const chips = deriveCapabilityChips(info)
  const hfUrl = huggingFaceUrl(info?.source)

  // Tab availability is decided at the MODEL level (from the row default for
  // tokens, any serving operator for images) so the segmented pill is stable
  // while paging operators whose image capability differs — the card height
  // never jumps. Within a tab we still render the VIEWED operator's numbers.
  const formatBreakdown = useRateBreakdownFormatter()
  const defaultBreakdown = formatBreakdown(
    info?.inputUsdPer1m,
    info?.outputUsdPer1m,
    info?.cacheReadUsdPer1m,
    info?.minChargeMicroUsdc,
    {
      thresholdTokens: info?.longContextThresholdTokens,
      inputUsd: info?.longContextInputUsdPer1m,
      outputUsd: info?.longContextOutputUsdPer1m,
      cacheReadUsd: info?.longContextCacheReadUsdPer1m,
    },
  )
  const modelHasImage = entries.some((e) => {
    const p = modelImagePricing(e.modelInfo)
    return Boolean(p.generate || p.edit)
  })
  // A dedicated image-output model prices every output per generation, so its
  // token rate (often a nominal $0) is noise — show image pricing only, no tabs.
  // (A chat model with in-loop image *tools* keeps both: its text is per-token.)
  const outputsImages = modelInfoOutputsImages(info)
  // Otherwise the Tokens table is always meaningful (it degrades to "rate not
  // declared" on its own) unless a pure-tool-priced model declares no token rate.
  const modelHasToken = !outputsImages && (defaultBreakdown !== null || !modelHasImage)
  const showTabs = modelHasToken && modelHasImage

  // The operator chosen for THIS model (explicit selection), else -1. The row's
  // deterministic default is the "in use" fallback for the caption.
  const defaultIndex = Math.max(
    0,
    entries.findIndex((e) => e.operator.id === row.defaultOperator.id),
  )
  // Match the committed (operator, wire id) pair against every spelling that
  // operator serves — on a merged row the selected provider's spelling need not
  // equal the row's id (so `row.modelId` would lose the selection), and an
  // operator serving two ids keeps only one as its representative `modelId`.
  const selectedIndex = entries.findIndex(
    (e) =>
      e.operator.id === selectedOperatorId &&
      selectedModelId !== null &&
      e.modelIds.includes(selectedModelId),
  )

  const [viewedIndex, setViewedIndex] = useState(() =>
    selectedIndex >= 0 ? selectedIndex : defaultIndex,
  )
  // `viewedIndex` is a position in THIS model's operator list, but the desktop
  // flyout reuses this component as the hovered row changes — so a stale index
  // would land you on the new model's operator #2 instead of the one actually
  // serving it. Re-seed it from the new model's own selection/default.
  //
  // Reset-during-render rather than a `key` on the mount: a remount would also
  // clear `activeTab`, and the pricing-tab choice is deliberately remembered
  // across models (see `effectiveTab`). React re-runs this component with the
  // new state before committing, so the render below already sees it.
  const [pagedModelId, setPagedModelId] = useState(row.modelId)
  if (pagedModelId !== row.modelId) {
    setPagedModelId(row.modelId)
    setViewedIndex(selectedIndex >= 0 ? selectedIndex : defaultIndex)
  }
  // `pageNonce` re-keys the pricing panel on each page so its slide-in keyframe
  // replays; `slideDir` picks the travel direction. Tab switches don't bump the
  // nonce, so swapping tables never triggers the slide.
  const [pageNonce, setPageNonce] = useState(0)
  const [slideDir, setSlideDir] = useState<-1 | 1>(1)
  const [activeTab, setActiveTab] = useState<PricingTab>(modelHasToken ? 'tokens' : 'image')
  // The desktop flyout reuses this component as the hovered row changes, so
  // `activeTab` is sticky across models and its initializer only ever runs for
  // the first one. When only one view exists there is no pill to correct a stale
  // tab with, so the available view wins; the remembered choice applies only
  // where the pill is actually rendered.
  const effectiveTab: PricingTab = showTabs ? activeTab : modelHasToken ? 'tokens' : 'image'

  // Clamp when the serving set shrinks between polls (a peer went away).
  const viewedSafe = Math.min(viewedIndex, entries.length - 1)
  const viewed = entries[viewedSafe]
  // Built once, rendered by whichever operator branch is active below.
  const weightsBadge = (
    <OperatorWeightsSummary
      chip={deriveOperatorWeightsChip(
        viewed.modelInfo,
        row.weightsMismatch,
        viewed.reachability === 'ok',
      )}
      pending={deepWeights.get(String(viewed.operator.id))?.pending ?? false}
    />
  )
  // The viewed operator's entry, never the row's: there is no row-level
  // retention. Gated on `isOk`, or an operator we never heard back from would
  // be reported as having stated nothing.
  const retentionBadge = (
    <OperatorRetentionBadge
      retention={viewed.modelInfo?.retention}
      isOk={viewed.reachability === 'ok' && viewed.modelInfo != null}
      nodeRef={viewed.teeNodeRef}
      binding={viewed.teeBinding}
      builtinTools={viewed.builtinTools}
    />
  )
  // NOT gated on `isOk`: the other two quote the node, this reports what this
  // browser did, which doesn't depend on the last probe.
  const attestationBadge = (
    <OperatorAttestationBadge
      nodeRef={viewed.teeNodeRef}
      binding={viewed.teeBinding}
      baseUrl={viewed.operator.baseUrl}
      // viewed.modelId, not the row's: a row can merge several spellings across
      // operators, and the attested set names the id THIS node serves.
      modelId={viewed.modelId}
    />
  )
  // This row merged several spellings on a DECLARED HuggingFace source with no
  // weights digest anywhere — an operator-attested claim, not proof. Say so, so
  // "one model, two providers" isn't read as a verified equivalence.
  const mergedUnverified =
    row.identityBasis === 'source' &&
    new Set(row.servingOperators.map((s) => s.modelId)).size > 1 &&
    row.servingOperators.every((s) => !s.modelInfo?.weightsDigest)
  const viewedBreakdown = formatBreakdown(
    viewed.modelInfo?.inputUsdPer1m,
    viewed.modelInfo?.outputUsdPer1m,
    viewed.modelInfo?.cacheReadUsdPer1m,
    viewed.modelInfo?.minChargeMicroUsdc,
    {
      thresholdTokens: viewed.modelInfo?.longContextThresholdTokens,
      inputUsd: viewed.modelInfo?.longContextInputUsdPer1m,
      outputUsd: viewed.modelInfo?.longContextOutputUsdPer1m,
      cacheReadUsd: viewed.modelInfo?.longContextCacheReadUsdPer1m,
    },
  )

  const page = (dir: -1 | 1) => {
    if (entries.length < 2) return
    setSlideDir(dir)
    setViewedIndex((i) => {
      const n = entries.length
      return (Math.min(i, n - 1) + dir + n) % n
    })
    setPageNonce((n) => n + 1)
  }

  return (
    <div data-testid="model-picker-detail" className="flex flex-col gap-3">
      <div className="flex items-center gap-2.5">
        <ModelFamilyTile modelId={row.displayModelId} size="detail" />
        <div className="min-w-0 flex-1 font-mono text-sm font-semibold wrap-anywhere text-foreground">
          {row.displayModelId}
        </div>
        <button
          type="button"
          aria-pressed={isFavorited}
          aria-label={`${isFavorited ? 'Unfavorite' : 'Favorite'} ${row.displayModelId}`}
          data-testid="model-picker-row-favorite-toggle"
          data-favorited={isFavorited ? 'true' : 'false'}
          onClick={(e) => {
            e.stopPropagation()
            onToggleFavorite()
          }}
          className={cn(
            'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
            isFavorited ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Star className={cn('size-4', isFavorited && 'fill-current')} aria-hidden="true" />
        </button>
      </div>
      <CapabilityChips chips={chips} />
      {info?.description ? (
        <p
          data-testid="model-picker-detail-description"
          className="m-0 text-[13px] leading-[1.55] text-muted-foreground"
        >
          {info.description}
        </p>
      ) : null}
      <SpecGrid info={info} operatorCount={entries.length} />

      {mergedUnverified ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <p
              data-testid="model-picker-detail-unverified-merge"
              className="m-0 inline-flex w-fit cursor-help items-center gap-1 text-[11.5px] leading-normal text-muted-foreground"
            >
              Weights unverified (no digest)
              <Info className="size-3 shrink-0 opacity-70" aria-hidden="true" />
            </p>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-60 text-left">
            These providers declare the same Hugging Face source, so they&rsquo;re offered as one
            model.
          </TooltipContent>
        </Tooltip>
      ) : null}

      {/* Both node-level badges ride the operator identity line in BOTH
          branches — inline, so they cost no vertical space, and next to the
          operator they describe, because a digest and a retention tier are
          facts about the node answering rather than about the model. Derived
          ONCE here and handed to whichever branch renders: the weights badge
          used to be built inside the pager, so a single-operator model — the
          common self-hosted case, and the one a runtime attestation can
          describe — showed nothing at all. */}
      {multi ? (
        <OperatorPager
          entries={entries}
          viewedIndex={viewedSafe}
          onPage={page}
          displayModelId={row.displayModelId}
          weightsBadge={weightsBadge}
          retentionBadge={retentionBadge}
          attestationBadge={attestationBadge}
        />
      ) : (
        <OperatorIdentity
          entry={viewed}
          displayModelId={row.displayModelId}
          weightsBadge={weightsBadge}
          retentionBadge={retentionBadge}
          attestationBadge={attestationBadge}
        />
      )}

      {showTabs ? <PricingTabs activeTab={activeTab} onChange={setActiveTab} /> : null}

      <div
        key={pageNonce}
        className={cn('flex flex-col gap-2', slideDir === 1 ? 'mp-op-slide-r' : 'mp-op-slide-l')}
      >
        {effectiveTab === 'tokens' && modelHasToken ? (
          <FeeTable breakdown={viewedBreakdown} />
        ) : null}
        {effectiveTab === 'image' && (modelHasImage || outputsImages) ? (
          <>
            <ImagePricingTable info={viewed.modelInfo} />
            <p
              data-testid="model-picker-image-pricing-note"
              className="m-0 text-[11px] leading-normal text-muted-foreground"
            >
              Per 1024x1024 image; scales with size and quality
            </p>
          </>
        ) : null}
      </div>

      {multi ? (
        viewedSafe === selectedIndex ? (
          <div
            data-testid="model-picker-detail-operator-selected"
            className="flex h-9 items-center justify-center gap-1.5 rounded-full bg-[color-mix(in_oklch,var(--zs-accent)_15%,transparent)] text-[13px] font-medium text-(--zs-accent)"
          >
            <Check className="size-3.75" aria-hidden="true" />
            Selected for this model
          </div>
        ) : (
          <div className="flex flex-col gap-1.75">
            <Button
              variant="secondary"
              // Locked models keep the CTA live so it can open Deposit; only an
              // unreachable operator (or a missing deposit handler) disables it.
              disabled={viewed.reachability !== 'ok' || (unaffordable && !onDepositLocked)}
              data-testid="model-picker-detail-use-operator"
              onClick={(e) => {
                e.stopPropagation()
                if (unaffordable) onDepositLocked?.()
                // Commit THIS operator's own wire id, not the row's: on a merged
                // row they differ, and the reserve is rejected outright when
                // ticket.model !== the id we asked for.
                else onPickOperator(viewed.operator.id, viewed.modelId)
              }}
              className="h-9 w-full rounded-full text-sm font-medium"
            >
              {unaffordable ? 'Add funds to use' : 'Use this operator'}
            </Button>
            {/* Only when THIS model is the active selection (an operator of it is
                selected) is there an operator actually in use to name. With a
                different model selected — or under Auto, where both props arrive
                null — selectedIndex is -1 and nothing here is in use, so the CTA
                stands alone with no misleading caption. */}
            {selectedIndex >= 0 ? (
              <div className="text-center text-[11px] text-muted-foreground">
                In use:{' '}
                <OperatorLabel operator={entries[selectedIndex].operator} className="font-mono" />
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {hfUrl ? <HuggingFaceFooter url={hfUrl} /> : null}
    </div>
  )
}

export function formatNumber(n: number): string {
  return new Intl.NumberFormat('en-US').format(n)
}
