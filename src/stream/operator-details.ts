// The per-model capability envelope a node advertises on GET /v1/zs/details
// (`ModelInfo`), the helpers that read it, and the per-model drill-in
// (`fetchModelDeepDetails`). The catalog's own rows are the SDK registry's
// (operators/catalog-rows.ts); only the drill-in fetches here.
//
// Wire shape: zs-proto's `parseOperatorDetails` reads the response; this module
// projects the fields the detail panel uses.
import { type DetailsTarget, fetchDetails, type ModelPricing } from '@txnlab/zerosignal'
import { modelInfoOffersImageTools } from '@txnlab/zerosignal/catalog'
import type { OperatorDetails, OperatorDetailsModel } from '@txnlab/zs-proto/inject'
import { type RelayHop } from '../operators/relay-router.ts'
import { parseModelName } from '../operators/model-name.ts'

// One advertised built-in tool, kept as its bare `{type}`: the wire carries the
// type alone (SPEC §3d) and the node's own definition stays node-side.
export interface ZsBuiltinToolEntry {
  type: string
}

// Reasoning-capability descriptor on ModelInfo.reasoning. Mirrors
// `proto/go/inject/details.go::ModelReasoning` (json `reasoning`). `supported`
// says whether the model reasons at all; `allowedEfforts` is the open effort
// taxonomy (e.g. ['off','low','medium','high']) when the operator publishes it.
// `defaultEffort` is present on a node's per-operator details but is DROPPED by
// the proxy's cross-operator aggregate — so a direct-to-node probe (this app's
// path) may carry it while a proxied aggregate won't.
export interface ModelReasoning {
  supported: boolean
  allowedEfforts?: string[]
  defaultEffort?: string
}

// Model-taxonomy descriptor on ModelInfo.coordinates. Mirrors
// `proto/go/inject/details.go::ModelCoordinates` (json `coordinates`).
// Advisory — for grouping, display, and search only; never routing/billing.
// On the bare /v1/zs/details list this is the lean config+runner signal;
// the richer HF-discovered values arrive on the ?expand=coordinates deep path.
// effectiveCoordinates() fills gaps from the client-side name parser.
export interface ModelCoordinates {
  family?: string
  parameters?: number
  activeParameters?: number
  quantization?: string
  variant?: string
}

// Absent optional numbers stay undefined, never 0 or NaN; the two base rates
// are always present because zs-proto's parser defaults them.
export interface ModelInfo {
  inputModalities: string[]
  outputModalities: string[]
  contextWindow?: number
  maxOutputTokens?: number
  inputUsdPer1m?: number
  outputUsdPer1m?: number
  // Discounted USD/1M rate for the cache-read subset of input tokens (an
  // upstream prefix-cache hit passed through to the payer). Present ONLY when
  // the operator actually discounts cached reads: `undefined` = no discount
  // (show no cache line), a value of `0` = free cached reads (the maximum
  // discount, distinct from undefined), a positive value = the discounted
  // rate. Advisory display only — the authoritative per-request cache-read
  // rate is signed into the ticket (`Ticket.cache_read_rate`). Mirrors
  // `proto/go/inject/details.go::OperatorDetailsModel.CacheReadRateUSDPer1M`
  // (json `cache_read_rate_usd_per_1m`).
  cacheReadUsdPer1m?: number
  // xAI's cliff: a prompt at or past the threshold is billed at the high rates
  // for the whole request, output included. Advisory: display, spend estimates
  // and the price gate; the ticket carries the signed rates. An absent high
  // cache-read rate means no high-tier discount, as for cacheReadUsdPer1m.
  longContextThresholdTokens?: number
  longContextInputUsdPer1m?: number
  longContextOutputUsdPer1m?: number
  longContextCacheReadUsdPer1m?: number
  // Operator-level minimum-charge basis, used to bound the ticket's signed
  // min_price in the payer-side price gate. Sourced from the
  // top-level details fields `min_charge_output_tokens` / `min_charge_microusdc`
  // (proto `inject.OperatorDetails`, operator-level not per-model) and copied
  // onto every model of the same operator. undefined when the node omits them.
  minChargeOutputTokens?: number
  minChargeMicroUsdc?: number
  // Operator-recommended tool-loop reserve sizing: a tool-bearing reserve
  // escrows `body_bound + maxToolIterations × toolHeadroomPerIteration` of
  // input. The SDK's reserve reads the raw details; the client's spend
  // previews read these copies, through max-spend.ts, which falls back as the
  // reserve does. Sourced from the top-level details fields
  // `max_tool_iterations` / `tool_headroom_per_iteration` (proto
  // `inject.OperatorDetails`, operator-level not per-model) and copied onto
  // every model of the same operator. undefined when the node omits them.
  maxToolIterations?: number
  toolHeadroomPerIteration?: number
  // The serving node's advertised `proto_version`, copied onto every model of
  // the same operator (it is an operator-level field, like the two above).
  // Selects the reserve's input-token bound version: v2 — tighter on prose,
  // tool schemas and images — only from 9.2. Carried here because the client's
  // spend previews read a ModelInfo, not the whole details aggregate. undefined
  // on a node that omits the field; the gate then falls back to v1.
  protoVersion?: string
  description?: string
  // microUSDC price of one 1024²-standard image on the dedicated gen / edit
  // route. Reserve sizing is `imageprice.costMicroUSDC(rate, n, size, quality)`
  // (exact, size-aware) and the node bills the identical figure under
  // OutputUsageType=Images. The route may be free (0 rate, dropped on the
  // wire) — eligibility is the servesImageGen / servesImageEdit bool below.
  // Mirrors
  // `proto/go/inject/details.go::OperatorDetailsModel.ImageRateMicroUSDC` /
  // `ImageEditRateMicroUSDC` (json `image_rate_micro_usdc` /
  // `image_edit_rate_micro_usdc`).
  imageRateMicroUsdc?: number
  imageEditRateMicroUsdc?: number
  // Display only. The rate must stay the per-1024²-standard base, which
  // reserve sizing and price ordering key off, so a route pinned to 2048² (the
  // xAI shape) shows a rate a quarter of what every request costs; these
  // carry the real figure. No cap means uncapped: the caller picks the size.
  imageDefaultMicroUsdc?: number
  imageEditDefaultMicroUsdc?: number
  imageCapMicroUsdc?: number
  imageEditCapMicroUsdc?: number
  // Price-independent eligibility for the dedicated gen / edit route (details
  // `serves_image_gen` / `serves_image_edit`). Authoritative "serves this
  // route" signal: a deliberately-free route advertises a 0 rate (dropped on
  // the wire), so a 0 rate alone can't tell it apart from a non-image model —
  // this bool does. Image billing is rate-only (the token_factor basis is
  // retired). Mirrors
  // `proto/go/inject/details.go::OperatorDetailsModel.ServesImageGen` /
  // `ServesImageEdit` (json `serves_image_gen` / `serves_image_edit`).
  servesImageGen?: boolean
  servesImageEdit?: boolean
  // The in-loop image tools' worst case per image, DELIBERATELY separate from
  // the route rate: the client is its own proxy and sizes the reserve from it.
  imageToolRateMicroUsdc?: number
  imageEditToolRateMicroUsdc?: number
  // Per-1024²-standard BASE price for the in-loop image tools (same basis as the
  // dedicated route's `imageRateMicroUsdc`), paired with the worst-case
  // `*RateMicroUsdc` cap above. Carrying both lets the picker show a
  // representative per-image price (the base) and a base→cap RANGE when an
  // operator raised its tool max_size/max_quality; for the default 1024²/medium
  // ceiling base == cap. A pre-base node omits these and the UI falls back to the
  // cap as the base (single price, no range). Mirrors
  // `OperatorDetailsModel.ImageToolBaseMicroUSDC` / `ImageEditToolBaseMicroUSDC`
  // (json `image_tool_base_micro_usdc` / `image_edit_tool_base_micro_usdc`).
  imageToolBaseMicroUsdc?: number
  imageEditToolBaseMicroUsdc?: number
  // SPEC "Per-call tool pricing". The SDK's `verifyReservePrice` reproduces
  // the node's tool-fee headroom from these, so the max_price recompute
  // reconciles and the gate's other bounds still run. Absent = no tool pricing.
  // A `zs_` key prices a node built-in, any other a vendor tool;
  // the catch-all covers only unnamed vendor tools.
  toolCallRatesMicroUsdc?: Record<string, number>
  vendorToolCatchAllMicroUsdc?: number
  vendorToolCallCap?: number
  vendorToolTokensPerCall?: number
  // Advisory capability + label fields (all undefined = the operator didn't
  // advertise it, distinct from an explicit false). Auto-discovered where the
  // runner exposes them (LM Studio) else operator-config-declared; `tags` is the
  // UNION of the model author's HuggingFace cardData.tags (auto-discovered from
  // the model's `source` repo) and any operator-config tags. Advisory like the
  // rate card — they never bind the operator for a request. Mirrors
  // `proto/go/inject/details.go::OperatorDetailsModel` (json `reasoning` /
  // `tool_use` / `tags`).
  reasoning?: ModelReasoning
  toolUse?: boolean
  tags?: string[]
  // Model taxonomy (family / size / quant / variant). Lean config+runner signal
  // on the bare list; HF-discovered values arrive via the deep path. Undefined
  // = the operator advertised none — use effectiveCoordinates() to fall back to
  // the name parser. Mirrors `OperatorDetailsModel.Coordinates` (json
  // `coordinates`).
  coordinates?: ModelCoordinates
  // Canonical source pointer — the operator's declared link to the public
  // artifact this model IS ("hf:org/model[@revision]"). The cross-operator
  // IDENTITY key: same `source` ⇒ same model, however each operator spelled the
  // wire id. Used for grouping/dedup, and parsed for taxonomy in preference to
  // the (arbitrary) wire id since it's the canonical name. Undefined for a
  // frontier-whitelisted/pre-feature model. Mirrors
  // `OperatorDetailsModel.Source` (json `source`). Advisory — never routing.
  source?: string
  // Identity for a closed-weights model with no `source` repo, whose wire id
  // two operators may spell differently ("grok-4.5", "x-ai/grok-4.5"). Present
  // only when `source` is empty. Advisory, never routing.
  canonicalId?: string
  // Whether the prompt is retained ANYWHERE once it leaves this device, and on
  // what evidence. Ordered strongest evidence first: "tee_attested" (local
  // weights in a TEE — nothing leaves the node and its own non-retention is
  // hardware-attested), "upstream_attested" (a TEE node that appraised its
  // upstream's front enclave — Tinfoil, an ACI/1 gateway — shown only on this
  // browser's verdict), "upstream_confirmed" (the upstream affirms zero
  // retention on every response and the node refuses any that doesn't — xAI),
  // "upstream_enforced" (the node pins a constraint the upstream can only
  // tighten, so a retaining endpoint is unroutable — OpenRouter), "no_upstream"
  // (local weights or a loopback runtime, no TEE), "operator_declared" (an
  // assertion the node cannot check).
  //
  // undefined means UNKNOWN, NEVER "retains" — a pre-field node, or an upstream
  // offering no guarantee the node can pin or check, which is the honest state
  // of most hosted passthroughs. Rendering absence as a warning claims
  // something the wire did not. An UNRECOGNIZED value is likewise unknown and
  // is dropped rather than displayed, so a node cannot mint its own reassuring
  // label — see isKnownRetention.
  //
  // TRUST CEILING, and it is not the one the ordering suggests: every tier
  // below "tee_attested" except "upstream_attested" describes the DESTINATION
  // only. "upstream_confirmed" says the upstream won't keep the prompt and says
  // nothing about whether the node logged it on the way past — which is why
  // "no_upstream", where the prompt never leaves the box, sorts BELOW three
  // tiers that ship it to a third party. Pair it with the TEE badge in any UI;
  // never present it alone as "private".
  //
  // GATES NOTHING and must not: node-authored with no peer corroboration,
  // unlike weightsDigest, so promoting on it rewards the boldest claim and
  // demoting on its absence penalizes every honest passthrough.
  retention?: string
  // On the lean list because the mismatch badge compares digests across
  // operators. A digest contradicting a ≥2-distinct-OWNER consensus only ever
  // demotes: to the tail (operators/weights-trust.ts), and out of Auto's
  // default-operator pick. It never gates admission or price. Absent = unknown,
  // not unverifiable.
  weightsDigest?: string
  // Gates nothing: no digest is the honest state of every hosted passthrough.
  weightsUnverifiable?: boolean
  // Deep-only: undefined until the `?expand=digest` drill-in runs.
  weightsUnverifiableReason?: string
  // How the digest was produced, deep-only. Ordered strongest-first and meant
  // to be RANKED: "node_supervised" (the node itself supervised the exec'd file
  // — provider:local), "runtime_attested" (the serving runtime reported the
  // artifact it loaded and states it verified that digest against its own disk
  // — the node hashed nothing, but the claim comes from the process actually
  // answering requests), "operator_declared" (operator-declared weights.files,
  // node hashed it, no supervisory tie to what's serving), or "operator_pinned"
  // (operator typed in a digest, ZERO local hashing — weakest,
  // indistinguishable from a value copied off a public repo's real checksum).
  // TRUST CEILING: none of these is unforgeable (proto's
  // `OperatorDetailsModel.WeightsDigestTrust` has the full discussion).
  weightsDigestTrust?: string
  // Whether the `source` repo publishes this exact digest, deep-only and
  // orthogonal to the tier. Read it WITH the tier, never alone: "matched"
  // proves the bytes are the repo's bytes only as far as the digest itself is
  // trustworthy, and an operator who can report a digest they don't serve can
  // report one the registry happens to publish. "mismatch" is a flag for a
  // human, not a fraud finding — a locally requantized copy mismatches
  // honestly. Neither value may ever PROMOTE an operator in routing: both are
  // node-authored, so rewarding them would favour the boldest claim (see
  // weights-trust.ts).
  weightsRegistryMatch?: string
  // Lets the UI link to the registry page that prints the claimed digest, the
  // one thing here a reader can go check. Display only. Never match on it — it
  // names the file in the REPO, and a runtime legitimately stores the same
  // bytes under a different local name.
  weightsRegistryPath?: string
  // The node's own serving runtime reported loading a DIFFERENT artifact than
  // the operator declared, so weightsDigest carries the runtime's value and the
  // tier is "runtime_attested". The sharpest signal in this block — copying a
  // digest off a public registry page defeats weightsRegistryMatch by
  // construction, but cannot silence the operator's own runtime. Still not
  // proof of dishonesty: pinning an original repo's digest while serving a
  // legitimate quantization of it conflicts honestly. Deep-only, late-filled.
  weightsDeclarationConflict?: boolean
}

// ModelInfo goes to the price gate as the SDK's ModelPricing, whose fields are
// all optional: a field renamed here would still compile and reach the gate as
// absent. This fails to compile unless every ModelPricing field is here by name.
export type ModelInfoPricing = Pick<ModelInfo, keyof ModelPricing>

// The one definition of "offers image tools", shared by the picker's badge, the
// catalog's comparator and the pipeline's tool-offer gate; it lives with the
// comparator in the SDK.
export { modelInfoOffersImageTools }

/** Shared by the picker's chips and the `<active_model>` system section.
 *  Content tags (`nsfw`, `uncensored`) are deliberately not capabilities: they
 *  are for users and never reach the prompt. */
export interface FunctionalCapability {
  key: 'vision' | 'generation' | 'edit' | 'image-tools' | 'reasoning' | 'tools'
  label: string
}

export function deriveFunctionalCapabilities(
  info: ModelInfo | null | undefined,
): FunctionalCapability[] {
  const caps: FunctionalCapability[] = []
  const hasVision = (info?.inputModalities ?? []).some(
    (m) => typeof m === 'string' && m.toLowerCase() === 'image',
  )
  if (hasVision) caps.push({ key: 'vision', label: 'Vision' })
  if (servesImageGen(info)) caps.push({ key: 'generation', label: 'Generation' })
  if (servesImageEdit(info)) caps.push({ key: 'edit', label: 'Edit' })
  if (modelInfoOffersImageTools(info)) caps.push({ key: 'image-tools', label: 'Image tools' })
  if (info?.reasoning?.supported === true) caps.push({ key: 'reasoning', label: 'Reasoning' })
  if (info?.toolUse === true) caps.push({ key: 'tools', label: 'Tools' })
  return caps
}

// servesImageGen / servesImageEdit centralize the dedicated-route ("serves
// /v1/images/{generations,edits}") eligibility signal. The explicit
// `servesImageGen` / `servesImageEdit` flag is authoritative (it makes a
// deliberately-free rate route, which carries a 0 rate, discoverable); a
// positive rate is the fallback. Structurally typed so the same rule applies
// to a ModelInfo, an ActiveOperatorBinding, or a catalog row.
export function servesImageGen(
  c:
    | {
        servesImageGen?: boolean | null
        imageRateMicroUsdc?: number | null
      }
    | null
    | undefined,
): boolean {
  if (!c) return false
  return c.servesImageGen === true || (c.imageRateMicroUsdc ?? 0) > 0
}

export function servesImageEdit(
  c:
    | {
        servesImageEdit?: boolean | null
        imageEditRateMicroUsdc?: number | null
      }
    | null
    | undefined,
): boolean {
  if (!c) return false
  return c.servesImageEdit === true || (c.imageEditRateMicroUsdc ?? 0) > 0
}

/** Unknown modalities stay permissive: the composer only warns. Not used for
 *  the attach picker, because a per-model `accept` is a hard gate on Android
 *  (attachments.ts). */
export function modelInfoAcceptsImageInput(info: ModelInfo | null | undefined): boolean {
  if (!info) return true
  if (servesImageEdit(info)) return true
  const mods = info.inputModalities ?? []
  if (mods.length === 0) return true
  return mods.some((m) => typeof m === 'string' && m.toLowerCase() === 'image')
}

/**
 * True when the model's OUTPUT is images — a dedicated image-generation/edit
 * model, as opposed to a chat model that merely offers in-loop image *tools*
 * (`modelInfoOffersImageTools`). Keyed on the declared `image` output modality,
 * the same signal the picker buckets rows by (Text vs Image). For these models
 * all output is priced per generation, not per token, so the detail flyout
 * shows image pricing only and suppresses the (meaningless) token table. An
 * undeclared modality set reads as not-image — a text model is the safe default.
 */
export function modelInfoOutputsImages(info: ModelInfo | null | undefined): boolean {
  return (info?.outputModalities ?? []).some(
    (m) => typeof m === 'string' && m.toLowerCase() === 'image',
  )
}

// usesImageRate / usesImageEditRate report the billing basis once the route is
// served. microUSDC rate is now the ONLY basis, so a served route is always
// rate-priced (a 0 rate means "free", not "no rate"). Kept as named predicates
// so call sites read intent; equivalent to servesImageGen / servesImageEdit.
export function usesImageRate(
  c:
    | {
        servesImageGen?: boolean | null
        imageRateMicroUsdc?: number | null
      }
    | null
    | undefined,
): boolean {
  return servesImageGen(c)
}

export function usesImageEditRate(
  c:
    | {
        servesImageEdit?: boolean | null
        imageEditRateMicroUsdc?: number | null
      }
    | null
    | undefined,
): boolean {
  return servesImageEdit(c)
}

/**
 * Route: `base` is what a request naming no size pays; `max` is the cap, or
 * `base` when uncapped, since the caller then picks the size and there is no
 * honest ceiling. Tool: `base` is clamped to the cap, because an operator that
 * capped below 1024² standard can't produce a standard image. Tools are never
 * free (the node rejects a zero rate). The route wins when both exist.
 */
export interface ImageModePrice {
  baseMicroUsdc: number
  maxMicroUsdc: number
  free: boolean
  kind: 'route' | 'tool'
}

export interface ModelImagePricing {
  generate: ImageModePrice | null
  edit: ImageModePrice | null
}

function imageModePrice(
  servesDedicated: boolean,
  dedicatedRate: number | null | undefined,
  toolBase: number | null | undefined,
  toolCap: number | null | undefined,
  dedicatedDefault?: number | null,
  dedicatedCap?: number | null,
): ImageModePrice | null {
  const pos = (v: number | null | undefined): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0
  if (servesDedicated) {
    // The representative price is the operator's default-size price when it
    // declares one; the raw rate is only a stand-in for "no size knobs
    // configured", where it IS what an unsized request costs. A pre-field node
    // sends neither companion and lands on the raw rate — the historical
    // single-price display.
    const ref = pos(dedicatedDefault) ? dedicatedDefault : dedicatedRate
    if (!pos(ref)) {
      return { baseMicroUsdc: 0, maxMicroUsdc: 0, free: true, kind: 'route' }
    }
    // An absent cap means the route is uncapped, not that it costs `ref` at
    // most — collapse to a single price rather than implying a ceiling. When a
    // cap IS advertised it is the true ceiling, so the representative price
    // clamps to it (same rule as the tool branch) and a range can never render
    // backwards.
    if (!pos(dedicatedCap)) {
      return { baseMicroUsdc: ref, maxMicroUsdc: ref, free: false, kind: 'route' }
    }
    return {
      baseMicroUsdc: Math.min(ref, dedicatedCap),
      maxMicroUsdc: dedicatedCap,
      free: false,
      kind: 'route',
    }
  }
  if (pos(toolCap)) {
    // The cap is the true ceiling — the highest a single image can cost. The
    // notional 1024²-standard base is clamped to it so we never display a price
    // above the ceiling: a pre-base node omits the base (→ cap), and a
    // sub-standard ceiling (Factor < 1, e.g. max_quality: low) makes the cap <
    // the notional base, where a 1024²-standard image isn't even producible.
    const ref = pos(toolBase) ? toolBase : toolCap
    const base = Math.min(ref, toolCap)
    return { baseMicroUsdc: base, maxMicroUsdc: toolCap, free: false, kind: 'tool' }
  }
  return null
}

/**
 * Resolves a model's per-mode image prices (generate / edit), each `null` when
 * the model offers no image surface for that mode. Single source of truth for
 * the picker's image-pricing table and the per-operator image-price cell so the
 * two can't drift on which surface (dedicated route vs in-loop tool) a price
 * comes from, or on the base-vs-cap range. Deliberately keeps generate and edit
 * SEPARATE — they're distinct tools/routes with distinct prices.
 */
export function modelImagePricing(info: ModelInfo | null | undefined): ModelImagePricing {
  return {
    generate: imageModePrice(
      servesImageGen(info),
      info?.imageRateMicroUsdc,
      info?.imageToolBaseMicroUsdc,
      info?.imageToolRateMicroUsdc,
      info?.imageDefaultMicroUsdc,
      info?.imageCapMicroUsdc,
    ),
    edit: imageModePrice(
      servesImageEdit(info),
      info?.imageEditRateMicroUsdc,
      info?.imageEditToolBaseMicroUsdc,
      info?.imageEditToolRateMicroUsdc,
      info?.imageEditDefaultMicroUsdc,
      info?.imageEditCapMicroUsdc,
    ),
  }
}

function normalizeKey(nodeBaseUrl: string): string {
  return nodeBaseUrl.replace(/\/+$/, '')
}

// Known `?expand=` field-group tokens for the per-model deep details probe
// (SPEC §3c "Deep model details"). `coordinates` = HF-discovered taxonomy;
// `digest` = verbose weights-integrity detail. Tokens compose.
export const DETAILS_EXPAND_COORDINATES = 'coordinates'
export const DETAILS_EXPAND_DIGEST = 'digest'

// The TanStack Query cache key for one (node, model, expand-set) deep-details
// drill-in. The base URL is normalized so a trailing-slash difference can't
// split the cache, and expand is sorted so callers requesting the same field
// groups in a different order share one entry.
export function modelDeepDetailsQueryKey(nodeBaseUrl: string, modelId: string, expand: string[]) {
  return [
    'operators',
    'details-deep',
    normalizeKey(nodeBaseUrl),
    modelId,
    [...expand].sort(),
  ] as const
}

// Per node, so it never touches the shared lean cache. Fail-open to null. It
// records nothing in the routing stores: a drill-in is one user's click, not a
// probe cycle. An answer `target` didn't sign for this request is a miss too, so
// a relay can't put a weights claim in the panel under the node's name.
export async function fetchModelDeepDetails(
  nodeBaseUrl: string,
  target: DetailsTarget,
  modelId: string,
  expand: string[],
  baseFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  hop?: RelayHop | null,
): Promise<ModelInfo | null> {
  try {
    const details = await fetchDetails({
      baseUrl: nodeBaseUrl,
      target,
      hop: hop ?? null,
      model: modelId,
      expand,
      fetch: baseFetch,
    })
    const m = details.models.find((x) => x.id === modelId)
    return m ? modelInfoFromDetails(details, m) : null
  } catch {
    return null
  }
}

// One model of a parsed advertisement. Operator-level fields are copied onto
// it, as catalog-rows.ts copies them, since the reserve and price gate receive
// a ModelInfo, not the node.
function modelInfoFromDetails(d: OperatorDetails, m: OperatorDetailsModel): ModelInfo {
  const info = modelInfoFrom(m)
  if (d.min_charge_output_tokens !== undefined || d.min_charge_microusdc !== undefined) {
    info.minChargeOutputTokens = d.min_charge_output_tokens
    info.minChargeMicroUsdc = d.min_charge_microusdc
  }
  if (
    d.max_tool_iterations !== undefined ||
    d.tool_headroom_per_iteration !== undefined ||
    d.proto_version !== undefined
  ) {
    info.maxToolIterations = d.max_tool_iterations
    info.toolHeadroomPerIteration = d.tool_headroom_per_iteration
    info.protoVersion = d.proto_version
  }
  return info
}

// zs-proto's parser has already dropped a model whose priced field is
// malformed. What stays here is the catalog's own reading: a zero image or
// vendor-tool figure is an omitted one (a free route says so with serves_*),
// and a coordinate of 0 is no coordinate.
function modelInfoFrom(m: OperatorDetailsModel): ModelInfo {
  const positive = (v: number | undefined) => (v !== undefined && v > 0 ? v : undefined)
  const info: ModelInfo = {
    inputModalities: m.input_modalities ?? [],
    outputModalities: m.output_modalities ?? [],
    inputUsdPer1m: m.input_rate_usd_per_1m,
    outputUsdPer1m: m.output_rate_usd_per_1m,
  }
  const set = <K extends keyof ModelInfo>(k: K, v: ModelInfo[K] | undefined) => {
    if (v !== undefined) info[k] = v
  }
  set('contextWindow', m.context_window)
  set('maxOutputTokens', m.max_output_tokens)
  set('cacheReadUsdPer1m', m.cache_read_rate_usd_per_1m)
  if (positive(m.long_context_threshold_tokens) !== undefined) {
    set('longContextThresholdTokens', m.long_context_threshold_tokens)
    set('longContextInputUsdPer1m', m.long_context_input_rate_usd_per_1m)
    set('longContextOutputUsdPer1m', m.long_context_output_rate_usd_per_1m)
    set('longContextCacheReadUsdPer1m', m.long_context_cache_read_rate_usd_per_1m)
  }
  set('imageRateMicroUsdc', positive(m.image_rate_micro_usdc))
  set('imageEditRateMicroUsdc', positive(m.image_edit_rate_micro_usdc))
  if (m.serves_image_gen === true) info.servesImageGen = true
  if (m.serves_image_edit === true) info.servesImageEdit = true
  set('imageToolRateMicroUsdc', positive(m.image_tool_rate_micro_usdc))
  set('imageEditToolRateMicroUsdc', positive(m.image_edit_tool_rate_micro_usdc))
  set('imageToolBaseMicroUsdc', positive(m.image_tool_base_micro_usdc))
  set('imageEditToolBaseMicroUsdc', positive(m.image_edit_tool_base_micro_usdc))
  set('imageDefaultMicroUsdc', positive(m.image_default_micro_usdc))
  set('imageEditDefaultMicroUsdc', positive(m.image_edit_default_micro_usdc))
  set('imageCapMicroUsdc', positive(m.image_cap_micro_usdc))
  set('imageEditCapMicroUsdc', positive(m.image_edit_cap_micro_usdc))
  set('toolCallRatesMicroUsdc', m.tool_call_rates_micro_usdc)
  set('vendorToolCatchAllMicroUsdc', positive(m.vendor_tool_catchall_micro_usdc))
  set('vendorToolCallCap', positive(m.vendor_tool_call_cap))
  set('vendorToolTokensPerCall', positive(m.vendor_tool_tokens_per_call))
  if (m.reasoning !== undefined) {
    const r: ModelReasoning = { supported: m.reasoning.supported }
    if (m.reasoning.allowed_efforts !== undefined) r.allowedEfforts = m.reasoning.allowed_efforts
    if (m.reasoning.default_effort !== undefined) r.defaultEffort = m.reasoning.default_effort
    info.reasoning = r
  }
  set('toolUse', m.tool_use)
  set('tags', m.tags)
  if (m.coordinates !== undefined) {
    const c = m.coordinates
    const coords: ModelCoordinates = {
      family: c.family,
      quantization: c.quantization,
      variant: c.variant,
      parameters: positive(c.parameters),
      activeParameters: positive(c.active_parameters),
    }
    if (Object.values(coords).some((v) => v !== undefined)) info.coordinates = coords
  }
  set('source', m.source)
  set('canonicalId', m.canonical_id)
  set('retention', m.retention)
  set('weightsDigest', m.weights_digest)
  set('weightsUnverifiable', m.weights_unverifiable)
  set('weightsUnverifiableReason', m.weights_unverifiable_reason)
  set('weightsDigestTrust', m.weights_digest_trust)
  set('weightsRegistryMatch', m.weights_registry_match)
  set('weightsRegistryPath', m.weights_registry_path)
  set('weightsDeclarationConflict', m.weights_declaration_conflict)
  return info
}

// effectiveCoordinates merges the operator's DECLARED coordinates (which win
// per field) over the heuristic name parse, so a model with no advertised
// coordinates still groups + chips from its id. Declared/HF values are
// authoritative; the parser is the gap-filler. Use this anywhere coordinates
// drive grouping, chips, or search.
export function effectiveCoordinates(info: ModelInfo | undefined, id: string): ModelCoordinates {
  // Parse the canonical `source` (e.g. "Qwen/Qwen2.5-7B-Instruct") when declared
  // — it's the authoritative repo id, far more reliable than an operator's
  // arbitrary wire id (e.g. an LM Studio key like "qwen2.5-7b") — else the id.
  const parseTarget = info?.source ? stripSourceScheme(info.source) : id
  const parsed = parseModelName(parseTarget)
  const declared = info?.coordinates
  // Variant is the one field where declared does NOT always win: HF discovery
  // sets it to the coarse base_model RELATION ("finetune"/"quantized"/…), so
  // when the id name-parses to a more specific label ("uncensored"/"instruct"/…)
  // prefer that. Every other field is declared-wins (config + HF are
  // authoritative; the parser only fills gaps).
  let variant = declared?.variant ?? parsed.variant
  if (declared?.variant && COARSE_VARIANTS.has(declared.variant.toLowerCase()) && parsed.variant) {
    variant = parsed.variant
  }
  return {
    family: declared?.family ?? parsed.family,
    parameters: declared?.parameters ?? parsed.parameters,
    activeParameters: declared?.activeParameters ?? parsed.activeParameters,
    quantization: declared?.quantization ?? parsed.quantization,
    variant,
  }
}

// The coarse base_model relation labels HF discovery emits as `variant` — a
// more specific name-parsed variant is preferred over these (see
// effectiveCoordinates).
const COARSE_VARIANTS = new Set(['finetune', 'quantized', 'adapter', 'merge'])

// The "@revision" MUST go, as Go's ParseRef strips it: the name parser keeps
// it, and two operators pinning different revisions of one repo would split
// into separate picker rows.
export function stripSourceScheme(source: string): string {
  const noScheme = source.startsWith('hf:') ? source.slice(3) : source
  const at = noScheme.indexOf('@')
  return at >= 0 ? noScheme.slice(0, at) : noScheme
}

// familyKey normalizes a coordinates' family into the case- AND
// org-independent grouping key — the shared "base family". Two ids cluster when
// they share a base across orgs (belt/gemma-4-26b vs google/gemma-4-26b) and
// across declared-vs-parsed case (HF "Qwen/Qwen2.5-7B" vs parsed
// "qwen/qwen2.5-7b" → both "qwen2.5-7b"), while staying distinct rows. Per
// model_identity.md: siblings "share a base family … but differ by org and
// variant." Empty when no family is known.
export function familyKey(coords: ModelCoordinates): string {
  const fam = (coords.family ?? '').trim().toLowerCase()
  if (!fam) return ''
  const slash = fam.lastIndexOf('/')
  return slash >= 0 ? fam.slice(slash + 1) : fam
}

// modelIdentityKey is the cross-operator "is this the same model?" key, layered
// strongest-evidence-first:
//
//   1. `weights_digest` — cryptographic PROOF the bytes match. Wins outright.
//   2. declared HF `source` repo — operator-ATTESTED, not proven. Used only when
//      no digest is published, which today is the norm for hosted-API and
//      passthrough upstreams (they serve no local weights file to hash). Compared
//      case-insensitively on the scheme- and revision-stripped repo, so a hosted
//      alias ("glm-5.2" advertising hf:zai-org/GLM-5.2) matches a passthrough
//      peer spelling the wire id "zai-org/GLM-5.2".
//   3. the node's frontier `canonicalId` — for a CLOSED-weights model that has
//      no HF repo (so no `source`): the whitelist canonical, e.g. "xai/grok-4.5",
//      lets two operators spelling the wire id differently ("grok-4.5" vs
//      "x-ai/grok-4.5") still unify. The node emits it only when `source` is
//      empty, so this tier is reached only for sourceless ids.
//   4. the raw wire id — the pre-existing behavior; two operators unify only on
//      a byte-identical id.
//
// The `digest:`/`src:`/`canonical:`/`id:` namespaces keep the tiers from
// colliding (a digest hex or repo id can never be mistaken for an unrelated wire
// id). Digest precedence is deliberate: a digest-bearing operator does NOT bucket
// with a source-only peer, so proof is never diluted by a claim. Likewise a
// sourced peer never buckets by the weaker `canonicalId` tier.
//
// This is the per-(operator, model) primitive. Both consumers vote it across a
// SET of operators rather than calling it once, because one operator's
// declaration must not speak for its peers — the SDK catalog's `rowIdentityKey` for
// the picker merge, `@txnlab/zerosignal/routing`'s `modelIdentityMatcher`
// (consensusDigestForModel / consensusSourceForModel / consensusCanonicalForModel)
// for the dispatch pool. Those two must stay in
// agreement (same tier order, and silence abstains rather than dissents) or the
// picker offers a provider failover can't reach; they are NOT literally the same
// call site, so changing the rule means changing both.
export function modelIdentityKey(wireId: string, info: ModelInfo | null | undefined): string {
  const digest = info?.weightsDigest
  if (digest) return `digest:${digest}`
  const source = info?.source
  if (source) return `src:${stripSourceScheme(source).toLowerCase()}`
  const canonical = info?.canonicalId
  if (canonical) return `canonical:${canonical.toLowerCase()}`
  return `id:${wireId}`
}
