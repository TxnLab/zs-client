/**
 * Module-level mirror of the user's resolved `(operator, model)`
 * selection — the seam non-React surfaces (the stream pipeline, the
 * conversation listeners) read from when composing a request.
 *
 * Mirrors the `session-tx-context` pattern: a small React component
 * (`SyncActiveOperatorBinding` in src/operators/sync-active-binding.tsx)
 * watches `useSelectedModel()` + `useOperatorCatalog()` and writes the
 * resolved binding here. The non-React side reads it synchronously at
 * request-compose time. Cleared to `null` when the selection is
 * incomplete or stale, so the chat-view's Send gate fires before any
 * fetch attempts a request without a destination.
 *
 * Only picker-bearing surfaces (`/chat`) populate this binding.
 */

import type { Operator as SelectionOperator } from '@txnlab/zs-proto/selection'
import type { ModelInfo } from '../stream/operator-details.ts'

export interface ActiveOperatorBinding {
  /** Operator id from the warm-session record (resolved against
   *  the catalog at the time of binding). */
  operatorId: bigint
  /** Node id within operatorId — the specific running endpoint this binding
   *  reserves against (operator/node split). baseUrl below is this node's; the
   *  pair (operatorId, nodeId) is the catalog-row key. */
  nodeId: bigint
  /** Model id from the warm-session record. */
  modelId: string
  /** Node's HTTP base URL — used as the `nodeUrl` for
   *  `/v1/zs/reserve` and as the OpenAI SDK's base URL. */
  baseUrl: string
  /** Probe-declared context window for this `(operator, model)` pair
   *  (`/v1/zs/details`'s `models[].context_window`). The composer
   *  meter and the pre-flight gate both read this — keeping the two
   *  axes aligned by construction. `null` when the probe hasn't
   *  reported one (no field on the wire) — gates suppress entirely
   *  in that case rather than fall back to a misleading env default. */
  contextWindow: number | null
  /** Probe-declared max output tokens for this `(operator, model)` pair
   *  (`/v1/zs/details`'s `models[].max_output_tokens`). Used as the
   *  worst-case completion reservation for the gate AND forwarded as
   *  `max_output_tokens` on every Responses request (the proxy's
   *  admission layer requires the field). `null` when the probe
   *  doesn't declare one — callers then fall back to the in-code
   *  `DEFAULT_MAX_OUTPUT_TOKENS` constant rather than an env knob. */
  maxOutputTokens: number | null
  /** Probe-declared output modalities for this `(operator, model)` pair
   *  (`/v1/zs/details`'s `models[].output_modalities`). The conversation
   *  listener reads this to route a user-message submission to either the
   *  Responses streaming path (text models) or `/v1/images/generations`
   *  (image-output models). Empty array means "no modality info on the
   *  wire" — treated identically to "text-only" (the historical default). */
  outputModalities: string[]
  /** Probe-declared input modalities for this `(operator, model)` pair
   *  (`/v1/zs/details`'s `models[].input_modalities`) — the input-side
   *  analogue of `outputModalities`. The conversation listener reads this to
   *  capability-gate the generated-image carry: a target that POSITIVELY
   *  declares no image input (non-empty AND excludes 'image') hard-rejects
   *  inlined `input_image` bytes, so the wire mapper suppresses the carry and
   *  degrades to the `[generated an image]` marker instead. Empty array means
   *  "no modality info on the wire" — treated as supported (upstream stays
   *  authoritative; the carry is never suppressed on missing info). */
  inputModalities: string[]
  /** microUSDC rate (one 1024²-standard image) for the dedicated gen / edit
   *  route — the only image billing basis. When non-null the image clients size
   *  the reserve via `imageprice.costMicroUSDC(rate, n, size, quality)` and send
   *  `image_n` / `image_size` / `image_quality` / `image_edit` on the reserve so
   *  the node sizes MaxPrice identically (OutputUsageType=Images). A served
   *  route may be free (0 rate); eligibility is the servesImage* bool below.
   *  Optional so older binding-shaped payloads (lightbox edit, slice actions)
   *  and test fixtures stay valid — every consumer reads it via `!= null` /
   *  `?? 0`. */
  imageRateMicroUsdc?: number | null
  imageEditRateMicroUsdc?: number | null
  /** Price-independent eligibility for the gen / edit route (details
   *  `serves_image_gen` / `serves_image_edit`). Authoritative "serves this
   *  route" signal — required to discover a deliberately-free rate route (whose
   *  0 rate is dropped on the wire). The rate-vs-factor basis is derived
   *  (`usesImageRate` = served && token factor 0), not read from the rate value.
   *  Optional so older binding-shaped payloads / test fixtures stay valid. */
  servesImageGen?: boolean
  servesImageEdit?: boolean
  /** Full probe-declared per-model capability envelope for this
   *  `(operator, model)` pair, or `null` when the probe hasn't resolved one.
   *  The individual scalar fields above are the request/gate hot-path reads
   *  (kept flat so those sites don't reach through an optional); this carries
   *  the REMAINDER the `<active_model>` system-prompt section needs — declared
   *  USD/1M rates, `toolUse`, `reasoning`, tags — without a second catalog
   *  lookup from the non-React compose path. Optional so older
   *  binding-shaped payloads / test fixtures stay valid. */
  modelInfo?: ModelInfo | null
  /** This selection is pinned to nodes THIS BROWSER has attested — the user
   *  picked the model's badged picker row. ORed with the global preference by
   *  `effectiveRequireTee`, which every dispatch gate reads in place of
   *  `getRequireTee`.
   *
   *  It rides the mirror rather than being re-derived at dispatch because the
   *  no-snapshot fallbacks read it straight off the binding they were handed
   *  (`effectiveRequireTee(binding)` in listeners.ts) — those are precisely the
   *  paths that skip `resolveDispatchCandidates`, so a pin living only in the
   *  candidate builder would be absent exactly where an unattested target is
   *  still reachable.
   *
   *  Note what this field does NOT protect: conversation compaction reads the
   *  mirror for its context window and DISPATCHES TO IT, consulting no gate at
   *  all. There the constraint holds one layer up — `useSelectedModel` never
   *  mirrors a pinned selection whose node is unattested (`representativeRowFor`),
   *  so the destination is already filtered by the time compaction sees it.
   *
   *  Auto-resolved bindings deliberately leave it unset: under Auto the router
   *  picks the target per prompt, so there is no badged row to honour and the
   *  global preference is the whole constraint. Optional for the same reason the
   *  fields above are — binding-shaped payloads and fixtures stay valid. */
  requireTee?: boolean
}

let active: ActiveOperatorBinding | null = null

export function setActiveOperatorBinding(binding: ActiveOperatorBinding | null): void {
  active = binding
}

export function getActiveOperatorBinding(): ActiveOperatorBinding | null {
  return active
}

/** Where an image-viewer edit runs again right now (`pickRerunBinding`), or null
 *  when nothing can. */
export type EditRerunResolver = (requireTee: boolean) => ActiveOperatorBinding | null

const NO_EDIT_RERUN: EditRerunResolver = () => null
let editRerun = NO_EDIT_RERUN

export function setEditRerunResolver(resolve: EditRerunResolver | null): void {
  editRerun = resolve ?? NO_EDIT_RERUN
}

export function resolveEditRerun(requireTee: boolean): ActiveOperatorBinding | null {
  return editRerun(requireTee)
}

// Module-level mirror of the full known operator set, projected onto the
// shared `selection.Operator` descriptor. The non-React relay sites (reserve,
// envelope inference POST, discovery probes) read this synchronously to build
// the relay candidate pool when privacy mode is on. It MUST be the full
// on-chain set (from `listOperators()`), not a reachability-filtered subset,
// so `selectRelay`'s cold-start fallback can still pick a relay before any
// probe has landed. Empty when no catalog snapshot has been mirrored yet
// (privacy off ⇒ never read).
let relayOperators: SelectionOperator[] = []

export function setRelayOperators(operators: SelectionOperator[]): void {
  relayOperators = operators
}

export function getRelayOperators(): SelectionOperator[] {
  return relayOperators
}

/** Test-only reset; production code uses `setActiveOperatorBinding(null)`. */
export function __resetActiveOperatorBindingForTests(): void {
  active = null
  editRerun = NO_EDIT_RERUN
  relayOperators = []
}
