import type {
  ResponseCreateParamsStreaming,
  ResponseOutputItem,
  Tool,
} from 'openai/resources/responses/responses'
import { getStreamEndpointConfig } from './config.ts'
import { verboseLogsEnabled } from '../lib/verbose-logs.ts'
import { recordOutgoingRequest } from './dev-request-log.ts'
import { diagnosticsEnabled } from '../diagnostics/enabled.ts'
import { diagnosticsStore } from '../diagnostics/store.ts'
import { createDiagnosticId } from '../diagnostics/report-store.ts'
import { recordJournalEvent } from '../diagnostics/journal.ts'
import type { ChatVendorId } from '../connectors/chat-allowlist.ts'
import type { SealTarget } from '../connectors/seal-gate.ts'
import type { ConnectorTurnBudget, TurnSpend } from '../connectors/turn-budget.ts'
import { scrubConnectorBody, scrubConnectorEvent } from '../connectors/diagnostics-scrub.ts'
import { ZsError } from '@txnlab/zerosignal'
import { defersFitToUpstream } from '@txnlab/zs-proto/wire'
import { fromZsError, ZsServerError } from './error-catalog.ts'
import type { CatalogRow } from '../operators/catalog.ts'
import type { RecheckedVerdict } from '../operators/tee-recheck.ts'
import { nodeBuiltinTools, nodeModelInfo } from '../operators/catalog-snapshot.ts'
import { reportSettle, requestClient, turnSession } from './zs-round.ts'
import {
  getMaxImagesPerRequest,
  ZS_IMAGE_GENERATION_TOOL,
  ZS_IMAGE_EDIT_TOOL,
} from './image-tool-budget.ts'
import { getWebSearchEnabled, isWebSearchTool, isWebToolOffered } from './web-search-toggle.ts'
import { getReasoningEffort } from './reasoning-effort.ts'
import {
  BOUND_VERSION_1,
  BOUND_VERSION_2,
  inputTokenBoundVersion,
  usesTightInputBound,
} from './reserve-sizing.ts'
import {
  clientToolDefinitions,
  firstRoundClientTools,
  isClientToolName,
  offeredClientTools,
  runClientToolLoop,
  type ClientTool,
  type ClientToolCall,
} from './client-tools.ts'
import { getCatalogSnapshot } from '../operators/dispatch-candidates.ts'
import {
  attestedUpstreamHost,
  connectorVerdictForNode,
  waitForConnectorVerdict,
  type ConnectorVerdict,
} from '../operators/tee-attestation.ts'
import { getActiveOperatorBinding } from '../operators/active-binding.ts'
import { isPrivacyEnabled } from '../operators/privacy-config.ts'
import { relayHopForInferenceOrThrow } from '../operators/relay-decision.ts'
import { effectiveRequireTee } from '../operators/routing-prefs.ts'
import { idToNumber } from '../operators/selection-adapter.ts'
import {
  ContextWindowExceededError,
  exceedsContextWindow,
  projectContextUsage,
} from '../chat/context-window.ts'
import type { ProxyUsageCost } from '../chat/cost-summary.ts'
import {
  demoteUnofferedToolCalls,
  appendToSystemMessage,
  stripInlineReasoningTags,
  truncateAtImitatedToolResult,
  type Annotation,
  type ImageMime,
  type ResponseItem,
  type WireInputItem,
  type ZsToolCallAction,
} from '../state/conversation/response-item.ts'

export type { ProxyUsageCost }

export { ContextWindowExceededError }

// Aliased so response-item.ts stays the one definition of the wire shape.
export type ChatMessage = WireInputItem

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

// Source of an `onUsage` emission: the response's own usage block ('sdk'),
// preempted by the operator-signed receipt ('receipt') once it verifies.
export type TokenUsageSource = 'sdk' | 'receipt'

// Payload the slice listener receives once a receipt verifies. Carries
// the operator-signed authoritative usage values plus the microUSDC charge,
// scoped to a single message id. UI rendering of these values is silent
// today; the values are pinned to
// the slice so a future renderer can read them off Redux state.
export interface VerifiedReceiptValues {
  // The reserved ticket the receipt settles. Every round of a client-tool
  // loop is its own ticket, so this is what a message's charges are summed
  // by, a repeat counted once.
  ticketId: string
  actualInputTokens: number
  actualOutputTokens: number
  // cachedInputTokens is the cached-read subset of actualInputTokens (billed at
  // the operator's discounted cache-read rate). 0 when the upstream reported no
  // cached count. Surfaced in the cost tooltip.
  cachedInputTokens: number
  microUsdcCharged: number
}

export interface RunStreamOptions {
  messages: ChatMessage[]
  // Optional floor for the defense-in-depth gate: the pinned `usageTokens`
  // from the last completed assistant turn (operator-signed receipt or
  // upstream usage frame) and the wire-shape messages that arrived after
  // that turn. The listener supplies these from the slice; pipeline-level
  // tests and any caller without slice access can omit them and the gate
  // falls back to a pure char-walk over `messages`. See
  // src/chat/context-window.ts:projectContextUsage.
  lastActualTokens?: number | null
  postActualMessages?: ChatMessage[]
  // Probe-declared context window for the active `(operator, model)`
  // pair, supplied by the slice listener from the active operator
  // binding. Same source the composer meter renders against — keeps the
  // two gates aligned. `null` / `undefined` skips the defense-in-depth
  // gate entirely (probe unresolved or absent on the wire).
  contextWindow?: number | null
  // User-set sampling params. null/undefined
  // ⇒ omit from the request so the operator default applies. The listener
  // supplies these from the per-profile keyed store on the primary chat
  // turn only — the summariser path stays on operator defaults.
  temperature?: number | null
  topP?: number | null
  onItemOpened: (args: { item: ResponseItem }) => void
  onTextDelta: (args: { itemId: string; delta: string }) => void
  onReasoningDelta: (args: { itemId: string; delta: string }) => void
  onToolCallDelta: (args: { itemId: string; delta: string }) => void
  onItemClosed: (args: { itemId: string }) => void
  // `action` must stay optional: pre-9.4 nodes omit it, as do rounds with
  // nothing to show (SPEC §5.3.1).
  onZsToolCallStatus?: (args: {
    itemId: string
    status: 'in_progress' | 'completed'
    action?: ZsToolCallAction
  }) => void
  // Source-site favicons off a tool round's `action.icons` (SPEC §5.3.1),
  // already validated and turned into `data:` URLs. A SEPARATE channel from
  // the action on purpose: message items are persisted verbatim, so an icon
  // hung on the item would write every site a user researched into IndexedDB.
  // The chat layer caches these per tab instead. See chat/favicon-store.ts.
  onSourceIcons?: (icons: Record<string, string>) => void
  // In-flight sampling progress for a server-side image tool round. Fires on
  // sealed `response.zs_image.progress` frames the operator emits between a
  // call's in_progress/completed status frames (itemId matches that pair).
  // value/max are the backend's step counter; node is an advisory stage
  // label. The listener drives a determinate loader off this.
  onImageProgress?: (args: { itemId: string; value: number; max: number; node?: string }) => void
  // Intermediate render frame (latent preview) for a server-side image tool
  // round. Fires on sealed `response.zs_image.partial` frames. b64 is
  // base64-encoded image bytes; mime its content type. The listener seats a
  // `data:` URL so the loader shows the image resolving.
  onImagePartial?: (args: { itemId: string; b64: string; mime?: string }) => void
  // URL-citation annotations attached to a TextItem mid-stream. Fires on
  // `response.output_text.annotation.added` SSE events. The OpenAI SDK's
  // typed event union does not include this frame today (parallel
  // situation to the zs_tool_call events), so the dispatcher matches
  // the type string before the typed switch in `runZsStream`.
  onAnnotationAdded?: (args: { itemId: string; annotation: Annotation }) => void
  onDone: () => void
  onError: (err: unknown) => void
  // Fires once when on-chain payment commits for this attempt (algod took the
  // open). The dispatch failover loop reads it as the point of no return —
  // failures before it fired are pre-payment and retryable on another
  // operator, anything after is terminal.
  onPaymentCommitted?: () => void
  // Reserve-phase in-flight signal. Fires as the pre-flight
  // reserve enters the network and once it returns HTTP 200, respectively, so
  // the listener can drive the "Reserving capacity…" pending copy and re-key the
  // elapsed timer to the post-reserve wait.
  onReserveStart?: () => void
  onReserveSuccess?: () => void
  signal: AbortSignal
  // Set by the summariser: Qwen-class templates wrap the rollup in a
  // `<tool_call>` when tools are offered, breaking the parse, and a reasoning
  // summary there is waste that thinking-mode models handle badly.
  suppressTools?: boolean
  suppressReasoning?: boolean
  onUsage?: (usage: TokenUsage, source?: TokenUsageSource) => void
  // `response.incomplete`. The turn still terminates `completed-clean`, since
  // a receipt follows; this is the footer's "cut off" signal.
  onIncomplete?: (args: { reason: string }) => void
  // A natural stop with nothing renderable, classically DeepSeek-R1 ending
  // mid-scratchpad without a `message` item. Client-derived, unlike
  // `onIncomplete`, but feeds the same footer notice.
  onEmptyCompletion?: () => void
  // Turn-level, unlike the per-round onEmptyCompletion: a client tool ran and
  // no round, the force-answer one included, produced a non-whitespace answer.
  // `reason` is the last tool's `unansweredReason`.
  onToolUnanswered?: (reason: string) => void
  // The tables query_table may run over this request, routed or whole
  // (`queryTables`, src/rag/apply-retrieval.ts). Their presence is what offers
  // the tool.
  tables?: readonly import('../tables/table.ts').ParsedTable[]
  // A client tool whose output is saved ran: the listener records the output on
  // the call's display `tool_call` item so later turns replay it.
  onClientToolOutput?: (args: {
    itemId: string
    callId: string
    name: string
    arguments: string
    output: string
  }) => void
  // A connector tool ran. Its output is never saved, but the call must still
  // leave a connector-named item on the message: that item is how later turns
  // know the conversation carries connector content
  // (connectors/connector-name.ts, messagesUseConnectors).
  onConnectorCallRun?: (args: {
    itemId: string
    callId: string
    name: string
    seatId?: string
  }) => void
  // A connector call ended without its result reaching the model: the user
  // denied it, didn't send its result, or didn't answer in time. The listener
  // records that outcome (a word, never content) on the call's item.
  onConnectorCallDecided?: (args: {
    seatId: string
    name: string
    decision: import('./client-tools.ts').CallDecision
  }) => void
  // A client tool ran: when the app started and finished it (StepTiming), for
  // the call's own item.
  onClientCallTimed?: (args: {
    seatId: string
    name: string
    startedAt: string
    endedAt: string
  }) => void
  // The assistant message this turn streams into: where connector prompts show.
  assistantMessageId?: string
  // Connectors this chat always allows (its `trustedConnectors`), and how to
  // save a new "Always allow in this chat". Ignored without the build flag.
  trustedConnectors?: readonly ChatVendorId[]
  onConnectorTrustChat?: (vendorId: ChatVendorId) => void
  // The conversation already called a connector tool, counted over every
  // message including compacted-out ones. Drives the connector guardrails
  // (connectors/guardrails.ts); ignored in builds without connectors.
  connectorTainted?: boolean
  // The history holds a connector call that actually ran (not declined or
  // held back), counted like the taint: the model is told those answers were
  // grounded (connectors/guardrails.ts, the history line).
  connectorHistory?: boolean
  // The connectors the user turned on for this conversation (its
  // `activeConnectors`). Only these can be offered; none means the turn is
  // built exactly as in a build without connectors. Ignored without the flag.
  activeConnectors?: readonly ChatVendorId[]
  // Fires once per round on a verified receipt. Callers pin the
  // authoritative `microUsdcCharged` onto the streaming-message slice.
  onReceipt?: (values: VerifiedReceiptValues) => void
  // A round's ticket, at its open and at its settle's submit: the listener
  // freezes the displayed balance between the two. The SDK's journal and
  // reconciler carry the ticket itself, so nothing here persists it.
  onTicketPaid?: (ticketId: string) => void
  // A paid round's events loop has ended, thrown or not: its settle submit
  // follows, so the listener times the window's bound from here.
  onRoundEnded?: (ticketId: string) => void
  onSettleSubmitted?: (info: { ticketId: string; txId: string }) => void
  // Tester-diagnostics capture: tag the diagnostic record with the
  // active conversation id so the `/debug` Request History
  // tab can filter by conversation. `null` is permitted (no active
  // conversation context, e.g. compaction summariser turn).
  conversationId?: string | null
  // Per-turn binding override. When supplied, the auto-mode router's resolved
  // (operator, model) wins over the module-level mirror for this turn
  // only. Other in-flight turns continue to read from their own
  // bindings; the module global isn't touched.
  bindingOverride?: import('../operators/active-binding.ts').ActiveOperatorBinding | null
}

export interface RunStreamMetrics {
  requestStart: number
  firstCharAt: number | null
  decryptMsP50: number | null
  decryptMsP95: number | null
  drainMs: number | null
  tokensReceived: number
  lastFrameAt: number | null
}

// Translate a wire-level `ResponseOutputItem` from
// `response.output_item.added` into the slice's narrower `ResponseItem`
// union. The slice only models text / reasoning / tool_call today;
// anything else (refusals, compaction items, computer-use calls, etc.)
// returns null and is ignored by the listener. When we wire a new item
// type in a future prompt, extend here alongside the slice union.
function translateOutputItem(item: ResponseOutputItem): ResponseItem | null {
  if (item.type === 'message') {
    // The message envelope itself carries no text yet; the text arrives
    // via output_text.delta against the same item id. Seat a TextItem
    // so deltas have somewhere to accumulate.
    return { type: 'text', id: item.id, text: '', annotations: [] }
  }
  if (item.type === 'reasoning') {
    return { type: 'reasoning', id: item.id, text: '' }
  }
  if (item.type === 'function_call') {
    const id = item.id ?? item.call_id
    if (!id) return null
    return {
      type: 'tool_call',
      id,
      name: item.name,
      arguments: item.arguments ?? '',
    }
  }
  return null
}

// zs image-tool marker item types (proto/go/tools/tool_effects.go).
const IMAGE_MARKER_ITEM_TYPES = new Set(['zs_image_generation_call', 'zs_image_edit_call'])
// The four mime forms the slice's ImageItem accepts; the node's
// `output_format` hint is a full mime string and we fall back to PNG for
// anything outside this set (or absent).
const KNOWN_IMAGE_MIMES = new Set<ImageMime>(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

// Pull every base64 image out of a `response.output_item.done` item when it's
// an image-tool marker, returning render-ready data URLs. Reads `results`
// (all images a single tool call produced) with a `result` fallback for older
// nodes that set only the first. Non-marker items / empty payloads → []. The
// node strips blank entries before marshalling, but we re-check defensively so
// a malformed frame can't inject an empty image.
function extractGeneratedImages(item: unknown): Array<{ mime: ImageMime; dataUrl: string }> {
  if (!item || typeof item !== 'object') return []
  const it = item as {
    type?: unknown
    result?: unknown
    results?: unknown
    output_format?: unknown
  }
  if (typeof it.type !== 'string' || !IMAGE_MARKER_ITEM_TYPES.has(it.type)) return []
  const b64s = Array.isArray(it.results)
    ? it.results.filter((r): r is string => typeof r === 'string' && r.length > 0)
    : typeof it.result === 'string' && it.result
      ? [it.result]
      : []
  if (b64s.length === 0) return []
  const mime: ImageMime =
    typeof it.output_format === 'string' && KNOWN_IMAGE_MIMES.has(it.output_format as ImageMime)
      ? (it.output_format as ImageMime)
      : 'image/png'
  return b64s.map((b64) => ({ mime, dataUrl: `data:${mime};base64,${b64}` }))
}

// Bounds on a tool-round action, mirroring the node's own (proto/go/tools/
// tool_action.go: 512-byte query, 20 sources, 2048-byte URLs).
//
// They are re-applied here rather than assumed, because SPEC §5.3.1 says in
// as many words that a consumer MUST NOT rely on the node-side rule — the
// frame comes from an operator the payer does not control. Unbounded, a
// single frame can seat thousands of chips in the DOM and persist arbitrary
// text into IndexedDB and the diagnostics buffer for the life of the
// conversation. Ours count UTF-16 units where the node counts bytes; these
// are display budgets, not a checksum, so approximate parity is the point.
const MAX_ACTION_QUERY_CHARS = 512
const MAX_ACTION_URL_CHARS = 2048
const MAX_ACTION_SOURCES = 20

// Normalize the `action` object off a `response.zs_tool_call.*` frame
// (proto 9.4+, SPEC §5.3.1). Returns undefined for anything it can't fully
// vouch for, so the strip falls back to its generic label rather than
// rendering a half-parsed frame. Every field is re-checked here because this is
// untrusted wire input: `query` is model-generated and `sources[]` comes from a third-party
// search backend.
function parseZsToolCallAction(raw: unknown): ZsToolCallAction | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const a = raw as { type?: unknown; query?: unknown; url?: unknown; sources?: unknown }
  if (a.type !== 'search' && a.type !== 'open_page') return undefined

  const action: ZsToolCallAction = { type: a.type }
  // The query is display text, so an over-long one clips. A URL is
  // actionable — a clipped one points at a different resource than the node
  // fetched — so it drops instead, same rule the node applies.
  if (typeof a.query === 'string' && a.query.length > 0) {
    action.query = a.query.slice(0, MAX_ACTION_QUERY_CHARS)
  }
  if (typeof a.url === 'string' && a.url.length > 0 && a.url.length <= MAX_ACTION_URL_CHARS) {
    action.url = a.url
  }
  if (Array.isArray(a.sources)) {
    // De-duplicated in first-seen order and capped, mirroring the node's
    // SourcesFromCitations — the renderer keys chips by URL, so a repeat
    // would also collide as a React key.
    const seen = new Set<string>()
    const sources: Array<{ url: string }> = []
    for (const s of a.sources) {
      if (sources.length >= MAX_ACTION_SOURCES) break
      const url = s && typeof s === 'object' ? (s as { url?: unknown }).url : undefined
      if (typeof url !== 'string' || url.length === 0 || url.length > MAX_ACTION_URL_CHARS) continue
      if (seen.has(url)) continue
      seen.add(url)
      sources.push({ url })
    }
    if (sources.length > 0) action.sources = sources
  }
  // A bare `{type}` with nothing to show is not worth seating — it would
  // make the renderer branch on an action that says nothing.
  if (!action.query && !action.url && !action.sources) return undefined
  return action
}

// The round's request: the body pinned to the attempt's node, which the
// listener chose, so the SDK routes to it alone and its failover stays the
// listener's. The image-tool budgets ride the body, where the SDK sizes the
// reserve from them. The SDK reads `provider` and drops it before sealing.
function pinnedBody(
  body: ResponseCreateParamsStreaming,
  node: string,
  budgets: { generation: number; edit: number },
): string {
  const toolBudgets = {
    ...(budgets.generation > 0 ? { zs_image_generation: { max_n: budgets.generation } } : {}),
    ...(budgets.edit > 0 ? { zs_image_edit: { max_n: budgets.edit } } : {}),
  }
  return JSON.stringify({
    ...body,
    ...(Object.keys(toolBudgets).length > 0 ? { tool_budgets: toolBudgets } : {}),
    provider: { only: [node], allow_fallbacks: false },
  })
}

// The ephemeral key the SDK would seal to for this node, as of the registry's
// last published cycle, which the catalog rows mirror.
function catalogSealKey(operatorId: bigint, nodeId: bigint): string | undefined {
  return catalogSealRow(operatorId, nodeId)?.ephemeralRecipient
}

function catalogSealRow(operatorId: bigint, nodeId: bigint): CatalogRow | undefined {
  return getCatalogSnapshot().find(
    (r) => r.operator.id === operatorId && r.operator.nodeId === nodeId,
  )
}

// A sealed frame's JSON object, or null for a frame that isn't one.
function parseFrame(data: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(data))
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function runZsStream(opts: RunStreamOptions): {
  metricsRef: { current: RunStreamMetrics }
} {
  const metrics: RunStreamMetrics = {
    requestStart: performance.now(),
    firstCharAt: null,
    decryptMsP50: null,
    decryptMsP95: null,
    drainMs: null,
    tokensReceived: 0,
    lastFrameAt: null,
  }
  const metricsRef = { current: metrics }

  ;(async () => {
    // Authority order: receipt > SDK response.completed. The operator-signed
    // receipt is verified at end-of-stream; once it has emitted, the
    // response's own usage block is dropped.
    let seenReceiptUsage = false
    const emitUsage = (usage: TokenUsage, source: TokenUsageSource) => {
      if (source === 'receipt') {
        seenReceiptUsage = true
      } else if (seenReceiptUsage) {
        return
      }
      opts.onUsage?.(usage, source)
    }

    const markFirstChar = () => {
      if (metrics.firstCharAt === null) {
        metrics.firstCharAt = performance.now()
        if (diagnosticId) {
          recordJournalEvent({
            category: 'request',
            type: 'request:first-chunk',
            conversationId: opts.conversationId ?? null,
            payload: { diagnosticId },
          })
        }
      }
    }

    // Hoisted so the catch arm can stamp terminal state on the same
    // diagnostic record the try-body started.
    let diagnosticId: string | null = null
    // Connector call item ids seen this turn, so their argument deltas can be
    // blanked in the diagnostics capture (connectors/diagnostics-scrub.ts).
    const connectorDiagIds = new Set<string>()

    try {
      // Resolve the endpoint config INSIDE the try so a throw here (no active
      // binding) routes to the catch's `opts.onError` instead of escaping this
      // detached async IIFE as an unhandled promise rejection, which would
      // strand the composer on "Waiting for the operator's response…" with the
      // error only in the console.
      const cfg = getStreamEndpointConfig(opts.bindingOverride ?? null)
      // The session the turn pays from. Each round checks it is still the
      // unlocked one, so a lock mid-turn ends the next round unpaid.
      const session = turnSession()

      // Backstop for callers that skip the composer gate; same floor and
      // window, so the two can't disagree. No window: the upstream decides.
      if (opts.contextWindow !== null && opts.contextWindow !== undefined) {
        const projection = projectContextUsage({
          lastActualTokens: opts.lastActualTokens ?? null,
          postActualMessages: opts.postActualMessages ?? [],
          fallbackMessages: opts.messages,
        })
        if (exceedsContextWindow(projection.projected, cfg.maxOutputTokens, opts.contextWindow)) {
          throw new ContextWindowExceededError()
        }
      }

      // Privacy mode with no eligible relay ends the turn here, before anything
      // is reserved, as a clean terminal error from the surrounding try. The
      // SDK's own reserve would refuse it too, but later and less legibly.
      relayHopForInferenceOrThrow({
        operatorId: idToNumber(cfg.operatorId),
        nodeId: idToNumber(cfg.nodeId),
      })
      // The node's tool catalog and this model's capabilities as the catalog
      // last saw them, up front, because the body's image-tool budgets (which
      // size the reserve) are offered only on the chat model's image-tool rates.
      //
      // `suppressTools` (summariser-input path) skips them entirely so we don't
      // advertise tools the summariser shouldn't be invoking (and forces the
      // image budget to 0). Chat turns continue to splice the full catalog.
      const modelInfo = opts.suppressTools
        ? null
        : nodeModelInfo(cfg.operatorId, cfg.nodeId, cfg.model)
      // ONLY an explicit false drops tools[] (saving the payer the definition
      // tokens, and dodging upstreams that 422). Unknown keeps them: most
      // capable models never advertise tool_use, and nil ≠ false.
      const modelSupportsTools = modelInfo?.toolUse !== false
      const zsTools =
        opts.suppressTools || !modelSupportsTools
          ? []
          : nodeBuiltinTools(cfg.operatorId, cfg.nodeId)

      // The Settings budget caps images per image tool. Unlike the free
      // built-ins, an image tool is offered only with a positive per-image
      // rate, the one billing basis: at a zero rate the node refuses the call
      // mid-loop and wastes a round.
      const maxImages = opts.suppressTools ? 0 : getMaxImagesPerRequest()
      // Web tools (zs_web_search / zs_web_read / zs_image_search) are free
      // built-ins spliced unconditionally, but a privacy-conscious user can turn
      // them off (Settings → Web search) to keep outbound queries/URLs off the
      // wire. suppressTools (summarizer path) already drops everything.
      const webSearchEnabled = opts.suppressTools ? false : getWebSearchEnabled()
      // User-selected reasoning depth for this turn. Sent as `reasoning.effort`
      // ONLY when the bound model still advertises it (allowedEfforts) — a value
      // carried over from a previously-selected model is treated as unset rather
      // than sent and rejected by a strict upstream. Omitted entirely on the
      // summariser path (suppressReasoning drops the whole reasoning block).
      const storedReasoningEffort = opts.suppressReasoning ? null : getReasoningEffort()
      const reasoningEffort =
        storedReasoningEffort !== null &&
        (modelInfo?.reasoning?.allowedEfforts?.includes(storedReasoningEffort) ?? false)
          ? storedReasoningEffort
          : null
      // The node adds max_n × cap to MaxPrice from the image_tool_budget counts,
      // which are always sent; nothing folds into max_output_tokens.
      const genRate = modelInfo?.imageToolRateMicroUsdc ?? 0
      const editRate = modelInfo?.imageEditToolRateMicroUsdc ?? 0
      const offerGenTool =
        maxImages > 0 && genRate > 0 && zsTools.some((t) => t.type === ZS_IMAGE_GENERATION_TOOL)
      const offerEditTool =
        maxImages > 0 && editRate > 0 && zsTools.some((t) => t.type === ZS_IMAGE_EDIT_TOOL)
      const imageToolBudget = offerGenTool ? maxImages : 0
      const imageEditToolBudget = offerEditTool ? maxImages : 0
      // The connector guardrails (connectors/guardrails.ts) are decided HERE,
      // once per attempt, against the node and model this attempt seals to, so
      // a failover is re-decided from scratch and nothing below can offer what
      // this block refused. Every round reuses this attempt's tools. It all
      // runs before any payment, so a refusal is an ordinary pre-payment failure
      // the dispatch loop can fail over from. The composer's estimate reads the
      // same definitions cache (use-low-balance.ts).
      let connectorTools: ClientTool[] = []
      // A connector turn's shared budget (connectors/turn-budget.ts): rounds,
      // calls, result size, tool time and spend. Null on every other turn,
      // which keeps today's 3 rounds. Typed by assertion: it is assigned in a
      // callback, which control-flow narrowing can't see.
      let turnBudget = null as ConnectorTurnBudget | null
      let turnSpend = null as TurnSpend | null
      let connectorMaxRounds: number | undefined
      // Whether this attempt's rounds carry operator built-ins (their reserve
      // adds tool-loop headroom). Predicted for the round-1 spend guard, then
      // set from the wire tools.
      let roundsCarryServerTools = false
      // Which advertised operator built-in rides this attempt's tools[]. One
      // predicate for the wire and for the round-1 spend guard's prediction
      // of it, so the guard prices the rounds the wire will send.
      const builtinRides = (type: string, connectorSuppressed: boolean) =>
        type === ZS_IMAGE_GENERATION_TOOL
          ? offerGenTool
          : type === ZS_IMAGE_EDIT_TOOL
            ? offerEditTool
            : isWebToolOffered(type, { webSearchEnabled, connectorSuppressed })
      let connectorSuppressed = false
      // What the model is told about capabilities this attempt withholds
      // (guardrails.ts, connectorStatusLines); '' in every chat that never
      // turned a connector on, whose body stays byte-identical.
      let connectorStatus = ''
      // Set once a review card claims an attested destination (1i); the seal
      // gate then holds every later key to that claim, switch on or off.
      let attestedReviewShown = false
      // Whether connector content may be sealed to a node's key, which the SDK
      // asks before every seal (connectors/seal-gate.ts). Unset without
      // connectors.
      let admitNode: ((op: SealTarget, signal?: AbortSignal) => Promise<boolean>) | undefined
      // The verdict the gate last refused in the current round, and the error
      // that says so.
      let sealRefusal: ConnectorVerdict | null = null
      let sealRefusalError: ((v: ConnectorVerdict) => ZsServerError) | undefined
      if (import.meta.env.VITE_ZS_CONNECTORS === '1') {
        // Not caught: a turn whose guardrails can't be evaluated must not go out.
        const guard = await import('../connectors/guardrails.ts')
        const switches = guard.getGuardSwitches()
        const tainted = opts.connectorTainted ?? false
        // On in this chat AND connected here: a chat's list can name a vendor
        // this profile has no connection for, which asks for nothing.
        const listed = opts.activeConnectors ?? []
        const active =
          listed.length === 0
            ? []
            : await import('../connectors/chat-connectors.ts')
                .then((m) => m.connectedConnectors(listed))
                .catch(() => [])
        const requested = active.length > 0
        // The registry's re-check of this node, when the turn made one below.
        // It is about one key; the seal gate takes it only for that key.
        let rechecked: RecheckedVerdict | undefined
        // Judged again at every seal, on the key the SDK seals to: up while
        // connector content may ride under the switch or an attested claim.
        const { connectorSealGate } = await import('../connectors/seal-gate.ts')
        admitNode = connectorSealGate({
          required: () =>
            attestedReviewShown ||
            (guard.getGuardSwitches().attestedOnly && (tainted || connectorTools.length > 0)),
          verdict: (target, signal) =>
            rechecked !== undefined &&
            target.operatorId === cfg.operatorId &&
            target.nodeId === cfg.nodeId &&
            target.recipient === rechecked.recipient
              ? Promise.resolve(rechecked.verdict)
              : waitForConnectorVerdict(
                  getCatalogSnapshot,
                  target,
                  guard.CONNECTOR_VERDICT_WAIT_MS,
                  signal,
                ),
          onRefused: (v) => {
            sealRefusal = v
          },
        })
        // A round the gate refused fails in the SDK as no_tee_capacity, which
        // would read as "model unavailable": it says what happened instead.
        sealRefusalError = (v) =>
          new ZsServerError(
            v === 'missing'
              ? { code: 'connector_attestation_pending', message: guard.SEAL_PENDING_COPY }
              : { code: 'connector_attested_required', message: guard.SEAL_REFUSED_COPY },
          )
        // The key the first round will be sealed to, as the SDK's registry
        // reads it from these same rows. A getter, since a key can land while
        // the turn waits on it (a row warm-started after a reload has none).
        const sealTargetNow = () => ({
          operatorId: cfg.operatorId,
          nodeId: cfg.nodeId,
          recipient: catalogSealKey(cfg.operatorId, cfg.nodeId) ?? '',
        })
        let sealTarget = sealTargetNow()
        let verdict = connectorVerdictForNode(getCatalogSnapshot(), sealTarget)
        // The rows the verdict was read from, for the review card's host.
        let verdictRows: readonly CatalogRow[] = getCatalogSnapshot()
        // A reload, a key rotation or a cycle that missed the node leaves its
        // key unchecked until the next cycle. Where the switch would act on
        // it, have the registry check the node now rather than refuse or
        // withhold one about to qualify. Still before any payment.
        if (verdict === 'missing' && switches.attestedOnly && (requested || tainted)) {
          const { recheckConnectorVerdict } = await import('../operators/tee-recheck.ts')
          rechecked = await recheckConnectorVerdict(
            { operatorId: cfg.operatorId, nodeId: cfg.nodeId },
            guard.CONNECTOR_VERDICT_WAIT_MS,
            opts.signal,
          )
          if (rechecked !== undefined) {
            verdict = rechecked.verdict
            verdictRows = [rechecked.row]
            sealTarget = { ...sealTarget, recipient: rechecked.recipient }
          } else {
            // Nothing to judge; a cycle may have published meanwhile.
            sealTarget = sealTargetNow()
            verdictRows = getCatalogSnapshot()
            verdict = connectorVerdictForNode(verdictRows, sealTarget)
          }
        }
        const decision = guard.decideConnectorGuardrails({
          requested,
          tainted,
          modelId: cfg.model,
          modelSupportsTools,
          suppressTools: opts.suppressTools ?? false,
          verdict,
          switches,
        })
        let reconnectNeeded = false
        let balanceShort = false
        const boundVersion = usesTightInputBound(modelInfo?.protoVersion)
          ? BOUND_VERSION_2
          : BOUND_VERSION_1
        if (decision.gatesPass) {
          connectorTools = await import('../connectors/chat-connectors.ts')
            .then(async (m) => {
              const { createTurnSpend } = await import('../connectors/turn-spend.ts')
              const images = [
                ...(offerGenTool ? [{ perImageMicroUsdc: genRate, images: maxImages }] : []),
                ...(offerEditTool ? [{ perImageMicroUsdc: editRate, images: maxImages }] : []),
              ]
              turnSpend = createTurnSpend({
                modelInfo,
                contextWindow: opts.contextWindow ?? null,
                maxOutputTokens: cfg.maxOutputTokens,
                image: images.length > 0 ? { perTool: images } : null,
                carriesTools: () => roundsCarryServerTools,
              })
              turnBudget = m.createConnectorTurnBudget({
                contextWindow: opts.contextWindow ?? null,
                maxOutputTokens: cfg.maxOutputTokens,
                boundVersion,
                defersFit: defersFitToUpstream(modelInfo?.protoVersion),
                spend: turnSpend,
              })
              connectorMaxRounds = m.CONNECTOR_MAX_ROUNDS
              const tools = await m.connectorToolsForTurn(
                active,
                {
                  conversationId: opts.conversationId ?? null,
                  chatTrusted: opts.trustedConnectors ?? [],
                  onTrustChat: opts.onConnectorTrustChat,
                  // 1i: on an attested node the operator can't read connector
                  // content, whatever the switch says; the switch only refuses.
                  attested: guard.attestedDestination(
                    verdict,
                    attestedUpstreamHost(verdictRows, sealTarget),
                  ),
                  onAttestedReview: () => {
                    attestedReviewShown = true
                  },
                },
                turnBudget,
              )
              // Only feeds the status line: never costs the turn its tools.
              try {
                const view = m.connectorToolsStore.getView()
                reconnectNeeded = active.some((v) => view[v].status === 'needs-reconnect')
              } catch {
                reconnectNeeded = false
              }
              return tools
            })
            // A chunk that fails to load must cost the turn its connectors,
            // not the turn itself.
            .catch(() => [])
          // A lookup costs a round and its answer another, and a round that
          // can't be paid after one that was is a charge with no answer. So a
          // balance that can't cover two rounds of this size offers no
          // lookups this attempt (the model is told why). Still before any
          // payment. The later rounds are checked before each tool phase
          // (turn-budget.ts). An unreadable balance fails open, as the
          // post-reserve check does.
          if (connectorTools.length > 0 && turnSpend) {
            const spend: TurnSpend = turnSpend
            const suppressedIfOffered = guard.webToolsSuppressed(switches, tainted, true)
            roundsCarryServerTools = zsTools.some((t) => builtinRides(t.type, suppressedIfOffered))
            const bound = inputTokenBoundVersion(
              new TextEncoder().encode(
                JSON.stringify({
                  model: cfg.model,
                  input: opts.messages,
                  max_output_tokens: cfg.maxOutputTokens,
                  tools: [
                    ...zsTools.map((t) => ({ type: t.type })),
                    ...connectorTools.map((t) => t.definition),
                  ],
                }),
              ),
              boundVersion,
            )
            const spendable = await spend.spendable()
            if (spendable !== null && spendable < 2n * spend.roundCost(bound)) {
              connectorTools = []
              turnBudget = null
              balanceShort = true
              recordJournalEvent({
                category: 'request',
                type: 'request:connector-balance-short',
                conversationId: opts.conversationId ?? null,
                payload: {},
              })
            }
          }
        }
        connectorSuppressed = guard.webToolsSuppressed(switches, tainted, connectorTools.length > 0)
        // Not for the summariser: it answers no user, and has no tools to miss.
        if (!(opts.suppressTools ?? false)) {
          connectorStatus = guard.connectorStatusBlock(
            guard.connectorStatusLines({
              reason: decision.reason,
              requested,
              tainted,
              webSuppressed: connectorSuppressed,
              webWouldBeOffered: webSearchEnabled && zsTools.some((t) => isWebSearchTool(t.type)),
              reconnectNeeded,
              privateNodeAvailable:
                decision.reason === 'not-attested' &&
                guard.privateNodeAvailable(getCatalogSnapshot()),
              connectorToolsOffered: connectorTools.length > 0,
              connectorHistory: opts.connectorHistory ?? false,
              balanceShort,
            }),
          )
        }
        if (requested || tainted) {
          guard.recordGuardDecision(opts.conversationId ?? null, {
            ...decision,
            modelId: cfg.model,
            connectorToolsOffered: connectorTools.length > 0,
            webToolsSuppressed: connectorSuppressed,
          })
        }
        if (decision.refuseTurn) {
          // Unchecked isn't a judgement: its own code, so the card can say
          // "not checked yet" and offer a retry the same node will pass.
          const pending = decision.attestedGate === 'missing'
          throw new ZsServerError({
            code: pending ? 'connector_attestation_pending' : 'connector_attested_required',
            message: pending ? guard.TAINTED_PENDING_COPY : guard.TAINTED_REFUSAL_COPY,
          })
        }
      }
      const clientTools = offeredClientTools(
        {
          suppressTools: opts.suppressTools ?? false,
          modelSupportsTools,
          hasTables: (opts.tables?.length ?? 0) > 0,
        },
        connectorTools,
      )

      // The binding this attempt's rounds go to.
      const clientBinding = opts.bindingOverride ?? getActiveOperatorBinding()
      const node = `${idToNumber(cfg.operatorId)}:${idToNumber(cfg.nodeId)}`
      // The selection's requirement, or the candidate's own when it carries one.
      // Read per round: the active selection may have changed during a pause,
      // and the SDK's re-probe takes a new key only if it meets this.
      const requireTeeNow = () =>
        effectiveRequireTee(getActiveOperatorBinding()) || effectiveRequireTee(clientBinding)

      // Round 1's tools[] is decided here, so this is where a replayed call
      // whose tool isn't offered becomes an app record; later rounds spread
      // this input. Cast because the SDK's `ResponseInput` is narrower than our
      // wire shape (our `Annotation`).
      const input = demoteUnofferedToolCalls(
        connectorStatus === ''
          ? opts.messages
          : appendToSystemMessage(opts.messages, connectorStatus),
        new Set(firstRoundClientTools(clientTools).map((t) => t.definition.name)),
      ) as unknown as ResponseCreateParamsStreaming['input']

      // SPEC §3d (bare-shape wire rule): outgoing tools[] entries for
      // zs tools carry only `type`. The proto-side rewriter is
      // authoritative for name / description / parameters; any extra
      // fields the cached descriptor holds are for human-readable UI
      // surfaces (settings labels, activity-strip hovers) and do not
      // reach the upstream LLM. Image tools are dropped unless budgeted +
      // priced above (the budget rides the ticket, so an advertised-but-
      // unbudgeted image tool would only get the model's call refused).
      const wireTools = zsTools
        .filter((t) => builtinRides(t.type, connectorSuppressed))
        .map((t) => ({ type: t.type }))
      roundsCarryServerTools = wireTools.length > 0

      // The Responses API request body. Hoisted to a named const so the
      // dev-only inspector below — and, when dev controls are enabled,
      // the `[zs/request]` console.debug — surface the exact payload
      // that goes on the wire.
      const requestBody: ResponseCreateParamsStreaming = {
        model: cfg.model,
        input,
        stream: true,
        // zs-proxy's admission layer rejects requests without a
        // concrete output-token ceiling. The value is probe-derived
        // (or falls back to DEFAULT_MAX_OUTPUT_TOKENS in code) — never
        // env-sourced any more, so a missing Vercel env var can't
        // silently substitute a wrong number.
        max_output_tokens: cfg.maxOutputTokens,
        // User-set sampling params, omitted unless explicitly set (null/
        // undefined ⇒ operator default applies). See
        // stream/text-generation-params.ts.
        ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
        ...(opts.topP != null ? { top_p: opts.topP } : {}),
        // The SDK's `Tool` union doesn't know about `zs_*` types —
        // the node accepts them verbatim and the proto-side rewriter
        // dispatches on the `type` prefix. Localized cast. Offered client-executed
        // function tools (full schema, not bare-shape) follow the operator
        // builtins.
        ...(() => {
          const tools = [...wireTools, ...clientToolDefinitions(firstRoundClientTools(clientTools))]
          return tools.length > 0 ? { tools: tools as unknown as Tool[] } : {}
        })(),
        // No opt-out: an `'off'` knob silently killed the reasoning UX and
        // nothing ever needed it. A backend that chokes on this wants
        // per-operator detection via `/v1/zs/details`, not a deploy-wide
        // switch. Cast because allowedEfforts is an open list ("off", "on"),
        // wider than the SDK's union; the node forwards it as-is.
        ...(opts.suppressReasoning
          ? {}
          : {
              reasoning: {
                summary: 'auto',
                ...(reasoningEffort !== null ? { effort: reasoningEffort } : {}),
              } as ResponseCreateParamsStreaming['reasoning'],
            }),
      }

      // Deliberately NOT behind `import.meta.env.DEV`: production captures
      // too, for the reports users choose to send.
      const captureEnabled = diagnosticsEnabled()
      diagnosticId = captureEnabled ? createDiagnosticId() : null
      if (captureEnabled && diagnosticId) {
        diagnosticsStore.enqueue({
          id: diagnosticId,
          capturedAt: Date.now(),
          conversationId: opts.conversationId ?? null,
          request:
            import.meta.env.VITE_ZS_CONNECTORS === '1'
              ? scrubConnectorBody(requestBody)
              : requestBody,
          responseEvents: [],
          terminalState: null,
        })
        recordJournalEvent({
          category: 'request',
          type: 'request:start',
          conversationId: opts.conversationId ?? null,
          payload: {
            diagnosticId,
            model:
              typeof (requestBody as { model?: unknown }).model === 'string'
                ? (requestBody as { model: string }).model
                : null,
          },
        })
      }
      // The `import.meta.env.DEV` literal first, so the build drops this
      // branch and `dev-request-log.ts` from production.
      if (import.meta.env.DEV) {
        recordOutgoingRequest({ capturedAt: Date.now(), ...requestBody })
        if (verboseLogsEnabled()) console.debug('[zs/request] POST /v1/responses', requestBody)
      }

      // The raw iterator, not `responses.stream(...)`: that helper throws
      // "When snapshot hasn't been set yet…" on any event before
      // response.created, and nodes send `response.zs_tool_call.in_progress`
      // first on tool-first turns.
      // A model can write a result block into its answer instead of calling the
      // tool — a fabricated result (it learned the shape from conversations
      // replayed before saved results moved out of assistant text). Journalled
      // once per turn so a browser test can catch it; the renderer cuts the
      // answer there and says so (truncateAtImitatedToolResult).
      let imitationRecorded = false
      // Whether an earlier round of this turn answered. A blank follow-up to a
      // round that did isn't a turn that returned nothing, so it gets no notice.
      let turnAnswered = false
      // One inference round: one SDK turn (its own reserve → pay → settle),
      // drained to its end. Returns every client-tool call the model made, so
      // the client-tool loop below can execute them and run a follow-up round.
      const runRound = async (
        roundBody: ResponseCreateParamsStreaming,
      ): Promise<{ clientCalls: ClientToolCall[]; answered: boolean }> => {
        const clientCalls: ClientToolCall[] = []
        // Turn-completion signal for the client-tool loop: did this round
        // produce a REAL answer the user can read? Accumulate visible answer text
        // so a whitespace-only "\n" message counts as NOT an answer, and latch
        // any non-text renderable answer (image, server tool) separately. The
        // client-tool `function_call` is deliberately excluded — it is not an answer.
        // Read after the round to decide the no-answer notice; see the
        // client-tool loop below.
        let answerText = ''
        let producedAnswerOutput = false

        // A closed item: the round's client-tool calls, its generated images,
        // and its real-answer accounting.
        const closeItem = (itemId: string, item: ResponseOutputItem): void => {
          // A closed item is a non-text answer unless it's reasoning, a
          // `message` (its text is accumulated via output_text.delta into
          // answerText), or a client-tool `function_call` (a lookup, not an
          // answer). Images and other renderables fall through to true.
          if (
            item.type !== 'reasoning' &&
            item.type !== 'message' &&
            !(item.type === 'function_call' && isClientToolName(item.name))
          ) {
            producedAnswerOutput = true
          }
          // Client-executed tool call: capture it so the client-tool loop can
          // run it locally — every call in the round, in order. The call also
          // surfaced as a display `tool_call` item via translateOutputItem (same
          // id rule, so a saved output lands on it); only a saved output ever
          // replays on a later turn.
          if (item.type === 'function_call' && isClientToolName(item.name)) {
            clientCalls.push({
              name: item.name,
              callId: item.call_id,
              arguments: item.arguments ?? '',
              itemId: item.id ?? item.call_id,
            })
          }
          // An image tool's marker item (proto MarshalImageMarkerItem) never
          // opened a seat (translateOutputItem drops its `added` twin), so its
          // images land as generated ImageItems instead of closing one.
          const generated = extractGeneratedImages(item)
          if (generated.length > 0) {
            for (const img of generated) {
              opts.onItemOpened({
                item: {
                  type: 'image',
                  id: crypto.randomUUID(),
                  mime: img.mime,
                  dataUrl: img.dataUrl,
                  source: 'generated',
                },
              })
            }
            return
          }
          if (itemId) opts.onItemClosed({ itemId })
        }

        // The balance this round's spend checks decide on.
        const zs = await requestClient(session, opts.signal)
        await zs.spendGuard.refresh()
        sealRefusal = null
        const stream = zs.client.stream(
          {
            endpoint: '/v1/responses',
            body: pinnedBody(roundBody, node, {
              generation: imageToolBudget,
              edit: imageEditToolBudget,
            }),
            requireTee: requireTeeNow(),
            relay: isPrivacyEnabled() ? 'required' : 'off',
            ...(admitNode ? { admitNode } : {}),
          },
          opts.signal,
        )
        // The last sealed frame, read again for the one thing the SDK's events
        // leave out: an image round's stage label.
        let lastFrame: Uint8Array | null = null
        let end: { incompleteReason: string; empty: boolean } = {
          incompleteReason: '',
          empty: false,
        }
        let reserveStarted = false
        // Whether the node's receipt arrived, checked out or not.
        let receipted = false
        let paidTicketId: string | null = null

        try {
          for await (const e of stream.events()) {
            switch (e.type) {
              case 'reserve.started':
                // A retried reserve is still the round's one reserve phase.
                if (!reserveStarted) {
                  reserveStarted = true
                  opts.onReserveStart?.()
                }
                break
              case 'reserve.succeeded':
                opts.onReserveSuccess?.()
                break
              case 'payment.committed':
                paidTicketId = e.ticketId
                opts.onPaymentCommitted?.()
                opts.onTicketPaid?.(e.ticketId)
                break
              case 'receipt.violated':
                // The SDK has filed the protest; nothing is charged.
                receipted = true
                console.warn('[zs/receipt] receipt failed its checks', {
                  violation: e.violation,
                  protestTxId: e.protestTxId,
                })
                break
              case 'receipt.verified': {
                receipted = true
                const r = e.receipt
                emitUsage(
                  {
                    promptTokens: r.actual_input_count,
                    completionTokens: r.actual_output_count,
                    totalTokens: r.actual_input_count + r.actual_output_count,
                  },
                  'receipt',
                )
                opts.onReceipt?.({
                  ticketId: r.ticket_id,
                  actualInputTokens: r.actual_input_count,
                  actualOutputTokens: r.actual_output_count,
                  cachedInputTokens: r.cached_input_count,
                  microUsdcCharged: r.amount_charged,
                })
                break
              }
              case 'frame': {
                metrics.lastFrameAt = performance.now()
                metrics.tokensReceived += 1
                if (!e.sealed) break
                lastFrame = e.data
                // Tester-diagnostics capture: every sealed frame onto the
                // in-progress record's `responseEvents[]`. The store's
                // `update` is a no-op if the record has already been evicted
                // mid-stream (buffer-full case while another turn is running).
                if (diagnosticId) {
                  const ev = parseFrame(e.data)
                  if (ev === null) break
                  const captured =
                    import.meta.env.VITE_ZS_CONNECTORS === '1'
                      ? scrubConnectorEvent(ev, connectorDiagIds)
                      : ev
                  diagnosticsStore.update(diagnosticId, (r) => {
                    r.responseEvents.push(captured)
                  })
                }
                break
              }
              case 'done':
                end = e
                break
              case 'item.opened': {
                const item = translateOutputItem(e.item.raw as ResponseOutputItem)
                if (item) opts.onItemOpened({ item })
                break
              }
              case 'delta.text':
                answerText += e.delta
                markFirstChar()
                opts.onTextDelta({ itemId: e.itemId, delta: e.delta })
                break
              case 'delta.reasoning':
                // Summary + raw reasoning land on the same ReasoningItem seat.
                opts.onReasoningDelta({ itemId: e.itemId, delta: e.delta })
                break
              case 'delta.tool_call':
                opts.onToolCallDelta({ itemId: e.itemId, delta: e.argumentsDelta })
                break
              case 'annotation.added': {
                // URL citations, translated into the slice's `Annotation`.
                const ann = e.annotation as {
                  url?: unknown
                  title?: unknown
                  start_index?: unknown
                  end_index?: unknown
                } | null
                if (e.itemId && ann && typeof ann === 'object' && typeof ann.url === 'string') {
                  opts.onAnnotationAdded?.({
                    itemId: e.itemId,
                    annotation: {
                      url: ann.url,
                      title: typeof ann.title === 'string' ? ann.title : '',
                      startIndex: typeof ann.start_index === 'number' ? ann.start_index : 0,
                      endIndex: typeof ann.end_index === 'number' ? ann.end_index : 0,
                    },
                  })
                }
                break
              }
              case 'tool.status': {
                // The icons arrive checked, on their own channel: message items
                // are persisted verbatim, so an icon riding the action would land
                // in IndexedDB as a list of the sites a user researched. The
                // action never carries them, since parseZsToolCallAction is an
                // allowlist that builds a fresh object. See chat/favicon-store.ts.
                if (Object.keys(e.icons).length > 0) opts.onSourceIcons?.(e.icons)
                const action = parseZsToolCallAction(e.action)
                if (e.state === 'in_progress') {
                  // A server-side tool round did work: a real (non-text) answer
                  // for the no-answer notice.
                  producedAnswerOutput = true
                  opts.onItemOpened({
                    item: {
                      type: 'zs_tool_call',
                      id: e.itemId,
                      callId: e.callId,
                      tool: e.name,
                      status: 'in_progress',
                      ...(action ? { action } : {}),
                    },
                  })
                  opts.onZsToolCallStatus?.({ itemId: e.itemId, status: 'in_progress', action })
                } else {
                  // The completed frame is where `sources` lands, and for
                  // zs_web_read the only one carrying a URL at all: the node
                  // withholds it until the provenance gate has run.
                  opts.onZsToolCallStatus?.({ itemId: e.itemId, status: 'completed', action })
                  opts.onItemClosed({ itemId: e.itemId })
                }
                break
              }
              case 'image.progress': {
                // A progress without a total has nothing to draw, and one
                // without an item no seat to draw it on.
                if (e.max <= 0 || e.itemId === '') break
                const stage = lastFrame === null ? undefined : parseFrame(lastFrame)?.node
                opts.onImageProgress?.({
                  itemId: e.itemId,
                  value: e.value,
                  max: e.max,
                  node: typeof stage === 'string' ? stage : undefined,
                })
                break
              }
              case 'image.partial':
                if (e.itemId === '') break
                opts.onImagePartial?.({
                  itemId: e.itemId,
                  b64: e.b64,
                  mime: e.mime === '' ? undefined : e.mime,
                })
                break
              case 'usage':
                emitUsage(
                  {
                    promptTokens: e.inputTokens,
                    completionTokens: e.outputTokens,
                    totalTokens: e.inputTokens + e.outputTokens,
                  },
                  'sdk',
                )
                break
              case 'item.closed':
                closeItem(e.item.id, e.item.raw as ResponseOutputItem)
                break
            }
          }
        } catch (err) {
          if (!(err instanceof ZsError)) throw err
          // The round is pinned to one node, so this refusal is the gate's.
          if (err.code === 'no_tee_capacity' && sealRefusal !== null && sealRefusalError) {
            throw sealRefusalError(sealRefusal)
          }
          const surfaced = fromZsError(err)
          // The node's own word on a failure inside its response, for the
          // journal and devtools. The inline "Help us debug" affordance keys
          // off this type.
          if (err.code === 'upstream_error') {
            console.warn('[zs/stream] in-stream error event', {
              code: surfaced.code,
              message: surfaced.message,
            })
            recordJournalEvent({
              category: 'error-catalog',
              type: 'error-catalog:in-stream-error',
              conversationId: opts.conversationId ?? null,
              payload: { diagnosticId, code: surfaced.code, source: 'in-stream' },
            })
          }
          throw surfaced
        } finally {
          if (paidTicketId !== null) opts.onRoundEnded?.(paidTicketId)
          if (opts.onSettleSubmitted) reportSettle(stream, opts.onSettleSubmitted)
        }
        // The SDK lets a round end without the node's receipt, as Go does: the
        // ticket then settles on chain once its deadline lapses, and the
        // message carries no charge. Noted, so the gap shows up somewhere.
        if (!receipted) {
          console.warn('[zs/receipt] round ended without a receipt')
          recordJournalEvent({
            category: 'request',
            type: 'request:receipt-missing',
            conversationId: opts.conversationId ?? null,
            payload: { diagnosticId },
          })
        }
        // A round the upstream ended early (most commonly max_output_tokens,
        // when a reasoning model spends its whole budget thinking) carries a
        // "response was cut off" notice; one that ended cleanly with nothing to
        // show (a reasoning-only turn, DeepSeek-R1) a "returned nothing" one.
        if (end.incompleteReason !== '') {
          opts.onIncomplete?.({ reason: end.incompleteReason })
        } else if (end.empty && !turnAnswered) {
          opts.onEmptyCompletion?.()
        }
        const answered = answerText.trim().length > 0 || producedAnswerOutput
        turnAnswered ||= answered
        if (
          !imitationRecorded &&
          truncateAtImitatedToolResult(stripInlineReasoningTags(answerText)).imitated
        ) {
          imitationRecorded = true
          recordJournalEvent({
            category: 'request',
            type: 'tool:result-imitation',
            conversationId: opts.conversationId ?? null,
            payload: {},
          })
        }
        return { clientCalls, answered }
      }

      // Fresh diagnostics record for a new round so its request body is
      // inspectable; mark the prior round's record clean. Used for every
      // follow-up round of the client-tool loop below.
      const rotateDiagnostics = (nextBody: ResponseCreateParamsStreaming) => {
        if (!captureEnabled) return
        if (diagnosticId) {
          const priorId = diagnosticId
          diagnosticsStore.update(priorId, (r) => {
            r.terminalState = { reason: 'completed-clean', timestamp: Date.now() }
          })
        }
        diagnosticId = createDiagnosticId()
        diagnosticsStore.enqueue({
          id: diagnosticId,
          capturedAt: Date.now(),
          conversationId: opts.conversationId ?? null,
          request:
            import.meta.env.VITE_ZS_CONNECTORS === '1' ? scrubConnectorBody(nextBody) : nextBody,
          responseEvents: [],
          terminalState: null,
        })
      }

      // Each follow-up round is its own paid request, reserved against its own
      // body; tool-loop headroom is only for operator built-ins, which loop
      // inside one request.
      //
      // Resuming after a connector prompt: the pause may have outlived the
      // node's key, or turned Private connectors on, so the seal gate judges
      // the key the catalog holds for the node before the next round reserves.
      // A refusal here ends the turn as one. A node with no usable key passes,
      // as at the seal: the SDK re-probes it and the gate judges that key.
      const sealGate = admitNode
      const beforeResume =
        import.meta.env.VITE_ZS_CONNECTORS === '1' && sealGate
          ? async (): Promise<'ok' | 'refused'> => {
              const row = catalogSealRow(cfg.operatorId, cfg.nodeId)
              const ok = await sealGate(
                {
                  id: idToNumber(cfg.operatorId),
                  nodeId: idToNumber(cfg.nodeId),
                  ephemeralRecipient: row?.ephemeralRecipient,
                  ephemeralExpiry: row?.ephemeralExpiry,
                  tee: row?.tee,
                },
                opts.signal,
              )
              recordJournalEvent({
                category: 'request',
                type: 'request:connector-resume',
                conversationId: opts.conversationId ?? null,
                payload: { outcome: ok ? 'ok' : 'refused' },
              })
              return ok ? 'ok' : 'refused'
            }
          : undefined

      // Connector turns get more rounds, and size their results before each
      // tool phase; every other turn keeps the loop's 3.
      const budget = connectorTools.length > 0 ? turnBudget : null
      const { rounds, executedAny, anyRealAnswer, unansweredReason, endedBy } =
        await runClientToolLoop({
          firstBody: requestBody,
          maxRounds: budget ? connectorMaxRounds : undefined,
          beforeTools: budget
            ? (pending, round, maxRounds) => budget.beginPhase(pending, round, maxRounds)
            : undefined,
          onPhaseText: budget ? (text) => budget.account(text) : undefined,
          reservePhaseChars: budget ? (chars) => budget.reserve(chars) : undefined,
          operatorTools: wireTools,
          offered: clientTools,
          ctx: {
            conversationId: opts.conversationId ?? null,
            messageId: opts.assistantMessageId,
            tables: opts.tables ?? [],
            signal: opts.signal,
          },
          beforeResume,
          onCallDecided: (call, decision) =>
            opts.onConnectorCallDecided?.({
              seatId: call.seatId ?? call.itemId,
              name: call.name,
              decision,
            }),
          runRound,
          onNextRound: rotateDiagnostics,
          onToolOutput: (call, output) =>
            opts.onClientToolOutput?.({
              itemId: call.itemId,
              callId: call.callId,
              name: call.name,
              arguments: call.arguments,
              output,
            }),
          onConnectorCallRun: (call) =>
            opts.onConnectorCallRun?.({
              itemId: call.itemId,
              callId: call.callId,
              name: call.name,
              seatId: call.seatId,
            }),
          onCallTimed: (call, startedAt, endedAt) =>
            opts.onClientCallTimed?.({
              seatId: call.seatId ?? call.itemId,
              name: call.name,
              startedAt,
              endedAt,
            }),
        })

      // Metadata only: what the turn spent against its budget, for tuning it.
      if (import.meta.env.VITE_ZS_CONNECTORS === '1' && budget) {
        recordJournalEvent({
          category: 'request',
          type: 'request:connector-turn-budget',
          conversationId: opts.conversationId ?? null,
          payload: { rounds, ...budget.summary() },
        })
      }
      // A turn that stopped at an unanswered prompt says so on the lookup's own
      // line ("Not answered in time"), not in the footer. A continuation the
      // Private connectors check refused gets the footer's reason instead.
      if (import.meta.env.VITE_ZS_CONNECTORS === '1' && endedBy === 'resume-refused') {
        opts.onToolUnanswered?.('connector-resume-refused')
      } else if (endedBy === undefined && executedAny && !anyRealAnswer && unansweredReason) {
        opts.onToolUnanswered?.(unansweredReason)
      }

      if (metrics.lastFrameAt !== null) {
        metrics.drainMs = performance.now() - metrics.lastFrameAt
      }
      if (diagnosticId) {
        diagnosticsStore.update(diagnosticId, (r) => {
          r.terminalState = {
            reason: 'completed-clean',
            timestamp: Date.now(),
          }
        })
      }
      opts.onDone()
    } catch (err) {
      if (diagnosticId) {
        const aborted = opts.signal.aborted
        const message = err instanceof Error ? err.message : String(err)
        diagnosticsStore.update(diagnosticId, (r) => {
          r.terminalState = {
            reason: aborted ? 'user-aborted' : `error: ${message}`,
            timestamp: Date.now(),
          }
        })
      }
      if (opts.signal.aborted) {
        opts.onDone()
      } else {
        opts.onError(err)
      }
    }
  })()

  return { metricsRef }
}
