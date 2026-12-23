import type { ChatVendorId } from '../connectors/chat-allowlist.ts'
import type {
  MessageModelAttribution,
  MessageNotice,
  OnDevicePhase,
  TerminalReason,
  ViewerEdit,
} from '../state/conversation/slice.ts'
import type { ResponseItem } from '../state/conversation/response-item.ts'
import type { ProxyUsageCost } from '../chat/cost-summary.ts'

export type { TerminalReason, MessageModelAttribution }

export interface Conversation {
  id: string
  createdAt: string
  updatedAt: string
  dirty: boolean
  title: string | null
  systemPrompt: string
  // Ambient-fact developer-role seed (today's UTC date), pinned at
  // creation. Rides inside the AEAD-sealed priv blob alongside
  // systemPrompt. Read-tolerance: legacy records without the field
  // hydrate as '' — see persistence/index.ts::decryptConversation.
  developerContext: string
  // ISO timestamp of when the user pinned this conversation, or null when
  // unpinned. Rides inside the AEAD-sealed priv blob; read-tolerance:
  // legacy / unpinned records hydrate as null — see
  // persistence/index.ts::decryptConversation. Pinning, like rename, is
  // metadata and does not bump `updatedAt`.
  pinnedAt: string | null
  // Connectors on for this chat (connectors builds only); absent means none.
  // Rides the priv blob like `pinnedAt`. See state/conversation/slice.ts.
  activeConnectors?: readonly ChatVendorId[]
  // "Always allow in this chat" (connectors builds only); absent means none.
  trustedConnectors?: readonly ChatVendorId[]
  // In-memory only. The assistant message id currently streaming into
  // this conversation, or null when no stream is in flight. Scoped per-
  // conversation under parallel-streams.
  // Never sealed
  // into the AEAD priv blob; hydration always reconstructs as null.
  streamingMessageId: string | null
  // In-memory only. The pre-stream work phase of the in-flight turn — on-device
  // rung-2 document RAG, or the network-side `reserving` leg — or null when no
  // such work is happening. Never sealed into the AEAD priv blob; hydration
  // always reconstructs as null.
  onDevicePhase: OnDevicePhase | null
  // In-memory only. Reserve-success (HTTP 200) timestamp for the in-flight turn,
  // used to re-key the pending indicator's elapsed timer. Never sealed into the
  // AEAD priv blob; hydration always reconstructs as null.
  reserveConfirmedAt: string | null
  // In-memory only. True while this conversation has an auto- or
  // manual-compaction in flight. Never sealed into the AEAD priv blob;
  // hydration always reconstructs as false.
  compactionInProgress: boolean
  // In-memory only. True when this conversation's stream terminated
  // while the user was viewing a different conversation; drives the
  // sidebar's "new content since you last looked" affordance. Never
  // sealed into the AEAD priv blob; hydration always reconstructs as
  // false (a reload is implicitly a view of the world).
  completedSinceLastView: boolean
}

export interface Message {
  id: string
  conversationId: string
  // 'developer' role is reserved for the rollup-anchor message produced
  // by the auto-compaction flow. The wire
  // shape always carried 'developer' for the ambient-fact head; on the
  // slice/persistence side the role only appears on persisted messages
  // when an anchor has been seated.
  role: 'user' | 'assistant' | 'developer'
  createdAt: string
  // When the turn's stream terminated. Rides the AEAD priv blob, omitted when
  // absent, so legacy rows hydrate without it and need no DB_VERSION bump.
  finishedAt?: string
  terminalReason: TerminalReason | null
  dirty: boolean
  items: ResponseItem[]
  // Pinned from a verified UsageReceipt. Older messages
  // hydrate as null and stay null — receipts aren't backfilled.
  microUsdcCharged: number | null
  // Cached-read input tokens from the verified receipt (the discounted prompt
  // subset). Pinned so the cost tooltip's cached line survives reload. Pre-field
  // messages hydrate as null and stay null — no DB_VERSION bump (a missing key
  // reads back as undefined → coerced to null on hydrate).
  cachedInputCount: number | null
  // Receipt-billed tokens summed over the turn's paid rounds (the cost
  // tooltip). Optional: absent before any receipt and on older rows, which the
  // tooltip reads as their `usageTokens`. No DB_VERSION bump.
  billedTokens?: number
  // Cost block from the proxy's unsigned usage frame. Only rows written
  // before turns moved to the SDK carry one; every newer row, and every row
  // older than the frame, hydrates as null.
  proxyCost: ProxyUsageCost | null
  // Per-turn `(operatorId, modelId)` attribution. Messages from
  // before 2026-05-05 hydrate as null and stay null —
  // historical attribution isn't backfilled.
  model: MessageModelAttribution | null
  // Per-turn BILLING tokens (prompt + completion) — the receipt-authoritative
  // aggregate the cost line bills against (the cross-iteration sum on a
  // tool-loop turn). Pinned so the cost hover survives reload. Pre-field
  // messages hydrate as null and stay null.
  usageTokens: number | null
  // Per-turn CONTEXT occupancy — the real conversation size from the SDK
  // `response.completed.usage` (final upstream call), so it excludes the
  // tool-loop billing aggregate. The value the context meter / projection /
  // compaction gate read. Equals usageTokens on a plain single-call turn.
  // Pre-field messages hydrate as null and stay null — no DB_VERSION bump.
  contextTokens: number | null
  // Answering model's declared context window, pinned alongside the usage
  // figures so the per-turn ContextMeter's denominator survives reload.
  // Pre-field messages hydrate as null and stay null — no DB_VERSION bump.
  contextWindow: number | null
  // Responses `incomplete_details.reason` when the turn was cut short (e.g.
  // `'max_output_tokens'`). Rides the AEAD priv blob; omitted when null on
  // write so legacy decoders see the same on-disk shape — pre-field messages
  // hydrate as null (missing key → null) with no DB_VERSION bump.
  incompleteReason: string | null
  // Auto-compaction:
  // `compactedOut` marks superseded messages — kept locally for full
  // retention but elided from the wire payload and from the default
  // render. `compactionAnchor` marks the developer-role rollup message
  // that replaces the elided range on the wire. Legacy records pre-
  // dating these fields hydrate as `false`, with no
  // DB_VERSION bump.
  compactedOut: boolean
  compactionAnchor: boolean
  // Client-side notice marker: when set, this assistant turn is a
  // purpose-built notice (rendered as a card, not model output). Today the
  // only kind is a $0-trial image-generation funds block. Optional: absent on every
  // normal turn and on legacy records, hydrating as undefined (→ no card). The
  // turn still carries real text `items` so it rides the wire as an ordinary
  // assistant turn (keeping turn-taking alternating). Omitted-when-absent on
  // disk per the read-tolerance pattern — no DB_VERSION bump.
  notice?: MessageNotice
  // Set on an image-viewer edit's prompt (see slice.ts::ChatMessage). Omitted
  // when absent, like the notice.
  viewerEdit?: ViewerEdit
}

export interface ConversationRecord {
  id: string
  createdAt: string
  updatedAt: string
  dirty: boolean
  // Both at-rest shapes, permanently. Records written before the codec stopped
  // base64-encoding hold that string; everything written since holds raw AGE
  // bytes, and nothing rewrites the old rows (no DB_VERSION bump).
  // Every reader goes through `toCiphertextBytes`; the two boundaries whose
  // external format is fixed at base64 (mirror envelope, backup archive)
  // re-encode.
  encrypted: string | Uint8Array
}

export interface MessageRecord {
  id: string
  conversationId: string
  role: 'user' | 'assistant' | 'developer'
  createdAt: string
  terminalReason: TerminalReason | null
  dirty: boolean
  encrypted: string | Uint8Array
  // Per-turn model attribution lives on the pub side because both ids
  // are public elsewhere (operator id appears on-chain in `open()`
  // AppCalls; model id appears in upstream LLM API calls). Pub-side
  // placement decouples the renderer's per-turn label from the priv
  // blob's hydration path. Read-tolerance: legacy records pre-dating
  // this field hydrate as `null`. No DB_VERSION bump.
  model?: MessageModelAttribution | null
}

// Local lifecycle for a payer-side ticket until the reconciler sees no payer
// call can move it (box gone after expiry, or frozen, which waits for the
// protocol admin's resolution).
//   'open'           — opened on chain; no verified receipt held locally.
//                      Reconciler refunds via refundInactive past the
//                      box's deadline; otherwise leaves alone.
//   'settle-pending' — a verified receipt was observed for this ticket
//                      and `composeSettle` was submitted (or the
//                      atomic-group fallback). Reconciler re-fires
//                      `composeSettle` inside the window while the box
//                      stays, since submit success ≠ on-chain finality.
export type TicketLocalStatus = 'open' | 'settle-pending'

// Persisted ticket record (plaintext / unencrypted — every field is
// public on chain).
// Distinct from the AEAD-sealed message blob because tickets are keyed
// and queried by status, read at boot before any conversation is opened,
// and deleted when terminal — none of which fits the per-conversation
// blob shape. The hard "no prompt/response content" rule is unaffected
// (no receipt body, no content frames are stored here).
export interface PersistedTicket {
  /** base64 ticket id — matches `reserved.ticket.ticket_id` used elsewhere. */
  ticketId: string
  /** open() AppCall txid (gtxn[1] of the open group). */
  algorandTxId: string
  /** operator id as a decimal string (uint64 fits losslessly). */
  operatorId: string
  /** max_price the ticket was issued at, decimal string. */
  maxPrice: string
  /** Unix seconds, operator-issued. The box is authoritative for its
   *  deadlines once it exists; until then this decides when a missing box
   *  can no longer appear (the contract refuses an open after it). */
  expiresAt: number
  /** Payer address; used by the reconciler to skip records that
   *  don't match the unlocked session's payer. */
  payer: string
  localStatus: TicketLocalStatus
  /** Conversation + message linkage (so a future surface can
   *  cross-reference). Not load-bearing for the reconciler. */
  conversationId: string
  messageId: string
  createdAt: string
  updatedAt: string
  // settle-pending fields — populated only when a verified receipt has
  // been observed. Together they are exactly the args composeSettle
  // needs to re-fire on the reconciler's next sweep.
  amountCharged?: string
  receiptDigestB64?: string
  /** ttft_ms / decode_ms as decimal strings — co-signed verbatim on
   *  settle() and matched against the box's pendingTtftMs / pendingDecodeMs
   *  before a reconciler re-fire (mismatch freezes). */
  ttftMs?: string
  decodeMs?: string
  /** actual_input_count / actual_output_count as decimal strings —
   *  co-signed verbatim on settle() and matched against the box's
   *  pendingInputTokens / pendingOutputTokens before a reconciler re-fire
   *  (mismatch freezes). */
  inputTokens?: string
  outputTokens?: string
  /** output_usage_type / aux_output_usage_type / aux_output_count as decimal
   *  strings — co-signed verbatim on settle() (ABI args [8]/[9]/[10]) and
   *  matched against the box's pending usage-type fields before a reconciler
   *  re-fire (mismatch freezes). Optional: records persisted before the
   *  usage-type ABI was introduced lack them and default to 0 (None) on
   *  re-fire, which is correct for the plain-token settles those predate. */
  outputUsageType?: string
  auxOutputUsageType?: string
  auxOutputCount?: string
}
