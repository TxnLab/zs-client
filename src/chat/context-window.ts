import {
  documentsWireText,
  extractAnswerText,
  extractTextContent,
  IMITATED_ANSWER_NOTE,
  toolRecordFramingLength,
  toolResultsWireText,
  type ResponseItem,
  type WireContent,
  type WireFunctionCallItem,
  type WireFunctionCallOutputItem,
  type WireOutputTextPart,
} from '../state/conversation/response-item'

// Char-count heuristic for OpenAI-ish tokenization. Real tokenizers vary,
// so the label says "~projected" to stay honest. Exported so the composer's
// document soft-warn (attachments.ts) sizes itself in the same token units the
// allow/compact/block gate uses.
export const CHARS_PER_TOKEN = 4
const ROLE_OVERHEAD_CHARS = 4

// Callers pass either a ChatMessage (items-shaped, internal state) or the wire
// items built by messagesToWireInput for the SDK: `{role, content}` messages and
// the role-less function_call / function_call_output pairs.
// Both reduce to a text length; the Responses
// migration zeroes reasoning/tool-call items for projection — they're
// assistant-origin and don't re-enter the next request's input. The exception
// is a saved client-tool result, which does re-enter — as a function_call pair,
// or as an app record (frameToolRecord) when the tool isn't offered.
type TokenEstimable =
  | { content: WireContent | WireOutputTextPart[] }
  | { items: ResponseItem[]; role?: string }
  | WireFunctionCallItem
  | WireFunctionCallOutputItem

function contentLength(
  m: { content: WireContent | WireOutputTextPart[] } | { items: ResponseItem[]; role?: string },
): number {
  if ('content' in m) {
    if (typeof m.content === 'string') return m.content.length
    // Wire-shape parts array: input_text (user turns) and output_text
    // (replayed assistant turns) both carry text that re-enters the next
    // request. Images aren't priced by character length.
    let len = 0
    for (const p of m.content) {
      if (p.type === 'input_text' || p.type === 'output_text') len += p.text.length
    }
    return len
  }
  // extractTextContent is text-only (display-pure); the framed text of any
  // attached documents and of saved client-tool results is priced separately so
  // the allow/compact/block gate sees those bytes too. Mirrors what
  // messagesToWireInput emits as `input_text` / `output_text` parts (the
  // wire-shape branch above already counts those).
  // An assistant answer is priced as it replays: an imitated tool result and
  // the invented prose after it never reach the wire.
  const text =
    m.role === 'assistant'
      ? extractAnswerText(m.items, IMITATED_ANSWER_NOTE)
      : extractTextContent(m.items)
  return text.length + documentsWireText(m.items).length + toolResultsWireText(m.items).length
}

export function estimateProjectedTokens(messages: TokenEstimable[]): number {
  let total = 0
  // A replayed call and its output are priced at their record's length, as part
  // of the answer message that follows them — where the items shape carries
  // them (toolResultsWireText) — so the composer meter and the wire gate agree,
  // and the price doesn't move when the pipeline demotes the pair to a record.
  let carried = 0
  for (const m of messages) {
    if ('type' in m && m.type === 'function_call') {
      carried += toolRecordFramingLength(m.name, m.arguments)
      continue
    }
    if ('type' in m && m.type === 'function_call_output') {
      carried += m.output.length
      continue
    }
    total += Math.ceil((contentLength(m) + carried + ROLE_OVERHEAD_CHARS) / CHARS_PER_TOKEN)
    carried = 0
  }
  if (carried > 0) total += Math.ceil(carried / CHARS_PER_TOKEN)
  return total
}

// A message shape sufficient to estimate persisted context and to detect
// server-side-tool inflation of the SDK context figure.
export interface ContextEstimableMessage {
  items: ResponseItem[]
  compactedOut?: boolean
  compactionAnchor?: boolean
}

// True when the assistant turn ran a server-side built-in tool
// (zs_web_search / zs_web_read / zs_image_search). Those inject large,
// transient content into the node's final upstream call — content the client
// never receives, stores, or re-sends (only the final text + citations survive
// in `items`). So on such turns the SDK `response.completed.usage` figure
// overstates the conversation's real, persisted window occupancy. Detected from
// the persisted items: a zs_tool_call marker or any citation annotation.
export function messageUsedServerSideTools(items: ResponseItem[]): boolean {
  return items.some(
    (it) => it.type === 'zs_tool_call' || (it.type === 'text' && it.annotations.length > 0),
  )
}

// Persisted-conversation size estimate over the re-sendable messages
// (compaction-elided rows excluded, mirroring the wire build). This is what
// actually carries into the next request, so it's the honest window-occupancy
// figure to pin for a server-side-tool turn in place of the node's inflated SDK
// figure. Reuses the same char-count heuristic as the projection path.
export function persistedContextTokens(messages: ContextEstimableMessage[]): number {
  return estimateProjectedTokens(
    messages.filter((m) => !m.compactedOut && !m.compactionAnchor).map((m) => ({ items: m.items })),
  )
}

// Pre-flight gate: returns true when the projected prompt plus the worst-case
// completion budget would meet or exceed the model's context window. Strict
// `>=` matches the "projected ≥ 100%" rule: at exactly 100% the
// gate fires rather than letting the upstream reject the request.
export function projectedExceedsContextWindow(
  messages: TokenEstimable[],
  maxOutputTokens: number,
  contextWindow: number,
): boolean {
  return estimateProjectedTokens(messages) + maxOutputTokens >= contextWindow
}

// Provenance of a projection number. `actual` means the floor came from a
// pinned `usageTokens` on a completed assistant turn (operator-signed receipt
// or upstream `response.completed.usage`). `estimate` means we fell back to
// the char-count heuristic over the full message list (legacy / mid-stream /
// no-receipt paths). Lets the UI render different copy when the gate trips
// on an estimate vs. an authoritative reading.
export type ProjectionSource = 'actual' | 'estimate'

export interface ProjectionResult {
  projected: number
  source: ProjectionSource
}

// When `lastActualTokens` is non-null, sum it with the char-estimate of any
// messages (or unsent draft) that arrived AFTER the assistant turn that
// produced the actuals. `actual_input_count + actual_output_count` is the
// carry-over the next turn would start with, so adding the post-floor
// content gives the projected next-turn input. Falls back to a pure
// char-walk over `fallbackMessages` when no actuals are available.
export function projectContextUsage(args: {
  lastActualTokens: number | null
  postActualMessages: TokenEstimable[]
  fallbackMessages: TokenEstimable[]
}): ProjectionResult {
  if (args.lastActualTokens !== null) {
    return {
      projected: args.lastActualTokens + estimateProjectedTokens(args.postActualMessages),
      source: 'actual',
    }
  }
  return {
    projected: estimateProjectedTokens(args.fallbackMessages),
    source: 'estimate',
  }
}

export function exceedsContextWindow(
  projected: number,
  maxOutputTokens: number,
  contextWindow: number,
): boolean {
  return projected + maxOutputTokens >= contextWindow
}

export class ContextWindowExceededError extends Error {
  constructor(message = 'projected tokens exceed the model context window') {
    super(message)
    this.name = 'ContextWindowExceededError'
  }
}

// Auto-compaction trigger threshold. 80% leaves ~20% headroom for the summary
// itself plus the
// pending user turn. Module constant rather than a per-conversation
// field; tuning is expected after empirical observation. Sits below
// 100% (the existing hard-block ceiling) so the three-way decision
// always lands cleanly on one branch.
export const AUTO_COMPACTION_TRIGGER_RATIO = 0.8

// Where the per-turn meter starts warning, as a share of the window when the
// output reserve is negligible: from here the footer shows the meter and its
// popover offers manual compaction. A reserve pulls the auto trigger earlier,
// and the warning moves with it in proportion (contextMeterStanding).
// INVARIANT: must stay strictly below AUTO_COMPACTION_TRIGGER_RATIO — the
// warning, and manual compaction with it, has to come before the auto path.
export const MANUAL_OFFER_RATIO = 0.5

export type ContextAction = 'allow' | 'compact' | 'block'

export interface ContextDecisionInput {
  projected: number
  maxOutputTokens: number
  contextWindow: number
  // Whether the conversation has enough non-`compactedOut` user
  // turns for a compaction cut to actually free room — false on a
  // fresh chat or one where K_TURNS_KEPT_INTACT already covers the
  // whole visible history. Sourced from the chat-view's message
  // count; the gate uses it to distinguish "compact-then-allow"
  // from "block, nothing we can do.".
  cutAvailable: boolean
}

export interface ContextDecision {
  action: ContextAction
  // The total the gate compared against the window — projected + max
  // output. Surfaced for the UI's banner copy and for tests.
  totalProjected: number
  // Operator-pinned context window (echoed for convenience).
  contextWindow: number
}

// Three-way pre-flight gate:
//   - `allow`   → projected total is below the auto-compaction
//                 threshold (80% of `contextWindow`); OR projected
//                 total is in the 80–100% band but no compaction
//                 cut is available (let the request through; the
//                 pipeline-side gate at 100% backstops).
//   - `compact` → projected total is at or above the 80% threshold
//                 AND a cut is available — compaction runs first,
//                 then the user turn submits against the freed
//                 wire shape. Includes the ≥100% case so a "try
//                 compaction first" attempt fires before falling
//                 back to the existing block.
//   - `block`   → projected total has met or exceeded 100% of the
//                 window AND no cut is available — same shape as
//                 the hard-block gate in `exceedsContextWindow`.
//                 The composer surfaces the existing banner; the
//                 user has to start a new conversation or trim
//                 manually.
//
// Reads `projected` (sourced from `projectContextUsage`, which
// already prefers the pinned-actuals floor over the char-walk) and
// `maxOutputTokens` exactly the same way the binary gate did. A
// caller may pass `null`/`0`/missing fields by short-circuiting to
// `allow` upstream — both the composer and the listener already
// guard on `contextWindow !== null` before invoking this.
export function decideContextAction(input: ContextDecisionInput): ContextDecision {
  const { projected, maxOutputTokens, contextWindow, cutAvailable } = input
  const totalProjected = projected + maxOutputTokens
  const threshold = Math.floor(contextWindow * AUTO_COMPACTION_TRIGGER_RATIO)
  if (totalProjected >= threshold && cutAvailable) {
    return { action: 'compact', totalProjected, contextWindow }
  }
  if (totalProjected >= contextWindow) {
    return { action: 'block', totalProjected, contextWindow }
  }
  return { action: 'allow', totalProjected, contextWindow }
}

export interface ContextMeterStanding {
  /** Worth showing: compaction, manual or automatic, is getting close. */
  visible: boolean
  /** The next send meets the auto-compaction gate even if it adds nothing. */
  compactsOnNextSend: boolean
}

// The per-turn meter's standing against the gate the next send will meet, read
// from the gate's own inputs: the context already occupied, the window, and
// the output reserve (deriveMaxOutputTokens). An empty send compacts once
// occupied + reserve reaches the trigger, so with a large reserve that happens
// well under 80% occupancy, and a fixed 80% label would only say so after the
// fact. The meter appears MANUAL_OFFER_RATIO / AUTO_COMPACTION_TRIGGER_RATIO of
// the way to that point — at half the window when the reserve is negligible,
// earlier when it pulls the trigger forward — so it always warns first. A real
// send's own message can only bring compaction sooner, never later.
export function contextMeterStanding(input: {
  occupied: number
  contextWindow: number
  maxOutputTokens: number
}): ContextMeterStanding {
  const { occupied, contextWindow, maxOutputTokens } = input
  if (!(contextWindow > 0) || !(occupied > 0)) {
    return { visible: false, compactsOnNextSend: false }
  }
  const triggerAt = Math.max(
    0,
    Math.floor(contextWindow * AUTO_COMPACTION_TRIGGER_RATIO) - maxOutputTokens,
  )
  const visibleFrom = triggerAt * (MANUAL_OFFER_RATIO / AUTO_COMPACTION_TRIGGER_RATIO)
  return { visible: occupied >= visibleFrom, compactsOnNextSend: occupied >= triggerAt }
}
