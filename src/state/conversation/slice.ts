import {
  createEntityAdapter,
  createSlice,
  createSelector,
  type EntityState,
  type PayloadAction,
} from '@reduxjs/toolkit'
import {
  defaultDeveloperContext,
  deriveHeuristicTitle,
  extractTitleSentinel,
  type Annotation,
  type DocumentMime,
  type ZsToolCallAction,
  type ZsToolCallItem,
  type ImageDetail,
  type ImageMime,
  type ResponseItem,
  type ReasoningItem,
  type TextItem,
  type ToolCallItem,
} from './response-item.ts'
import { payloadFromMessage, type ErrorPayload } from '../../stream/error-catalog.ts'
import type { ProxyUsageCost } from '../../chat/cost-summary.ts'
import type { Rail } from '../../rail/rail.ts'
import type { ChatVendorId } from '../../connectors/chat-allowlist.ts'
import {
  messageUsedServerSideTools,
  persistedContextTokens,
  type ContextEstimableMessage,
} from '../../chat/context-window.ts'
// Type-only (erased at runtime under verbatimModuleSyntax) — no runtime coupling
// to the lazily-imported rag module; just shares the phase vocabulary. Re-exported
// so conversation-domain consumers (the view) import it from the slice, not rag.
import type { OnDevicePhase } from '../../rag/apply-retrieval.ts'
export type { OnDevicePhase }

export type { ProxyUsageCost }

export type { ErrorPayload } from '../../stream/error-catalog.ts'

// Staged-attachment shape accepted by userMessageSubmitted / userMessageEdited
// `prepare`. Mirrors actions.ts `AttachmentInput` (defined here too, rather than
// imported, to avoid a slice ⇆ actions import cycle). `attachmentToItem` maps
// each variant to its ResponseItem.
type SubmittedAttachment =
  | { kind: 'image'; id: string; mime: ImageMime; dataUrl: string; detail?: ImageDetail }
  | { kind: 'document'; id: string; name: string; mime: DocumentMime; text: string; bytes: number }

function attachmentToItem(a: SubmittedAttachment): ResponseItem {
  if (a.kind === 'document') {
    return { type: 'document', id: a.id, name: a.name, mime: a.mime, text: a.text, bytes: a.bytes }
  }
  return {
    type: 'image',
    id: a.id,
    mime: a.mime,
    dataUrl: a.dataUrl,
    ...(a.detail ? { detail: a.detail } : {}),
  }
}

export type TerminalReason =
  | 'completed-clean'
  | 'user-aborted'
  | 'transport-broken'
  | 'aead-failed'
  | 'upstream-errored'
  | 'timed-out'

export interface Conversation {
  id: string
  createdAt: string
  updatedAt: string
  dirty: boolean
  title: string | null
  systemPrompt: string
  // Ambient-fact channel — auto-managed developer-role text prepended to
  // every wire request for this conversation. Pinned at creation (today's
  // UTC date) so the upstream prefix cache stays warm and survives UTC
  // midnight rollover. Distinct from `systemPrompt`, which is reserved for
  // the user-editable system prompt that the eventual hybrid posture
  // will surface. Legacy conversations hydrate as `''`; the listener seam falls back
  // to a wire-time computation in that case.
  developerContext: string
  // ISO timestamp of when the user pinned this conversation, or null when
  // unpinned. Drives the sidebar's PINNED section (lifted out of the
  // history list, ordered newest-pin-first). Persisted in the encrypted
  // priv blob; legacy / unpinned records hydrate as null. Like a rename,
  // pinning is metadata and does NOT bump `updatedAt`.
  pinnedAt: string | null
  // Connectors the user turned on for this chat, from the composer's + menu.
  // Conversation state
  // rather than a setting: it survives reload, syncs and forks with the chat.
  // Absent (the common case, and every build without connectors) means none.
  // Persisted in the priv blob; like a pin, a change does NOT bump `updatedAt`.
  // Turning one off doesn't untaint the chat: that reads the messages.
  activeConnectors?: readonly ChatVendorId[]
  // Connectors the user chose "Always allow in this chat" for: their lookups
  // here skip the request card. Same storage rules as activeConnectors,
  // but NOT copied on fork: trust was given to this chat, not its copies.
  trustedConnectors?: readonly ChatVendorId[]
  // In-memory only, per conversation so several can stream at once.
  streamingMessageId: string | null
  // In-memory only. Lets the in-flight indicator blame a wait on the device
  // (document retrieval loading or embedding) or the reserve leg rather than on
  // the operator; null keeps the normal "Thinking…" copy.
  onDevicePhase: OnDevicePhase | null
  // In-memory only. The pending timer counts from here, so it measures the
  // operator's wait rather than the reserve round trip; null falls back to the
  // message's createdAt.
  reserveConfirmedAt: string | null
  // In-memory only (preview blobs must never reach IDB). The dedicated image
  // route (/v1/images/*) has no zs_tool_call item to carry these, unlike the
  // in-loop image tool.
  imageStreamProgress?: { value: number; max: number } | null
  imageStreamPreview?: { dataUrl: string } | null
  // In-memory only. Per conversation so a compaction in one chat neither locks
  // another's composer nor keeps another's messages resident
  // (messagesReplacedForConversation).
  compactionInProgress: boolean
  // In-memory only: a reload counts as having looked.
  completedSinceLastView: boolean
}

/** An app-authored card seated in the thread as an assistant turn, not model
 *  output. */
export type MessageNotice = 'image-funds'

export interface ViewerEdit {
  /** The ImageItem it edits, elsewhere in the same chat. */
  imageId: string
  /** It has been held to attested nodes, by the selection's pin or the setting,
   *  and stays held from then on. Kept here because the pin doesn't last:
   *  reopening the chat selects the model that did the edit, unpinned. */
  requireTee: boolean
}

// What answered the turn: re-pointed by auto mode and per failover attempt,
// frozen once the turn ends. User messages carry `model: null`, as do rows
// stored before it.
export interface MessageModelAttribution {
  operatorId: bigint
  // Serving node within `operatorId` (operator/node split): an operator runs
  // many nodes that can differ in capability (model set, context window, image
  // tools), so the answering NODE — not just the operator — is what was used.
  // Optional: messages from before this field hydrate without it, so renderers
  // fall back to operator-only display + an operator-id-only catalog lookup.
  nodeId?: bigint
  modelId: string
  // The rail the turn paid on, so its cost line adds that rail's protocol fee
  // whichever rail the passkey is on now. Absent on turns from before the
  // field, which read as Algorand's: on a testnet or localnet build some of
  // those paid on Solana, and their cost line shows Algorand's fee.
  rail?: Rail
}

export interface ChatMessage {
  id: string
  conversationId: string
  // 'developer' role is reserved for the auto-compaction rollup-anchor
  // message.
  // The render layer treats developer-role messages as collapse
  // affordances; the wire-build layer treats them as inline rollup
  // context (same shape as the position-0 ambient-fact head).
  role: 'user' | 'assistant' | 'developer'
  createdAt: string
  // When the turn's stream terminated, however it ended. With `createdAt` (the
  // seat time) it gives the footer its finish time and duration. Absent on user
  // messages, on a turn still streaming or cut off by a lock or logout, and on
  // rows written before it existed, which show their seat time instead.
  finishedAt?: string
  terminalReason: TerminalReason | null
  dirty: boolean
  items: ResponseItem[]
  // Operator-signed authoritative microUSDC charge from the verified
  // UsageReceipt, shown in the per-message footer. Null on user messages,
  // on assistant messages before/without a verified receipt, and on
  // receipts that fail any of the three checks (sig / amount / body_hash).
  microUsdcCharged: number | null
  // Cached-read input tokens from the verified UsageReceipt — the subset of the
  // prompt an operator's upstream served from a prefix/prompt cache and billed
  // at the discounted cache-read rate. Surfaced in the cost tooltip. Null on
  // user messages / before the receipt lands / legacy rows; 0 when the operator
  // reported no cached count.
  cachedInputCount: number | null
  // Receipt-billed tokens (input + output) summed over every paid round of
  // the turn: the "Billed N tokens" the cost tooltip shows beside the summed
  // charge. `usageTokens` below keeps the last round's figure the meter's
  // fallback and the projection rely on. Absent before any receipt and on
  // rows written before it existed.
  billedTokens?: number
  // The tickets whose receipts are in the sums above: a repeat is counted
  // once. In memory only, never persisted: a repeat can only arrive while the
  // turn streams, and a ticket id would tie the synced record to on-chain
  // activity.
  settledTicketIds?: string[]
  // The cost block a turn made before the SDK took over carried, from the
  // proxy's `zs.usage` SSE frame: the inference's USD value plus ALGO-fee
  // fields (advisory — the receipt does not sign these). Nothing writes it
  // now; it stays so those turns' cost footers still render. Null otherwise.
  proxyCost: ProxyUsageCost | null
  model: MessageModelAttribution | null
  // Per-turn BILLING tokens (prompt + completion) — the receipt-
  // authoritative aggregate the cost line bills against. On a built-in
  // tool-loop turn this is the cross-iteration sum (each internal upstream
  // call re-sends and re-bills its prefix), so it can be much larger than
  // the conversation actually occupies — that's `contextTokens`'s job, not
  // this field's. Hover-surfaced on the cost summary. Null on user messages,
  // before the receipt lands, and on legacy/hydrated rows pre-dating it.
  usageTokens: number | null
  // Window occupancy, not billing: the final upstream call's usage, where
  // `usageTokens` sums every prefix a tool loop re-sent. The meter, projection
  // floor and compaction gate read this one; never swap them.
  contextTokens: number | null
  // Answering model's declared context window (`/v1/zs/details`'s
  // models[].context_window) at the moment the turn completed clean.
  // Pinned alongside usageTokens so the per-turn ContextMeter's denominator
  // survives reload without re-probing the catalog. Null on user messages,
  // pre-usage-frame, when the probe never declared a window, and on legacy
  // hydrated rows pre-dating this field.
  contextWindow: number | null
  // `incomplete_details.reason`, e.g. `max_output_tokens` after a model spends
  // its budget reasoning. Orthogonal to `terminalReason`, which stays
  // 'completed-clean' because payment completed; the footer says the reply was
  // cut off so a blank one isn't mistaken for a hang.
  incompleteReason: string | null
  // Auto-compaction:
  // `compactedOut` marks superseded messages (kept locally in IDB and
  // surfaced via the anchor's expand affordance, but elided from the
  // wire payload and from the default render). `compactionAnchor`
  // marks the developer-role rollup message that replaces the elided
  // range on the wire. Both default to `false`; legacy hydrated rows
  // carry `false` per persistence read-tolerance.
  compactedOut: boolean
  compactionAnchor: boolean
  // Client-side notice marker (see schema.ts::Message.notice). When set, the
  // render layer draws this assistant turn as a purpose-built notice card
  // instead of markdown + the normal action footer. Optional / absent on every
  // ordinary turn. The turn still carries real `items` text so it rides the
  // wire as a normal assistant turn.
  notice?: MessageNotice
  // On the prompt of an edit started from the image viewer. Running the turn
  // again edits that picture; without it the prompt would go out as an ordinary
  // message.
  viewerEdit?: ViewerEdit
}

export type HydrationStatus = 'idle' | 'loading' | 'ready' | 'error'

export const conversationsAdapter = createEntityAdapter<Conversation>()
export const messagesAdapter = createEntityAdapter<ChatMessage>()

export interface ConversationState {
  conversations: EntityState<Conversation, string>
  messages: EntityState<ChatMessage, string>
  currentConversationId: string | null
  hydrationStatus: HydrationStatus
  error: ErrorPayload | null
  lastActualTokens: number | null
  // In-memory only. While any window is open the balance refetch is held, so
  // the sidebar doesn't flash the reserve's over-debit before the refund lands.
  // A Record, not a Set, to stay serializable. A reload starts it empty and
  // the reconciler corrects the balance from the `tickets` store.
  openSettlementWindows: Record<string, true>
  // Connectors switched on in a brand-new chat's + menu before its first send;
  // seeded onto the conversation `submitUserMessage` creates, then cleared. In
  // the slice rather than the composer so the picker's affordability floor
  // counts them too. In-memory only; absent means none.
  pendingActiveConnectors?: readonly ChatVendorId[]
}

// Returns the target's id plus every later message in the same
// conversation, in arbitrary order. Used by the regenerate +
// edit reducers to truncate from a point forward.
function collectFromHereOnward(state: ConversationState, target: ChatMessage): string[] {
  const out: string[] = [target.id]
  for (const id of state.messages.ids as string[]) {
    if (id === target.id) continue
    const m = state.messages.entities[id]
    if (!m) continue
    if (m.conversationId !== target.conversationId) continue
    if (m.createdAt > target.createdAt) out.push(m.id)
  }
  return out
}

// ─── Step timing (StepTiming in response-item.ts) ───────────────────

/** Ends every thought still running, in place, at `at`; true when one was. */
function closeOpenReasoning(items: ResponseItem[], at: string): boolean {
  let closed = false
  items.forEach((it, i) => {
    if (it.type === 'reasoning' && it.startedAt && !it.endedAt) {
      items[i] = { ...it, endedAt: at }
      closed = true
    }
  })
  return closed
}

/**
 * A closed thought that gets more text was reopened: a node that reuses item
 * ids across rounds (`rs_…`) appends a later round's thinking to an earlier
 * item. Its start moves forward by the gap, so end − start stays the time spent
 * thinking rather than spanning the tool round in between.
 */
function reopened(found: ReasoningItem, at: string | undefined): ReasoningItem {
  if (!at || !found.startedAt || !found.endedAt) return found
  const { endedAt, ...open } = found
  const gap = Date.parse(at) - Date.parse(endedAt)
  const start = Date.parse(found.startedAt)
  if (!Number.isFinite(gap) || !Number.isFinite(start) || gap <= 0) return open
  return { ...open, startedAt: new Date(start + gap).toISOString() }
}

/** The turn ended: any step left running ends with it. Empty when none did. */
function closedSteps(items: ResponseItem[], at: string): { items?: ResponseItem[] } {
  if (!items.some((it) => 'startedAt' in it && it.startedAt && !it.endedAt)) return {}
  return {
    items: items.map((it) =>
      'startedAt' in it && it.startedAt && !it.endedAt ? { ...it, endedAt: at } : it,
    ),
  }
}

const initialState: ConversationState = {
  conversations: conversationsAdapter.getInitialState(),
  messages: messagesAdapter.getInitialState(),
  currentConversationId: null,
  hydrationStatus: 'idle',
  error: null,
  lastActualTokens: null,
  openSettlementWindows: {},
}

export const conversationSlice = createSlice({
  name: 'conversation',
  initialState,
  reducers: {
    hydrationStarted(state) {
      state.hydrationStatus = 'loading'
      state.error = null
    },
    hydrationSucceeded(
      state,
      action: PayloadAction<{
        conversations: Conversation[]
        messages: ChatMessage[]
        currentConversationId: string | null
      }>,
    ) {
      conversationsAdapter.setAll(state.conversations, action.payload.conversations)
      messagesAdapter.setAll(state.messages, action.payload.messages)
      state.currentConversationId = action.payload.currentConversationId
      state.hydrationStatus = 'ready'
      // A profile's history is loading: nothing another profile switched on
      // for a new chat carries over.
      delete state.pendingActiveConnectors
    },
    hydrationFailed(state, action: PayloadAction<string>) {
      state.hydrationStatus = 'error'
      state.error = payloadFromMessage(action.payload, 'developer')
    },
    conversationCreated: {
      reducer(
        state,
        action: PayloadAction<{
          id: string
          createdAt: string
          developerContext: string
          systemPrompt: string
          activeConnectors?: readonly ChatVendorId[]
        }>,
      ) {
        const activeConnectors = action.payload.activeConnectors ?? []
        conversationsAdapter.addOne(state.conversations, {
          id: action.payload.id,
          createdAt: action.payload.createdAt,
          updatedAt: action.payload.createdAt,
          dirty: true,
          title: null,
          // Seeded from a pre-send per-conversation override set in the composer
          // on a brand-new chat; '' otherwise (falls back to the global prompt).
          systemPrompt: action.payload.systemPrompt,
          developerContext: action.payload.developerContext,
          pinnedAt: null,
          // Seeded from the + menu of a brand-new chat, like systemPrompt.
          ...(activeConnectors.length > 0 ? { activeConnectors } : {}),
          streamingMessageId: null,
          onDevicePhase: null,
          reserveConfirmedAt: null,
          compactionInProgress: false,
          completedSinceLastView: false,
        })
        state.currentConversationId = action.payload.id
        state.lastActualTokens = null
        state.error = null
        delete state.pendingActiveConnectors
      },
      prepare(payload?: {
        id?: string
        createdAt?: string
        developerContext?: string
        systemPrompt?: string
        activeConnectors?: readonly ChatVendorId[]
      }) {
        return {
          payload: {
            id: payload?.id ?? crypto.randomUUID(),
            createdAt: payload?.createdAt ?? new Date().toISOString(),
            developerContext: payload?.developerContext ?? defaultDeveloperContext(),
            systemPrompt: payload?.systemPrompt ?? '',
            ...(payload?.activeConnectors?.length
              ? { activeConnectors: payload.activeConnectors }
              : {}),
          },
        }
      },
    },
    // Deliberately sets neither `currentConversationId` nor the fork's
    // messages: the navigation that follows loads them through
    // switchConversation, which would no-op if the pointer already named the
    // fork, and only one conversation's messages stay resident. The thunk
    // dispatches after the IDB write lands, so that load finds the records.
    conversationForkInserted(state, action: PayloadAction<Conversation>) {
      conversationsAdapter.addOne(state.conversations, action.payload)
    },
    // Folder-mirror ingest from another device. Not `hydrationSucceeded`,
    // which empties messages and resets the current conversation (once a
    // minute, on a poll), and not a whole-object upsert, which would carry the
    // folder's in-memory fields and clobber a stream running on this device.
    // Field-wise over the durable half only.
    conversationsMerged(
      state,
      action: PayloadAction<{ conversations: Conversation[]; removedIds?: string[] }>,
    ) {
      for (const incoming of action.payload.conversations) {
        const existing = state.conversations.entities[incoming.id]
        if (!existing) {
          conversationsAdapter.addOne(state.conversations, {
            ...incoming,
            streamingMessageId: null,
            onDevicePhase: null,
            reserveConfirmedAt: null,
            compactionInProgress: false,
            completedSinceLastView: false,
          })
          continue
        }
        conversationsAdapter.updateOne(state.conversations, {
          id: incoming.id,
          changes: {
            createdAt: incoming.createdAt,
            updatedAt: incoming.updatedAt,
            dirty: incoming.dirty,
            title: incoming.title,
            systemPrompt: incoming.systemPrompt,
            developerContext: incoming.developerContext,
            pinnedAt: incoming.pinnedAt,
            activeConnectors: incoming.activeConnectors,
            trustedConnectors: incoming.trustedConnectors,
          },
        })
      }

      const removedIds = action.payload.removedIds ?? []
      if (removedIds.length === 0) return
      // Mirrors `conversationDeleted`'s post-condition: drop the entity, drop
      // its messages, and clear the pointer if the user was looking at it.
      const removedSet = new Set(removedIds)
      const orphanedMessageIds = (state.messages.ids as string[]).filter((id) => {
        const message = state.messages.entities[id]
        return message ? removedSet.has(message.conversationId) : false
      })
      messagesAdapter.removeMany(state.messages, orphanedMessageIds)
      conversationsAdapter.removeMany(state.conversations, removedIds)
      if (state.currentConversationId && removedSet.has(state.currentConversationId)) {
        state.currentConversationId = null
      }
    },
    // A blank title becomes null so the next send names the chat again.
    // `updatedAt` is not bumped: a rename must not re-sort the rail.
    conversationRenamed(state, action: PayloadAction<{ id: string; title: string | null }>) {
      const conv = state.conversations.entities[action.payload.id]
      if (!conv) return
      const requested = action.payload.title
      const normalized =
        requested === null
          ? null
          : (() => {
              const t = requested.trim()
              return t.length > 0 ? t : null
            })()
      if (conv.title === normalized) return
      conv.title = normalized
      conv.dirty = true
    },
    // Dispatched before `streamTerminated`, so the message is persisted with
    // the sentinel already stripped. The title applies only while the current
    // one is still `replaceableTitle` (the heuristic) or null, so a rename is
    // never clobbered. No `updatedAt` bump, as for a rename.
    conversationTitleGenerated(
      state,
      action: PayloadAction<{
        conversationId: string
        messageId: string
        title: string
        replaceableTitle: string | null
      }>,
    ) {
      const message = state.messages.entities[action.payload.messageId]
      if (message) {
        let stripped = false
        for (const item of message.items) {
          if (item.type !== 'text') continue
          // Lenient strip: this reducer is only ever dispatched from the
          // first-turn title path, so mangled-tail / label-less sentinels are
          // recovered here too — keeping stored content, export, and compaction
          // free of the leak that the strict display strip intentionally leaves.
          const extracted = extractTitleSentinel(item.text, { lenient: true })
          if (extracted) {
            item.text = extracted.rest
            stripped = true
          }
        }
        if (stripped) message.dirty = true
      }
      const conv = state.conversations.entities[action.payload.conversationId]
      if (!conv) return
      if (conv.title === null || conv.title === action.payload.replaceableTitle) {
        conv.title = action.payload.title
        conv.dirty = true
      }
    },
    // Pin a conversation: stamp `pinnedAt` so the sidebar lifts it into the
    // PINNED section (ordered newest-pin-first). Like rename, pinning is
    // metadata — set `dirty` but do NOT bump `updatedAt`. No-op when already
    // pinned so a redundant dispatch doesn't re-stamp the timestamp (which
    // would reorder the PINNED section). Timestamp is stamped in `prepare`
    // to keep the reducer pure.
    conversationPinned: {
      reducer(state, action: PayloadAction<{ id: string; pinnedAt: string }>) {
        const conv = state.conversations.entities[action.payload.id]
        if (!conv || conv.pinnedAt !== null) return
        conv.pinnedAt = action.payload.pinnedAt
        conv.dirty = true
      },
      prepare(payload: { id: string; pinnedAt?: string }) {
        return {
          payload: {
            id: payload.id,
            pinnedAt: payload.pinnedAt ?? new Date().toISOString(),
          },
        }
      },
    },
    // Unpin: clear `pinnedAt`, returning the conversation to the history
    // list. No-op when already unpinned. Metadata edit — `dirty` only.
    conversationUnpinned(state, action: PayloadAction<{ id: string }>) {
      const conv = state.conversations.entities[action.payload.id]
      if (!conv || conv.pinnedAt === null) return
      conv.pinnedAt = null
      conv.dirty = true
    },
    // The + menu of a chat that doesn't exist yet. Cleared when the chat is
    // created or the view moves to another chat.
    pendingConnectorsSet(state, action: PayloadAction<readonly ChatVendorId[]>) {
      if (action.payload.length > 0) state.pendingActiveConnectors = [...action.payload]
      else delete state.pendingActiveConnectors
    },
    // The connectors on in this chat (the + menu's per-chat switches). Config
    // edit, like the system-prompt override below: `dirty`, no `updatedAt`
    // bump. No-op when unchanged. An empty list drops the field so the record
    // goes back to the shape a chat that never used connectors has.
    conversationConnectorsSet(
      state,
      action: PayloadAction<{ id: string; vendorIds: readonly ChatVendorId[] }>,
    ) {
      const conv = state.conversations.entities[action.payload.id]
      if (!conv) return
      const next = action.payload.vendorIds
      const prev = conv.activeConnectors ?? []
      if (prev.length === next.length && prev.every((v, i) => v === next[i])) return
      if (next.length > 0) conv.activeConnectors = [...next]
      else delete conv.activeConnectors
      conv.dirty = true
    },
    // "Always allow in this chat" for a connector. Only ever grows from the
    // chat: removing trust means removing the chat (or turning approvals off).
    // Config edit like the one above: `dirty`, no `updatedAt` bump.
    conversationConnectorTrusted(
      state,
      action: PayloadAction<{ id: string; vendorId: ChatVendorId }>,
    ) {
      const conv = state.conversations.entities[action.payload.id]
      if (!conv) return
      const prev = conv.trustedConnectors ?? []
      if (prev.includes(action.payload.vendorId)) return
      conv.trustedConnectors = [...prev, action.payload.vendorId]
      conv.dirty = true
    },
    // '' means "use the profile prompt". A config edit: dirty, but no
    // `updatedAt` bump, so the history list doesn't reorder.
    conversationSystemPromptSet(
      state,
      action: PayloadAction<{ id: string; systemPrompt: string }>,
    ) {
      const conv = state.conversations.entities[action.payload.id]
      if (!conv || conv.systemPrompt === action.payload.systemPrompt) return
      conv.systemPrompt = action.payload.systemPrompt
      conv.dirty = true
    },
    // Removes a single conversation and all its messages from in-memory
    // state. The persistence-listener middleware mirrors the deletion to
    // IDB. If the deleted conversation was current, we drop the pointer to
    // null — same shape as `sessionCleared`'s post-condition. Selecting a
    // neighbour is left to the user (matches the current UX where "no
    // selection" renders an empty chat pane).
    conversationDeleted(state, action: PayloadAction<{ id: string }>) {
      const { id } = action.payload
      conversationsAdapter.removeOne(state.conversations, id)
      const orphanIds = Object.values(state.messages.entities)
        .filter((m): m is ChatMessage => !!m && m.conversationId === id)
        .map((m) => m.id)
      if (orphanIds.length > 0) {
        messagesAdapter.removeMany(state.messages, orphanIds)
      }
      if (state.currentConversationId === id) {
        state.currentConversationId = null
        state.lastActualTokens = null
        state.error = null
      }
    },
    currentConversationSet(state, action: PayloadAction<string | null>) {
      if (state.currentConversationId !== action.payload) {
        state.lastActualTokens = null
        state.error = null
        // A new chat starts with none on, whichever chat was open before.
        delete state.pendingActiveConnectors
      }
      state.currentConversationId = action.payload
      // Clear the sidebar's "new content since you last looked" affordance
      // for the conversation the user is switching into. Set in the
      // `streamTerminated` reducer when a stream finishes in a non-current
      // conversation; cleared here on view. Reading currentConversationId
      // for an "am I active?" UI affordance check is distinct from the
      // rule against reading it to identify an action's owner.
      if (action.payload) {
        const conv = state.conversations.entities[action.payload]
        if (conv && conv.completedSinceLastView) {
          conv.completedSinceLastView = false
        }
      }
    },
    // Scoped to one conversation, never a global `setAll`: a streaming
    // message exists only in memory until `streamTerminated` persists it, so
    // wiping it would strand its deltas and lose the generation. Other
    // conversations keep their messages only while streaming or compacting,
    // which bounds memory.
    messagesReplacedForConversation(
      state,
      action: PayloadAction<{
        conversationId: string
        messages: ChatMessage[]
      }>,
    ) {
      const { conversationId, messages } = action.payload
      const targetConv = state.conversations.entities[conversationId]
      const targetInFlightId = targetConv?.streamingMessageId ?? null

      // A compacting conversation has no `streamingMessageId`, but pruning it
      // would leave `conversationCompacted` nothing to mark and silently lose
      // the compaction.
      const toRemove: string[] = []
      for (const id of state.messages.ids as string[]) {
        const m = state.messages.entities[id]
        if (!m) continue
        if (m.conversationId === conversationId) {
          if (m.id !== targetInFlightId) toRemove.push(m.id)
          continue
        }
        const owner = state.conversations.entities[m.conversationId]
        if (owner && (owner.streamingMessageId !== null || owner.compactionInProgress)) {
          continue
        }
        toRemove.push(m.id)
      }
      if (toRemove.length > 0) {
        messagesAdapter.removeMany(state.messages, toRemove)
      }
      const toUpsert =
        targetInFlightId === null ? messages : messages.filter((m) => m.id !== targetInFlightId)
      if (toUpsert.length > 0) {
        messagesAdapter.upsertMany(state.messages, toUpsert)
      }
    },
    userMessageSubmitted: {
      reducer(
        state,
        action: PayloadAction<{
          id: string
          conversationId: string
          items: ResponseItem[]
          createdAt: string
        }>,
      ) {
        messagesAdapter.addOne(state.messages, {
          id: action.payload.id,
          conversationId: action.payload.conversationId,
          role: 'user',
          createdAt: action.payload.createdAt,
          terminalReason: null,
          dirty: true,
          items: action.payload.items,
          microUsdcCharged: null,
          cachedInputCount: null,
          proxyCost: null,
          model: null,
          usageTokens: null,
          contextTokens: null,
          contextWindow: null,
          incompleteReason: null,
          compactedOut: false,
          compactionAnchor: false,
        })
        const conv = state.conversations.entities[action.payload.conversationId]
        if (conv) {
          conv.updatedAt = action.payload.createdAt
          conv.dirty = true
          if (conv.title === null) {
            conv.title = deriveHeuristicTitle(action.payload.items)
          }
        }
        state.error = null
      },
      prepare(input: {
        content: string
        attachments?: SubmittedAttachment[]
        conversationId: string
      }) {
        const items: ResponseItem[] = []
        if (input.content.length > 0) {
          const textItem: TextItem = {
            type: 'text',
            id: crypto.randomUUID(),
            text: input.content,
            annotations: [],
          }
          items.push(textItem)
        }
        for (const a of input.attachments ?? []) {
          items.push(attachmentToItem(a))
        }
        return {
          payload: {
            id: crypto.randomUUID(),
            conversationId: input.conversationId,
            items,
            createdAt: new Date().toISOString(),
          },
        }
      },
    },
    // Lightbox image-edit submission. The user clicked Edit on a generated
    // image in the lightbox and typed a prompt. The seed image is an
    // existing assistant-produced image, not a user attachment — so the
    // reducer adds a text-only user message that names it, and lets the
    // listener run the edit with an explicit seed + binding (bypassing both
    // the auto-mode classifier and the persisted (operator, model) pair).
    imageEditFromLightboxRequested: {
      reducer(
        state,
        action: PayloadAction<{
          id: string
          conversationId: string
          items: ResponseItem[]
          createdAt: string
          seed: { id: string; dataUrl: string; mime: ImageMime }
          binding: {
            operatorId: bigint
            nodeId: bigint
            modelId: string
            baseUrl: string
            contextWindow: number | null
            maxOutputTokens: number | null
            outputModalities: string[]
            inputModalities: string[]
            // The selection's attested-only pin, which the edit's routing honours.
            requireTee?: boolean
          }
        }>,
      ) {
        messagesAdapter.addOne(state.messages, {
          id: action.payload.id,
          conversationId: action.payload.conversationId,
          role: 'user',
          createdAt: action.payload.createdAt,
          terminalReason: null,
          dirty: true,
          items: action.payload.items,
          microUsdcCharged: null,
          cachedInputCount: null,
          proxyCost: null,
          model: null,
          usageTokens: null,
          contextTokens: null,
          contextWindow: null,
          incompleteReason: null,
          compactedOut: false,
          compactionAnchor: false,
          viewerEdit: {
            imageId: action.payload.seed.id,
            requireTee: action.payload.binding.requireTee === true,
          },
        })
        const conv = state.conversations.entities[action.payload.conversationId]
        if (conv) {
          conv.updatedAt = action.payload.createdAt
          conv.dirty = true
        }
        state.error = null
      },
      prepare(input: {
        prompt: string
        conversationId: string
        seed: { id: string; dataUrl: string; mime: ImageMime }
        binding: {
          operatorId: bigint
          nodeId: bigint
          modelId: string
          baseUrl: string
          contextWindow: number | null
          maxOutputTokens: number | null
          outputModalities: string[]
          inputModalities: string[]
          requireTee?: boolean
        }
      }) {
        const items: ResponseItem[] = []
        if (input.prompt.length > 0) {
          const textItem: TextItem = {
            type: 'text',
            id: crypto.randomUUID(),
            text: input.prompt,
            annotations: [],
          }
          items.push(textItem)
        }
        return {
          payload: {
            id: crypto.randomUUID(),
            conversationId: input.conversationId,
            items,
            createdAt: new Date().toISOString(),
            seed: input.seed,
            binding: input.binding,
          },
        }
      },
    },
    // Auto mode seats the turn with `model: null` so the pending indicator
    // shows during a cold router load, then fills the model in here; failover
    // re-points it to each attempt's node.
    assistantMessageModelAttributed(
      state,
      action: PayloadAction<{
        messageId: string
        // Required here, unlike on a stored message: each re-attribution
        // replaces the model whole, and one without the rail would leave the
        // turn's cost line on Algorand's fee.
        model: (MessageModelAttribution & { rail: Rail }) | null
      }>,
    ) {
      const m = state.messages.entities[action.payload.messageId]
      if (!m || m.role !== 'assistant') return
      m.model = action.payload.model
      m.dirty = true
    },
    // Report the in-flight turn's on-device work phase (rung-2 document RAG) so
    // the pending indicator can name it as device-side rather than operator
    // latency. The listener dispatches `loading-model` / `indexing` as retrieval
    // proceeds, then `null` once on-device work is done and operator inference
    // begins. In-memory only — never persisted (no `dirty` bump).
    assistantOnDevicePhaseChanged(
      state,
      action: PayloadAction<{
        conversationId: string
        phase: OnDevicePhase | null
      }>,
    ) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (!conv) return
      conv.onDevicePhase = action.payload.phase
    },
    // Reserve succeeded (HTTP 200) for the in-flight turn: clear the `reserving`
    // phase back to the normal "Thinking…" AND stamp the reserve-success time so
    // the pending indicator re-keys its elapsed timer to the post-reserve wait.
    // Distinct from `assistantOnDevicePhaseChanged({ phase: null })` (which the
    // RAG path also fires) precisely because only the reserve leg should move the
    // timer's start. `at` is stamped by the listener callback to keep this pure.
    // In-memory only — never persisted (no `dirty` bump).
    assistantReserveConfirmed(
      state,
      action: PayloadAction<{
        conversationId: string
        at: string
      }>,
    ) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (!conv) return
      conv.onDevicePhase = null
      conv.reserveConfirmedAt = action.payload.at
    },
    assistantMessageStarted: {
      reducer(
        state,
        action: PayloadAction<{
          id: string
          conversationId: string
          createdAt: string
          model: MessageModelAttribution | null
        }>,
      ) {
        messagesAdapter.addOne(state.messages, {
          id: action.payload.id,
          conversationId: action.payload.conversationId,
          role: 'assistant',
          createdAt: action.payload.createdAt,
          terminalReason: null,
          dirty: true,
          items: [],
          microUsdcCharged: null,
          cachedInputCount: null,
          proxyCost: null,
          model: action.payload.model,
          usageTokens: null,
          contextTokens: null,
          contextWindow: null,
          incompleteReason: null,
          compactedOut: false,
          compactionAnchor: false,
        })
        const conv = state.conversations.entities[action.payload.conversationId]
        if (conv) {
          conv.streamingMessageId = action.payload.id
          // Fresh turn: clear any phase left by a prior turn so the indicator
          // starts from the normal "Thinking…" until RAG (if any) reports, and
          // drop the prior turn's reserve-success stamp so the timer re-keys.
          conv.onDevicePhase = null
          conv.reserveConfirmedAt = null
          // Fresh turn: drop any prior image-stream progress/preview so a new
          // image turn's loader doesn't flash the previous turn's render.
          conv.imageStreamProgress = null
          conv.imageStreamPreview = null
        }
      },
      prepare(input: {
        id: string
        conversationId: string
        afterCreatedAt?: string
        model?: MessageModelAttribution | null
      }) {
        // Millisecond-resolution wall clock can tie with the immediately
        // preceding userMessageSubmitted stamp. Under a tie IDB's compound
        // [conversationId, createdAt] index falls back to primary-key (UUID)
        // ordering, inverting the turn on hydration ~50% of the time. Bump
        // by 1ms when we'd otherwise tie or regress.
        const nowIso = new Date().toISOString()
        let createdAt = nowIso
        if (input.afterCreatedAt && input.afterCreatedAt >= nowIso) {
          const bumpedMs = new Date(input.afterCreatedAt).getTime() + 1
          createdAt = new Date(bumpedMs).toISOString()
        }
        return {
          payload: {
            id: input.id,
            conversationId: input.conversationId,
            createdAt,
            model: input.model ?? null,
          },
        }
      },
    },
    textDeltaAppended(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        delta: string
        /** When the delta arrived (see StepTiming); the answer starting ends any thought. */
        at?: string
      }>,
    ) {
      const { messageId, itemId, delta, at } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      // Every delta, not only a new item's first: with ids reused across
      // rounds the answer can continue an existing item.
      if (at) closeOpenReasoning(items, at)
      const idx = items.findIndex((it) => it.type === 'text' && it.id === itemId)
      if (idx === -1) {
        const created: TextItem = {
          type: 'text',
          id: itemId,
          text: delta,
          annotations: [],
        }
        items.push(created)
      } else {
        const found = items[idx] as TextItem
        items[idx] = { ...found, text: found.text + delta }
      }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    reasoningDeltaAppended(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        delta: string
        /** When the delta arrived (see StepTiming). */
        at?: string
      }>,
    ) {
      const { messageId, itemId, delta, at } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex((it) => it.type === 'reasoning' && it.id === itemId)
      if (idx === -1) {
        const created: ReasoningItem = {
          type: 'reasoning',
          id: itemId,
          text: delta,
          ...(at ? { startedAt: at } : {}),
        }
        items.push(created)
      } else {
        const found = items[idx] as ReasoningItem
        items[idx] = { ...reopened(found, at), text: found.text + delta }
      }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    toolCallArgumentsAppended(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        delta: string
      }>,
    ) {
      const { messageId, itemId, delta } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex((it) => it.type === 'tool_call' && it.id === itemId)
      if (idx === -1) {
        // A tool_call delta arriving before its outputItemOpened seat is a
        // protocol surprise; skip rather than fabricate a name-less call.
        return
      }
      const found = items[idx] as ToolCallItem
      items[idx] = { ...found, arguments: found.arguments + delta }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    // A client tool with `saveOutput` ran (stream/client-tools.ts): keep its
    // output on the call's display item so later turns replay it. `arguments`
    // is rewritten from the call the loop actually ran — a provider that sends
    // the arguments whole on `output_item.done`, with no deltas, would
    // otherwise leave the saved call empty.
    //
    // Item ids can repeat across rounds (the node's chat→responses translator
    // mints `fc_synthetic_0` whenever the upstream chunk id is empty), and
    // outputItemOpened then never seats the later round's item.
    // So the output lands on the matching item only while it has none yet;
    // otherwise it gets an item of its own rather than overwriting an earlier
    // call's result.
    toolCallOutputRecorded(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        callId: string
        name: string
        arguments: string
        output: string
      }>,
    ) {
      const { messageId, itemId, callId, name, arguments: args, output } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex(
        (it) => it.type === 'tool_call' && it.id === itemId && it.output === undefined,
      )
      if (idx === -1) {
        items.push({
          type: 'tool_call',
          id: `${itemId}:${callId}`,
          name,
          arguments: args,
          callId,
          output,
        })
        messagesAdapter.updateOne(state.messages, { id: messageId, changes: { items } })
        return
      }
      const found = items[idx] as ToolCallItem
      items[idx] = { ...found, arguments: args, callId, output }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    // A connector tool ran (its output is never saved). The call's item is what
    // tells later turns the conversation carries connector content
    // (messagesUseConnectors), so it must exist under the connector's name. It
    // usually does, via outputItemOpened — but when item ids repeat across
    // rounds (see toolCallOutputRecorded), a connector call after a docs or
    // table call in the same turn never gets a seat of its own. No output and
    // no callId, so replay still drops it and the wire is unchanged.
    connectorCallSeated(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        callId: string
        name: string
        /**
         * The call's own item (ClientToolCall.seatId), when the loop knows it.
         * An earlier call of the SAME tool can hold `itemId` (nodes restart
         * synthetic ids per request), so the id-and-name check alone would
         * mistake that call's item for this one's and seat nothing.
         */
        seatId?: string
      }>,
    ) {
      const { messageId, itemId, callId, name, seatId } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const own = seatId ?? itemId
      if (existing.items.some((it) => it.type === 'tool_call' && it.id === own && it.name === name))
        return
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: {
          items: [
            ...existing.items,
            { type: 'tool_call', id: seatId ?? `${itemId}:${callId}`, name, arguments: '' },
          ],
        },
      })
    },
    // A connector call ended without its result reaching the model (denied,
    // not sent, unanswered, or held back by a limit). Recorded on the call's
    // own item so a reloaded thread says so rather than "Searched…". A call
    // whose item id an earlier call took has no item yet; it gets one under
    // its seat id.
    connectorCallDecided(
      state,
      action: PayloadAction<{
        messageId: string
        /** The call's own item (ClientToolCall.seatId). */
        seatId: string
        name: string
        decision: NonNullable<ToolCallItem['connectorDecision']>
      }>,
    ) {
      const { messageId, seatId, name, decision } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex(
        (it) => it.type === 'tool_call' && it.id === seatId && it.name === name,
      )
      if (idx === -1) {
        items.push({
          type: 'tool_call',
          id: seatId,
          name,
          arguments: '',
          connectorDecision: decision,
        })
      } else {
        items[idx] = { ...(items[idx] as ToolCallItem), connectorDecision: decision }
      }
      messagesAdapter.updateOne(state.messages, { id: messageId, changes: { items } })
    },
    // A client tool's run, start to end (stream/client-tools.ts), stamped on
    // the call's own item once it has one. A call whose item an earlier call
    // took and that left nothing to seat (a docs search) has none: no stamp.
    toolCallTimed(
      state,
      action: PayloadAction<{
        messageId: string
        /** The call's own item (ClientToolCall.seatId). */
        seatId: string
        name: string
        startedAt: string
        endedAt: string
      }>,
    ) {
      const { messageId, seatId, name, startedAt, endedAt } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const idx = existing.items.findIndex(
        (it) => it.type === 'tool_call' && it.id === seatId && it.name === name,
      )
      if (idx === -1) return
      const items = existing.items.slice()
      items[idx] = { ...(items[idx] as ToolCallItem), startedAt, endedAt }
      messagesAdapter.updateOne(state.messages, { id: messageId, changes: { items } })
    },
    outputItemOpened(
      state,
      action: PayloadAction<{
        messageId: string
        item: ResponseItem
        /** When the item opened (see StepTiming): a reasoning or zs_* step starts here. */
        at?: string
      }>,
    ) {
      const { messageId, item, at } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      // The model moving on is the end of its thought, whether or not the
      // reasoning item's own close event comes (some upstreams skip it), and
      // whether or not this item gets a seat of its own (ids can repeat).
      const closed = at && item.type !== 'reasoning' ? closeOpenReasoning(items, at) : false
      if (existing.items.some((it) => it.id === item.id)) {
        if (closed) messagesAdapter.updateOne(state.messages, { id: messageId, changes: { items } })
        return
      }
      const stamped =
        at && (item.type === 'reasoning' || item.type === 'zs_tool_call') && !item.startedAt
          ? { ...item, startedAt: at }
          : item
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items: [...items, stamped] },
      })
    },
    // Appends an Annotation to the matching TextItem.annotations array.
    // Seated for the `response.output_text.annotation.added` SSE event: annotations live
    // on TextItem, anchored by the wire's `item_id`. Defensive: ignored
    // when the message is unknown or has no TextItem with `itemId` —
    // protocol drift shouldn't tear down state.
    annotationAdded(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        annotation: Annotation
      }>,
    ) {
      const { messageId, itemId, annotation } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex((it) => it.type === 'text' && it.id === itemId)
      if (idx === -1) return
      const found = items[idx] as TextItem
      items[idx] = {
        ...found,
        annotations: [...found.annotations, annotation],
      }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    // Flips a ZsToolCallItem's status (in_progress → completed) in place.
    // The activity strip
    // reads off this field to render the activity strip. Closure of a
    // zs tool round is conveyed through the explicit status flip, NOT
    // through outputItemClosed — see that reducer's comment for why.
    zsToolCallStatusChanged(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        status: 'in_progress' | 'completed'
        // What the round is doing (SPEC §5.3.1 `action`). The completed
        // frame is where `sources` — and a web_read's URL — first appear,
        // so this arrives on a status change that may otherwise be a no-op.
        toolAction?: ZsToolCallAction
        /** When the frame arrived (see StepTiming): `completed` ends the step. */
        at?: string
      }>,
    ) {
      const { messageId, itemId, status, toolAction, at } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex((it) => it.type === 'zs_tool_call' && it.id === itemId)
      if (idx === -1) return
      const found = items[idx] as ZsToolCallItem
      // Bail only when there is genuinely nothing to apply. Testing status
      // alone would drop the completed frame's sources whenever the item is
      // already in that status (a replayed or duplicated frame), which reads
      // as a flaky renderer rather than a reducer bug.
      if (found.status === status && !toolAction) return
      items[idx] = {
        ...found,
        status,
        ...(toolAction ? { action: toolAction } : {}),
        ...(status === 'completed' && at && !found.endedAt ? { endedAt: at } : {}),
      }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    // Seats in-flight sampling progress on an image tool round's
    // ZsToolCallItem (from `response.zs_image.progress` frames). The in-loop
    // loader reads `progress.value/max` as a determinate fraction. No-op once
    // the item has flipped to `completed` (the resolved image supersedes the
    // loader) or if it isn't in flight.
    zsImageProgress(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        value: number
        max: number
        node?: string
      }>,
    ) {
      const { messageId, itemId, value, max, node } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex((it) => it.type === 'zs_tool_call' && it.id === itemId)
      if (idx === -1) return
      const found = items[idx] as ZsToolCallItem
      if (found.status === 'completed') return
      items[idx] = { ...found, progress: { value, max, node } }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    // Seats the latest intermediate preview render on an image tool round's
    // ZsToolCallItem (from `response.zs_image.partial` frames). Only the most
    // recent preview is kept. No-op once completed or if not in flight.
    zsImagePartial(
      state,
      action: PayloadAction<{
        messageId: string
        itemId: string
        dataUrl: string
      }>,
    ) {
      const { messageId, itemId, dataUrl } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const items = existing.items.slice()
      const idx = items.findIndex((it) => it.type === 'zs_tool_call' && it.id === itemId)
      if (idx === -1) return
      const found = items[idx] as ZsToolCallItem
      if (found.status === 'completed') return
      items[idx] = { ...found, preview: { dataUrl } }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items },
      })
    },
    // Dedicated-route (/v1/images/*) streaming progress — seats whole-workflow
    // sampling progress on the conversation's transient in-flight state (no
    // zs_tool_call item exists on this route). Read by the image-route loader.
    imageRouteProgress(
      state,
      action: PayloadAction<{ conversationId: string; value: number; max: number }>,
    ) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (!conv) return
      conv.imageStreamProgress = { value: action.payload.value, max: action.payload.max }
    },
    // Dedicated-route streaming preview — seats the latest intermediate render.
    imageRoutePartial(state, action: PayloadAction<{ conversationId: string; dataUrl: string }>) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (!conv) return
      conv.imageStreamPreview = { dataUrl: action.payload.dataUrl }
    },
    // Ends a reasoning step (StepTiming). Tool calls end elsewhere: a zs_* round
    // on its `completed` frame, a client tool when the app finishes running it
    // (this event only says the model finished writing the call).
    outputItemClosed(
      state,
      action: PayloadAction<{ messageId: string; itemId: string; at?: string }>,
    ) {
      const { messageId, itemId, at } = action.payload
      if (!at) return
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const idx = existing.items.findIndex(
        (it) => it.type === 'reasoning' && it.id === itemId && it.startedAt && !it.endedAt,
      )
      if (idx === -1) return
      const items = existing.items.slice()
      items[idx] = { ...(items[idx] as ReasoningItem), endedAt: at }
      messagesAdapter.updateOne(state.messages, { id: messageId, changes: { items } })
    },
    streamTerminated: {
      reducer(
        state,
        action: PayloadAction<{
          messageId: string
          reason: TerminalReason
          terminatedAt: string
          // Optional content-truncation signal (Responses `incomplete_details`).
          // Set only on the clean-completion terminal for a turn the upstream
          // cut short (e.g. `'max_output_tokens'`); pinned so the footer's
          // "response was cut off" notice survives reload. Absent on natural
          // terminals and every non-clean terminal.
          incompleteReason?: string | null
        }>,
      ) {
        const existing = state.messages.entities[action.payload.messageId]
        if (existing) {
          messagesAdapter.updateOne(state.messages, {
            id: action.payload.messageId,
            changes: {
              terminalReason: action.payload.reason,
              finishedAt: action.payload.terminatedAt,
              ...closedSteps(existing.items, action.payload.terminatedAt),
              ...(action.payload.incompleteReason != null
                ? { incompleteReason: action.payload.incompleteReason }
                : {}),
            },
          })
          const conv = state.conversations.entities[existing.conversationId]
          if (conv) {
            conv.updatedAt = action.payload.terminatedAt
            conv.dirty = true
            conv.streamingMessageId = null
            // Stream over — drop any on-device phase so a late render can't
            // leave the indexing copy lingering past the turn, and clear the
            // reserve-success stamp so it can't re-key a later turn's timer.
            conv.onDevicePhase = null
            conv.reserveConfirmedAt = null
            conv.imageStreamProgress = null
            conv.imageStreamPreview = null
            // Reading the current id for a UI check is fine; never read it to
            // find an action's owner, which comes from the message.
            if (state.currentConversationId !== conv.id) {
              conv.completedSinceLastView = true
            }
          }
        }
      },
      prepare(input: {
        messageId: string
        reason: TerminalReason
        incompleteReason?: string | null
      }) {
        return {
          payload: {
            messageId: input.messageId,
            reason: input.reason,
            terminatedAt: new Date().toISOString(),
            ...(input.incompleteReason != null ? { incompleteReason: input.incompleteReason } : {}),
          },
        }
      },
    },
    // Truncates from this turn on, like an edit. Refuses compacted and anchor
    // messages as a backstop to the UI. Clears the token meter and any error so
    // neither describes the abandoned turn.
    assistantMessageRegenerated(
      state,
      action: PayloadAction<{ messageId: string; conversationId: string }>,
    ) {
      const { messageId, conversationId } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      if (existing.compactedOut || existing.compactionAnchor) return
      const removed = collectFromHereOnward(state, existing)
      messagesAdapter.removeMany(state.messages, removed)
      const conv = state.conversations.entities[conversationId]
      if (conv && conv.streamingMessageId !== null && removed.includes(conv.streamingMessageId)) {
        conv.streamingMessageId = null
      }
      state.error = null
      state.lastActualTokens = null
    },
    // Pre-seat retry: the stream errored before an assistant turn was
    // seated, so there's no message to drop — the conversation tail is
    // still the user message that triggered the failure. Clears the
    // lingering error + last-actual token meter (mirrors the regenerate
    // reducer's tail-end) and hands off to the listener, which streams
    // a fresh assistant turn against the unchanged user tail.
    assistantTurnRetried(state, _action: PayloadAction<{ conversationId: string }>) {
      state.error = null
      state.lastActualTokens = null
    },
    // An image-viewer edit first made without the attested-only constraint is
    // running again under it.
    viewerEditHeldToAttested(state, action: PayloadAction<{ messageId: string }>) {
      const prompt = state.messages.entities[action.payload.messageId]
      if (!prompt?.viewerEdit) return
      prompt.viewerEdit.requireTee = true
      prompt.dirty = true
    },
    // A turn blocked before dispatch still fills its slot: with real text items
    // it replays as an ordinary assistant turn, so roles keep alternating and a
    // later question isn't coalesced into the blocked prompt (which discarding
    // the slot did). The caller follows with `streamTerminated`.
    assistantNoticeApplied(
      state,
      action: PayloadAction<{
        messageId: string
        conversationId: string
        notice: MessageNotice
        text: string
      }>,
    ) {
      const { messageId, notice, text } = action.payload
      if (!state.messages.entities[messageId]) return
      const item: TextItem = { type: 'text', id: `${messageId}:notice`, text, annotations: [] }
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: { items: [item], notice, dirty: true },
      })
    },
    // Replaces the items in place and truncates everything after. Refuses
    // compacted, anchor and non-user messages as a backstop to the UI.
    userMessageEdited: {
      reducer(
        state,
        action: PayloadAction<{
          messageId: string
          conversationId: string
          items: ResponseItem[]
          editedAt: string
        }>,
      ) {
        const { messageId, items, editedAt } = action.payload
        const existing = state.messages.entities[messageId]
        if (!existing) return
        if (existing.role !== 'user') return
        if (existing.compactedOut || existing.compactionAnchor) return
        // Collect everything strictly after the target — the target's
        // items are replaced in place rather than dropped.
        const downstream: string[] = []
        for (const id of state.messages.ids as string[]) {
          const m = state.messages.entities[id]
          if (!m) continue
          if (m.conversationId !== existing.conversationId) continue
          if (m.id === existing.id) continue
          if (m.createdAt > existing.createdAt) downstream.push(m.id)
        }
        if (downstream.length > 0) {
          messagesAdapter.removeMany(state.messages, downstream)
        }
        messagesAdapter.updateOne(state.messages, {
          id: messageId,
          changes: { items, dirty: true },
        })
        const conv = state.conversations.entities[existing.conversationId]
        if (conv) {
          conv.updatedAt = editedAt
          conv.dirty = true
          if (conv.streamingMessageId !== null && downstream.includes(conv.streamingMessageId)) {
            conv.streamingMessageId = null
          }
        }
        state.error = null
        state.lastActualTokens = null
      },
      prepare(input: {
        messageId: string
        conversationId: string
        content: string
        attachments?: SubmittedAttachment[]
      }) {
        const items: ResponseItem[] = []
        if (input.content.length > 0) {
          const textItem: TextItem = {
            type: 'text',
            id: crypto.randomUUID(),
            text: input.content,
            annotations: [],
          }
          items.push(textItem)
        }
        for (const a of input.attachments ?? []) {
          items.push(attachmentToItem(a))
        }
        return {
          payload: {
            messageId: input.messageId,
            conversationId: input.conversationId,
            items,
            editedAt: new Date().toISOString(),
          },
        }
      },
    },
    streamErrored(state, action: PayloadAction<ErrorPayload>) {
      // Per-conversation streamingMessageId clearing is driven by the paired
      // `streamTerminated` (see startAssistantTurn onError) and by the
      // regenerate/edit reducers. `streamErrored` only owns the slice-root
      // banner-error channel — touching streamingMessageId here would clear
      // an unrelated conversation's spinner under parallel streams (e.g.
      // when a persistence failure for conv A fires while conv B is mid-
      // stream).
      state.error = action.payload
    },
    // User-driven dismissal of the current error payload (× on the inline
    // error tile, action button on the composer-blocker banner). The
    // existing auto-clear points (hydrationStarted, userMessageSubmitted,
    // streamTerminated, conversationCreated, currentConversationSet) keep
    // clearing on their own — this just gives the UI an explicit channel
    // so an undismissed error doesn't linger across reloads.
    chatErrorDismissed(state) {
      state.error = null
    },
    streamAbortRequested(_state, _action: PayloadAction<{ assistantMessageId: string }>) {
      // Handled by listener (filtered by `assistantMessageId`); reducer is a
      // no-op marker so dispatch works. The id scopes the abort to a single
      // conversation's in-flight stream under parallel streams.
    },
    tokenUsageReported(
      state,
      action: PayloadAction<{
        // BILLING figures (receipt-authoritative). On a built-in tool-loop
        // turn these are the cross-iteration AGGREGATE — every internal
        // upstream call re-sends and re-bills the growing context, so the
        // operator (and payer) pays for each step's prefill. Drives
        // `usageTokens` (the cost line) only.
        promptTokens: number
        completionTokens: number
        // The final upstream call's usage, for `contextTokens`; absent means
        // fall back to the billing sum.
        contextPromptTokens?: number
        contextCompletionTokens?: number
        // Optional: the assistant message the usage frame belongs to.
        // When provided, the figures are also pinned to that message's
        // `usageTokens` / `contextTokens` fields so the per-turn ContextMeter
        // survives reload (the global `lastActualTokens` is in-memory only).
        // The dispatch site in conversation/listeners.ts has the
        // assistantId in scope; legacy / test dispatches without an id
        // still update the global field.
        messageId?: string
        // Answering binding's declared context window. Pinned to the
        // message alongside the usage figures so the per-turn ContextMeter's
        // denominator survives reload (the live catalog window is resolved
        // only after the per-operator probe lands). Absent on legacy / test
        // dispatches.
        contextWindow?: number | null
      }>,
    ) {
      const { promptTokens, completionTokens, contextPromptTokens, contextCompletionTokens } =
        action.payload
      // Billing sum — what the cost line bills against (receipt aggregate).
      const rawSum = promptTokens + completionTokens
      // Context occupancy. Prefer the SDK-sourced final-call usage: it's the
      // real conversation size, free of the tool-loop re-prefill aggregate.
      // Fall back to the billing sum when no SDK usage was observed (legacy
      // rows, stripped usage chunk).
      let context =
        contextPromptTokens !== undefined
          ? contextPromptTokens + (contextCompletionTokens ?? 0)
          : rawSum
      const id = action.payload.messageId
      const msg = id ? state.messages.entities[id] : undefined
      // Node-side tools pad the final call with content the client never
      // stores or re-sends, so the SDK figure overstates what carries forward.
      if (msg && messageUsedServerSideTools(msg.items)) {
        const convoThrough: ContextEstimableMessage[] = []
        for (const mid of state.messages.ids as string[]) {
          const m = state.messages.entities[mid]
          if (m && m.conversationId === msg.conversationId && m.createdAt <= msg.createdAt) {
            convoThrough.push(m)
          }
        }
        context = persistedContextTokens(convoThrough)
      }
      // lastActualTokens drives the context display / dev meter only, so it
      // tracks the context figure (not the raw billing sum).
      state.lastActualTokens = context
      if (id && state.messages.entities[id]) {
        messagesAdapter.updateOne(state.messages, {
          id,
          changes: {
            usageTokens: rawSum,
            contextTokens: context,
            contextWindow: action.payload.contextWindow ?? null,
          },
        })
      }
    },
    // Fires when the settle is submitted (the SDK reports no confirmation), so
    // the refreshed balance may still predate the refund. RTK runs reducers
    // before listener effects, so the refresh listener sees the window closed.
    ticketSettleConfirmed(
      state,
      action: PayloadAction<{
        conversationId: string
        messageId: string
        ticketId: string
        txid: string
      }>,
    ) {
      delete state.openSettlementWindows[action.payload.ticketId]
    },
    // Timeout backstop: a settlement window whose settle hasn't been submitted
    // within 40s of its round's end (SETTLEMENT_WINDOW_TIMEOUT_MS), or whose
    // round never reports an end, is abandoned for suppression
    // purposes — dropped from the set so the 30s balance poll resumes as the
    // backstop. Dispatched by the per-window timer in listeners.ts. The SDK
    // still drives the real settlement.
    settlementWindowAbandoned(state, action: PayloadAction<{ ticketId: string }>) {
      delete state.openSettlementWindows[action.payload.ticketId]
    },
    // A turn's payment committed: freeze the displayed balance until this (and
    // every other open) window closes. The SDK's journal holds the ticket.
    settlementWindowOpened(state, action: PayloadAction<{ ticketId: string }>) {
      state.openSettlementWindows[action.payload.ticketId] = true
    },
    // Pin operator-signed authoritative receipt values onto
    // the message. A turn that runs client tools pays for each round
    // separately, so each receipt ADDS to the message's charge, cached count
    // and billed tokens, once per ticket: a repeated ticket is ignored.
    messageReceiptApplied(
      state,
      action: PayloadAction<{
        messageId: string
        ticketId: string
        microUsdcCharged: number
        cachedInputCount: number
        billedTokens: number
      }>,
    ) {
      const { messageId, ticketId } = action.payload
      const existing = state.messages.entities[messageId]
      if (!existing) return
      const settled = existing.settledTicketIds ?? []
      if (settled.includes(ticketId)) return
      messagesAdapter.updateOne(state.messages, {
        id: messageId,
        changes: {
          microUsdcCharged: (existing.microUsdcCharged ?? 0) + action.payload.microUsdcCharged,
          cachedInputCount: (existing.cachedInputCount ?? 0) + action.payload.cachedInputCount,
          billedTokens: (existing.billedTokens ?? 0) + action.payload.billedTokens,
          settledTicketIds: [...settled, ticketId],
        },
      })
    },
    // Auto-compaction: toggles the "Compacting earlier conversation…"
    // indicator. Started/Completed/Failed bracket the summarisation
    // request so the UI affordance can fire even before the slice's
    // anchor + flips land. The composer reads this to disable Send.
    // Per-conversation under parallel streams: a compaction in conv A
    // does not disable conv B's composer.
    compactionStarted(state, action: PayloadAction<{ conversationId: string }>) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (conv) {
        conv.compactionInProgress = true
      }
      state.error = null
    },
    // A marker for the listener, which runs the rollup preferring K=2.
    manualCompactionRequested(_state, _action: PayloadAction<{ conversationId: string }>) {},
    compactionCompleted(state, action: PayloadAction<{ conversationId: string }>) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (conv) {
        conv.compactionInProgress = false
      }
    },
    compactionFailed(
      state,
      action: PayloadAction<{ conversationId: string; error: ErrorPayload }>,
    ) {
      const conv = state.conversations.entities[action.payload.conversationId]
      if (conv) {
        conv.compactionInProgress = false
      }
      state.error = action.payload.error
    },
    // One dispatch, so other tabs see the anchor and the superseded flags land
    // together. The surviving turn's usage is replaced with a projection of the
    // new wire shape: the old figure describes a prompt that no longer exists,
    // and the ring should drop at once. `survivingAssistantId` is null on every
    // K=1 cut, which keeps no assistant turn.
    conversationCompacted: {
      reducer(
        state,
        action: PayloadAction<{
          conversationId: string
          anchorId: string
          anchorCreatedAt: string
          summary: string
          model: MessageModelAttribution | null
          supersededMessageIds: string[]
          // Char-walk projection of the post-compaction wire shape.
          // Pinned onto `survivingAssistantId` so the per-turn ring
          // drops to the new value immediately rather than holding
          // the stale pre-compaction actual. Provenance-wise this is
          // an estimate pinned-as-actual, superseded by the next
          // reply's `tokenUsageReported`.
          survivingUsageTokens: number | null
          // Newest assistant turn that survives the cut, resolved by
          // the thunk in the same walk that computes the projection.
          // The persistence listener writes this same turn, so IDB
          // carries the re-pin across a reload.
          survivingAssistantId: string | null
        }>,
      ) {
        const {
          conversationId,
          anchorId,
          anchorCreatedAt,
          summary,
          model,
          supersededMessageIds,
          survivingUsageTokens,
          survivingAssistantId,
        } = action.payload
        const anchorTextItem: TextItem = {
          type: 'text',
          id: crypto.randomUUID(),
          text: summary,
          annotations: [],
        }
        messagesAdapter.addOne(state.messages, {
          id: anchorId,
          conversationId,
          role: 'developer',
          createdAt: anchorCreatedAt,
          terminalReason: 'completed-clean',
          dirty: true,
          items: [anchorTextItem],
          microUsdcCharged: null,
          cachedInputCount: null,
          proxyCost: null,
          model,
          usageTokens: null,
          contextTokens: null,
          contextWindow: null,
          incompleteReason: null,
          compactedOut: false,
          compactionAnchor: true,
        })
        for (const id of supersededMessageIds) {
          if (state.messages.entities[id]) {
            messagesAdapter.updateOne(state.messages, {
              id,
              changes: { compactedOut: true },
            })
          }
        }
        if (survivingUsageTokens !== null && survivingAssistantId !== null) {
          const target = state.messages.entities[survivingAssistantId]
          // The guard keeps a stale id (a turn that vanished or was
          // rolled up while the summariser ran) from re-pinning a
          // message the wire no longer carries.
          if (
            target &&
            target.conversationId === conversationId &&
            target.role === 'assistant' &&
            !target.compactedOut
          ) {
            messagesAdapter.updateOne(state.messages, {
              id: survivingAssistantId,
              // The projection is a char-walk over the post-compaction wire
              // shape, so it IS the context figure (billing and context
              // coincide here). Pin both so the consumers' `contextTokens
              // ?? usageTokens` read doesn't surface the stale pre-compaction
              // contextTokens.
              changes: {
                usageTokens: survivingUsageTokens,
                contextTokens: survivingUsageTokens,
                dirty: true,
              },
            })
          }
        }
        const conv = state.conversations.entities[conversationId]
        if (conv) {
          conv.updatedAt = anchorCreatedAt
          conv.dirty = true
        }
        state.lastActualTokens = survivingUsageTokens
      },
      prepare(input: {
        conversationId: string
        summary: string
        supersededMessageIds: string[]
        model?: MessageModelAttribution | null
        anchorCreatedAt?: string
        survivingUsageTokens?: number | null
        survivingAssistantId?: string | null
      }) {
        return {
          payload: {
            conversationId: input.conversationId,
            anchorId: crypto.randomUUID(),
            anchorCreatedAt: input.anchorCreatedAt ?? new Date().toISOString(),
            summary: input.summary,
            model: input.model ?? null,
            supersededMessageIds: input.supersededMessageIds,
            survivingUsageTokens: input.survivingUsageTokens ?? null,
            survivingAssistantId: input.survivingAssistantId ?? null,
          },
        }
      },
    },
    // Cross-tab "history rewritten" reapply. Receiving tab passes the
    // freshly-loaded message list (decrypted from IDB by the cross-tab
    // listener) so the slice replaces its in-memory copy in one
    // transition. `meta.fromBroadcast` marks the dispatch so the
    // originating tab's listener doesn't echo it back.
    conversationHistoryRewritten: {
      reducer(
        state,
        action: PayloadAction<{
          conversationId: string
          messages: ChatMessage[]
        }>,
      ) {
        const { conversationId, messages: incoming } = action.payload
        // Swap the in-memory tail for the conversation. We replace
        // wholesale rather than diff because compaction touches a
        // potentially-large slice of history at once.
        const keep = Object.values(state.messages.entities).filter(
          (m): m is ChatMessage => !!m && m.conversationId !== conversationId,
        )
        messagesAdapter.setAll(state.messages, [...keep, ...incoming])
        state.lastActualTokens = null
      },
      prepare(input: { conversationId: string; messages: ChatMessage[]; fromBroadcast?: boolean }) {
        return {
          payload: {
            conversationId: input.conversationId,
            messages: input.messages,
          },
          meta: { fromBroadcast: input.fromBroadcast === true },
        }
      },
    },
    // Privacy invariant: every in-memory cleartext field goes on session end,
    // while the ciphertext in IndexedDB stays for warm restart (the persistence
    // listener skips this action). `meta.fromBroadcast` stops the cross-tab
    // listener echoing it back.
    sessionCleared: {
      reducer(state) {
        conversationsAdapter.removeAll(state.conversations)
        messagesAdapter.removeAll(state.messages)
        state.currentConversationId = null
        state.error = null
        state.lastActualTokens = null
        state.hydrationStatus = 'idle'
        state.openSettlementWindows = {}
        // A new chat's + menu choices belong to the profile that made them.
        delete state.pendingActiveConnectors
      },
      prepare(opts?: { fromBroadcast?: boolean }) {
        return {
          payload: undefined,
          meta: { fromBroadcast: opts?.fromBroadcast === true },
        }
      },
    },
  },
})

export const {
  hydrationStarted,
  hydrationSucceeded,
  hydrationFailed,
  conversationCreated,
  conversationForkInserted,
  conversationsMerged,
  conversationDeleted,
  conversationRenamed,
  conversationTitleGenerated,
  conversationPinned,
  conversationUnpinned,
  conversationSystemPromptSet,
  conversationConnectorsSet,
  pendingConnectorsSet,
  currentConversationSet,
  messagesReplacedForConversation,
  userMessageSubmitted,
  userMessageEdited,
  imageEditFromLightboxRequested,
  assistantMessageStarted,
  assistantMessageModelAttributed,
  assistantOnDevicePhaseChanged,
  assistantReserveConfirmed,
  textDeltaAppended,
  reasoningDeltaAppended,
  toolCallArgumentsAppended,
  toolCallOutputRecorded,
  connectorCallSeated,
  toolCallTimed,
  connectorCallDecided,
  conversationConnectorTrusted,
  outputItemOpened,
  outputItemClosed,
  zsToolCallStatusChanged,
  zsImageProgress,
  zsImagePartial,
  imageRouteProgress,
  imageRoutePartial,
  annotationAdded,
  streamTerminated,
  assistantMessageRegenerated,
  assistantTurnRetried,
  viewerEditHeldToAttested,
  assistantNoticeApplied,
  streamErrored,
  chatErrorDismissed,
  streamAbortRequested,
  tokenUsageReported,
  messageReceiptApplied,
  ticketSettleConfirmed,
  settlementWindowAbandoned,
  settlementWindowOpened,
  compactionStarted,
  compactionCompleted,
  compactionFailed,
  conversationCompacted,
  manualCompactionRequested,
  conversationHistoryRewritten,
  sessionCleared,
} = conversationSlice.actions

export default conversationSlice.reducer

interface HasConversation {
  conversation: ConversationState
}

const selectConversations = (s: HasConversation) => s.conversation.conversations
const selectMessagesState = (s: HasConversation) => s.conversation.messages
export const selectCurrentConversationId = (s: HasConversation) =>
  s.conversation.currentConversationId
export const selectHydrationStatus = (s: HasConversation) => s.conversation.hydrationStatus

// Open on-chain settlement windows. While any window is open the sidebar
// balance refetch is suppressed. Plain
// (unmemoized) reads over the Record — both are O(keys) and feed cheap
// scalar/boolean consumers, so memoization buys nothing.
export const selectOpenSettlementWindowCount = (s: HasConversation) =>
  Object.keys(s.conversation.openSettlementWindows).length
export const selectAnySettlementWindowOpen = (s: HasConversation) =>
  Object.keys(s.conversation.openSettlementWindows).length > 0

export const conversationSelectors =
  conversationsAdapter.getSelectors<HasConversation>(selectConversations)
export const messageSelectors = messagesAdapter.getSelectors<HasConversation>(selectMessagesState)

export const selectCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id] ?? null) : null),
)

const NO_CONNECTORS: readonly ChatVendorId[] = []

// The connectors on for the chat being viewed: the open conversation's, or a
// new chat's pending + menu choices. What the next turn will offer (before the
// connected / loaded / guardrails filters), and what the estimate counts.
export const selectActiveConnectorsForView = (s: HasConversation): readonly ChatVendorId[] => {
  const id = s.conversation.currentConversationId
  if (id === null) return s.conversation.pendingActiveConnectors ?? NO_CONNECTORS
  return s.conversation.conversations.entities[id]?.activeConnectors ?? NO_CONNECTORS
}

export const selectConversationsByUpdatedAtDesc = createSelector(
  [selectConversations],
  (conversations) => {
    const all = Object.values(conversations.entities).filter((c): c is Conversation => !!c)
    // Direct comparison on fixed-width ISO-8601 timestamps is roughly an
    // order of magnitude faster than localeCompare and yields equivalent
    // ordering. Selector runs on every dispatch — keep it cheap.
    all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    return all
  },
)

// Pinned conversations only, ordered newest-pin-first (by `pinnedAt`).
// Feeds the sidebar's PINNED section, which is lifted out of the history
// list. Fixed-width ISO-8601 timestamps compare directly (same fast path
// as the updatedAt sort above).
export const selectPinnedConversations = createSelector([selectConversations], (conversations) => {
  const pinned = Object.values(conversations.entities).filter(
    (c): c is Conversation => !!c && c.pinnedAt !== null,
  )
  pinned.sort((a, b) => {
    const ap = a.pinnedAt ?? ''
    const bp = b.pinnedAt ?? ''
    return ap < bp ? 1 : ap > bp ? -1 : 0
  })
  return pinned
})

// Unpinned conversations only, ordered by updatedAt desc — the history
// list below the PINNED section in normal (non-select) mode.
export const selectUnpinnedConversationsByUpdatedAtDesc = createSelector(
  [selectConversations],
  (conversations) => {
    const all = Object.values(conversations.entities).filter(
      (c): c is Conversation => !!c && c.pinnedAt === null,
    )
    all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    return all
  },
)

export const selectMessagesForCurrentConversation = createSelector(
  [selectMessagesState, selectCurrentConversationId],
  (messages, id) => {
    if (!id) return [] as ChatMessage[]
    const all = Object.values(messages.entities).filter(
      (m): m is ChatMessage => !!m && m.conversationId === id,
    )
    all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    return all
  },
)

export const selectIsHydrated = (s: HasConversation) => s.conversation.hydrationStatus === 'ready'

/** Anchors survive the filter; the render layer draws them as the
 *  "earlier conversation compacted" divider. */
export const selectVisibleMessagesForCurrentConversation = createSelector(
  [selectMessagesForCurrentConversation],
  (messages) => messages.filter((m) => !m.compactedOut),
)

// Per-conversation message reader for listener effects under parallel
// streams: the action's `conversationId` is authoritative for which
// conversation a turn belongs to, not the slice's current. Plain function (not
// `createSelector`) because a parameterised selector would defeat single-
// cache memoization without a per-id selector factory; the listener-effect
// callsites tolerate the allocation.
export const selectMessagesForConversation = (
  s: HasConversation,
  conversationId: string,
): ChatMessage[] => {
  const all = Object.values(s.conversation.messages.entities).filter(
    (m): m is ChatMessage => !!m && m.conversationId === conversationId,
  )
  all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
  return all
}

// Active conversation's in-flight stream — drives the composer's
// `isStreaming` gate (Stop vs. Submit, model-picker enablement, autoscroll,
// inline-edit affordances). Returns null when there is no current
// conversation OR when the current conversation has no stream in flight.
export const selectStreamingMessageIdForCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id]?.streamingMessageId ?? null) : null),
)

// Active conversation's on-device work phase — drives the pending indicator's
// "Indexing document…" copy while rung-2 RAG runs on the user's
// device. null (the common case) keeps the normal elapsed-based "Thinking…".
export const selectOnDevicePhaseForCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id]?.onDevicePhase ?? null) : null),
)

// Active conversation's reserve-success timestamp — re-keys the pending
// indicator's elapsed timer to the post-reserve wait. null before reserve
// confirms (or on reserve-less turns), which falls the timer back to createdAt.
export const selectReserveConfirmedAtForCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id]?.reserveConfirmedAt ?? null) : null),
)

// Active conversation's in-flight dedicated-route image-stream progress +
// latest preview — feeds the determinate image-route loader. null when no
// image stream is active (or on a buffered node).
export const selectImageStreamProgressForCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id]?.imageStreamProgress ?? null) : null),
)
export const selectImageStreamPreviewForCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id]?.imageStreamPreview ?? null) : null),
)

// Per-conversation streaming id by explicit conversationId — for sidebar
// in-flight indicators and any non-React reader.
export const selectStreamingMessageIdByConversation = (
  s: HasConversation,
  conversationId: string,
): string | null =>
  s.conversation.conversations.entities[conversationId]?.streamingMessageId ?? null

// Active conversation's compaction state — drives the composer's
// `Send` gate, manual-compaction clickability, and the in-thread
// "Compacting earlier conversation…" indicator. Returns false when
// there is no current conversation OR when the current conversation
// is not mid-compaction. Per-conversation under parallel streams,
// so a compaction
// in conv A does not gate conv B's composer.
export const selectCompactionInProgressForCurrentConversation = createSelector(
  [selectConversations, selectCurrentConversationId],
  (conversations, id) => (id ? (conversations.entities[id]?.compactionInProgress ?? false) : false),
)

// Per-conversation compaction state by explicit conversationId — defined
// for symmetry with `selectStreamingMessageIdByConversation` and any
// future non-React reader.
export const selectCompactionInProgressByConversation = (
  s: HasConversation,
  conversationId: string,
): boolean => s.conversation.conversations.entities[conversationId]?.compactionInProgress ?? false

// Sidebar "new content since you last looked" affordance — set by
// `streamTerminated` when a non-current conversation's stream finishes,
// cleared by `currentConversationSet` when the user switches in.
export const selectCompletedSinceLastViewByConversation = (
  s: HasConversation,
  conversationId: string,
): boolean => s.conversation.conversations.entities[conversationId]?.completedSinceLastView ?? false

/** Seeds the picker on conversation switch, so a chat continues on the model
 *  it last used. */
export const selectLastAssistantModelForCurrentConversation = createSelector(
  [selectMessagesForCurrentConversation],
  (messages): MessageModelAttribution | null => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'assistant' && m.model !== null) return m.model
    }
    return null
  },
)
