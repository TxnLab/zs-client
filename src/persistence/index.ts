import {
  deleteTicketRecord,
  getAllConversationRecords,
  getAllMessageRecords,
  getMessagesForConversation,
  getNonTerminalTicketRecords,
  putConversationRecord,
  putMessageRecord,
  writeForkedRecords,
} from './idb.ts'
import { conversationAAD, type EncryptionCodec, messageAAD } from './codec.ts'
import type {
  Conversation,
  ConversationRecord,
  Message,
  MessageModelAttribution,
  MessageRecord,
  PersistedTicket,
} from './schema.ts'
import type { ResponseItem } from '../state/conversation/response-item.ts'
import { isChatVendorId, type ChatVendorId } from '../connectors/chat-allowlist.ts'
import { isConnectorToolName } from '../connectors/connector-name.ts'
import type { MessageNotice, ViewerEdit } from '../state/conversation/slice.ts'
import type { ProxyUsageCost } from '../chat/cost-summary.ts'

export type {
  Conversation,
  ConversationRecord,
  Message,
  MessageModelAttribution,
  MessageRecord,
  PersistedTicket,
  TicketLocalStatus,
  TerminalReason,
} from './schema.ts'
export { conversationAAD, identityCodec, messageAAD, type EncryptionCodec } from './codec.ts'
export { createAgeCodec } from './age-codec.ts'
export {
  clearAll,
  deleteConversationDb,
  deleteConversationRecord,
  deleteMessageRecord,
  deleteTicketRecord,
  getActiveCredentialId,
  getAllConversationRecords,
  getAllMessageRecords,
  getMessagesForConversation,
  getMostRecentConversationRecord,
  getNonTerminalTicketRecords,
  importHistoryRecords,
  openDb,
  openDbForCredential,
  putConversationRecord,
  putMessageRecord,
  readProfileHistoryRecords,
  setActiveCredentialId,
  writeForkedRecords,
  writeProfileHistoryRecords,
  type HistoryImportCounts,
} from './idb.ts'
export {
  carryHistory,
  type HistoryCarryArgs,
  type HistoryCarryCounts,
  type HistoryCarrySource,
} from './history-carry.ts'
export { locateProfileByCodec, type ProfileLocatorResult } from './profile-locator.ts'

interface ConversationPriv {
  title: string | null
  systemPrompt: string
  // Optional on-disk: legacy records pre-dating the developer-role seed
  // ship without this key. Read-tolerance fallback to `''` lives in
  // `decryptConversation`, mirroring the `usageTokens ?? null` /
  // `proxyCost ?? null` pattern. No DB_VERSION bump.
  developerContext?: string
  // Optional on-disk: only present when the conversation is pinned. ISO
  // timestamp of when the user pinned it (drives the PINNED section's
  // newest-first order). Omitted when unpinned so legacy / unpinned
  // records keep the same on-disk shape; read-tolerance fallback to
  // `null` lives in `decryptConversation`. No DB_VERSION bump.
  pinnedAt?: string
  // Optional on-disk: only present while a connector is on for the chat
  // (connectors builds only). Omitted when none are, so every other record
  // keeps its shape. No DB_VERSION bump.
  activeConnectors?: string[]
  // Same rules: only present while the chat always allows a connector.
  trustedConnectors?: string[]
}

interface MessagePriv {
  items: ResponseItem[]
}

export interface HydrationResult {
  conversations: Conversation[]
  messages: Message[]
  currentConversationId: string | null
}

// Loads all conversations' decrypted titles/pubs so the sidebar list
// is immediately useful. No longer pre-sets `currentConversationId`
// or pre-loads the most-recent conversation's messages — the URL is the
// source of truth for the
// active conversation, and cold-start lands on /chat/new (via the
// /chat redirect) with no messages loaded until the user navigates
// to /chat/$id (sidebar click or first-send replace-navigate).
export async function hydrate(codec: EncryptionCodec): Promise<HydrationResult> {
  const records = await getAllConversationRecords()
  if (records.length === 0) {
    return { conversations: [], messages: [], currentConversationId: null }
  }
  const conversations: Conversation[] = []
  for (const rec of records) {
    try {
      conversations.push(await decryptConversation(codec, rec))
    } catch (err) {
      // Per-record tolerance: a single un-decryptable record (e.g. a stale
      // identityCodec() base64 blob written before the dek.content codec
      // landed on this branch, or a record sealed under a different
      // profile's key) must not abort hydration for the records that DO
      // belong to the active profile. Mirrors the diagnostics-side
      // decryptFromIDB skip-on-fail posture in src/diagnostics/hybrid-store.ts.
      console.warn(`[zs/persistence] dropping un-decryptable conversation ${rec.id}`, err)
    }
  }
  return { conversations, messages: [], currentConversationId: null }
}

export async function loadMessagesForConversation(
  codec: EncryptionCodec,
  conversationId: string,
): Promise<Message[]> {
  const messageRecords = await getMessagesForConversation(conversationId)
  const messages: Message[] = []
  for (const rec of messageRecords) {
    try {
      messages.push(await decryptMessage(codec, rec))
    } catch (err) {
      // Same per-record tolerance as `hydrate`. A foreign / legacy message
      // blob is dropped from the rendered thread rather than aborting the
      // whole load.
      console.warn(`[zs/persistence] dropping un-decryptable message ${rec.id}`, err)
    }
  }
  messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  return messages
}

// Whole-archive decrypt: every message record across ALL conversations, in one
// `getAllMessageRecords()` store read, decrypted independently. Each record's
// AAD binds `msg:{conversationId}:{id}` from its plaintext pub fields, so no
// per-conversation iteration or conversation-open is needed to decrypt.
//
// Powers the in-memory body-search index, which builds lazily on the first body
// search and
// never persists. Same per-record tolerance as `loadMessagesForConversation`:
// a foreign / legacy / un-decryptable blob (e.g. a record sealed under another
// profile's key) is dropped rather than aborting the whole pass. Compacted-out
// messages are included — body search is over the full local archive. Order is
// unspecified (mirrors `getAllMessageRecords`); the index does not rely on it.
export async function loadAllMessages(codec: EncryptionCodec): Promise<Message[]> {
  const records = await getAllMessageRecords()
  const messages: Message[] = []
  for (const rec of records) {
    try {
      messages.push(await decryptMessage(codec, rec))
    } catch (err) {
      console.warn(`[zs/persistence] dropping un-decryptable message ${rec.id}`, err)
    }
  }
  return messages
}

// Both return the record they just wrote. The folder mirror tees off the
// persistence listeners and needs the exact bytes that landed; returning them
// saves it a re-read and a second encryption (which, since AGE randomises
// every seal, would produce a *different* ciphertext for the same record and
// make the two copies gratuitously diverge).
export async function persistConversation(
  codec: EncryptionCodec,
  conversation: Conversation,
): Promise<ConversationRecord> {
  const record = await encryptConversation(codec, conversation)
  await putConversationRecord(record)
  return record
}

export async function persistMessage(
  codec: EncryptionCodec,
  message: Message,
): Promise<MessageRecord> {
  const record = await encryptMessage(codec, message)
  await putMessageRecord(record)
  return record
}

/**
 * Persist a forked conversation and its copied prefix in one atomic write —
 * the storage seam of a chat fork.
 * Re-encryption is mandatory, not optional: message AAD binds `msg:{conversationId}:{id}`
 * and conversation AAD binds `conv:{id}`, so each copied record is sealed here
 * under `dek.content` with its NEW ids in the AAD (fork mints fresh UUIDs). The
 * verbatim-ciphertext copy used by backup/restore/carry does not apply — that
 * preserves record ids; fork does not.
 */
export async function persistForkedConversation(
  codec: EncryptionCodec,
  conversation: Conversation,
  messages: Message[],
): Promise<void> {
  const conversationRecord = await encryptConversation(codec, conversation)
  const messageRecords: MessageRecord[] = []
  for (const m of messages) {
    messageRecords.push(await encryptMessage(codec, m))
  }
  await writeForkedRecords(conversationRecord, messageRecords)
}

// Exported for the folder mirror's split merge (persistence/mirror/pull.ts):
// when two devices concurrently edit different fields of one conversation —
// a rename here, a pin there — reconciling them is the one path that has to
// open the sealed blob, union the fields, and re-seal. Every other mirror
// path moves the ciphertext verbatim.
export async function encryptConversation(
  codec: EncryptionCodec,
  c: Conversation,
): Promise<ConversationRecord> {
  const priv: ConversationPriv = {
    title: c.title,
    systemPrompt: c.systemPrompt,
    developerContext: c.developerContext,
    // Omit when unpinned so the on-disk shape is unchanged for the
    // common case (matches the `developerContext` omit-when-empty
    // pattern). `decryptConversation` reads missing-key → null.
    ...(c.pinnedAt ? { pinnedAt: c.pinnedAt } : {}),
    ...(c.activeConnectors?.length ? { activeConnectors: [...c.activeConnectors] } : {}),
    ...(c.trustedConnectors?.length ? { trustedConnectors: [...c.trustedConnectors] } : {}),
  }
  const encrypted = await codec.encrypt(JSON.stringify(priv), conversationAAD(c.id))
  return {
    id: c.id,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    dirty: c.dirty,
    encrypted,
  }
}

// A build without connectors reads none, so a chat it rewrites drops the list:
// connectors end up off, never on. Ids this build doesn't know are dropped too.
function decryptActiveConnectors(
  stored: unknown,
): Pick<Conversation, 'activeConnectors'> | Record<string, never> {
  const known = knownConnectors(stored)
  return known.length > 0 ? { activeConnectors: known } : {}
}

// The same rule for "always allow": a build that can't read it drops it, and
// the prompts come back — the safe way to fail.
function decryptTrustedConnectors(
  stored: unknown,
): Pick<Conversation, 'trustedConnectors'> | Record<string, never> {
  const known = knownConnectors(stored)
  return known.length > 0 ? { trustedConnectors: known } : {}
}

function knownConnectors(stored: unknown): ChatVendorId[] {
  if (import.meta.env.VITE_ZS_CONNECTORS !== '1' || !Array.isArray(stored)) return []
  return stored.filter((v): v is ChatVendorId => isChatVendorId(v))
}

export async function decryptConversation(
  codec: EncryptionCodec,
  record: ConversationRecord,
): Promise<Conversation> {
  const plaintext = await codec.decrypt(record.encrypted, conversationAAD(record.id))
  const priv = JSON.parse(plaintext) as ConversationPriv
  return {
    id: record.id,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    dirty: record.dirty,
    title: priv.title,
    systemPrompt: priv.systemPrompt,
    developerContext: priv.developerContext ?? '',
    // Legacy / unpinned records ship without this key — hydrate as null.
    pinnedAt: priv.pinnedAt ?? null,
    ...decryptActiveConnectors(priv.activeConnectors),
    ...decryptTrustedConnectors(priv.trustedConnectors),
    // In-memory only — no stream survives a reload.
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    // In-memory only — no compaction survives a reload.
    compactionInProgress: false,
    // In-memory only — on reload the user has implicitly "viewed" the
    // world, so the sidebar's "new content since you last looked"
    // affordance always reconstructs as false.
    completedSinceLastView: false,
  }
}

// Drops the in-loop image preview from a tool-call item. `ZsToolCallItem.preview`
// is the latest low-res latent render, seated by `response.zs_image.partial`
// frames in the `zsImagePartial` reducer and never cleared — the status flip
// to `completed` spreads it forward — so without this strip every in-loop image
// round persists a full base64 data URL beside the final ImageItem, roughly
// doubling the turn's priv blob. Nothing reads it back: the only reader (the
// in-loop loader anchor in chat/message-view.tsx) is gated on the live
// `streamingMessageId`, which `decryptConversation` always reconstructs as null.
// Applied on BOTH sides — on write so new records never carry it, and on read so
// a legacy row (or one pulled from a peer on an older build) sheds it in memory,
// and on disk the next time that row is re-sealed THROUGH THIS ENCRYPTOR
// (persistMessage / persistForkedConversation). Note the rewrite path it does
// NOT cover: `history-carry.ts` re-seals the decrypted plaintext string
// verbatim without ever parsing `priv.items`, so a carried pre-strip archive
// keeps its preview bytes until something
// re-persists the message itself. The sibling `progress` is deliberately
// untouched.
function stripItemPreview(item: ResponseItem): ResponseItem {
  // Returned untouched when there is nothing to strip, so a message with no
  // in-loop image round serializes to a byte-identical priv payload.
  //
  // Keyed on key PRESENCE so a row whose `preview` decoded to null (a foreign or
  // future writer — the reducer only ever seats `{ dataUrl }`) sheds the key too
  // rather than carrying a dead `"preview": null` through every rewrite. (An
  // `undefined`-valued key is indistinguishable from an absent one across both
  // seams here, since JSON carries neither.) Deliberately NOT gated on `status`
  // or on `tool`: an aborted mid-round row persists as `in_progress` and is the
  // worst byte case (its preview is the turn's only image payload, with no final
  // ImageItem beside it), and `zs_image_edit` rounds emit the same partial frames
  // as `zs_image_generation`.
  if (item.type !== 'zs_tool_call' || !('preview' in item)) return item
  const { preview: _preview, ...rest } = item
  return rest
}

// Connector calls are never saved or replayed (saveOutput: false), and their
// arguments can carry ids and URLs lifted from a vendor's results. The display
// item keeps its name, so the record still shows a call happened, but its
// arguments stay out of the sealed record and so out of the folder mirror and
// the history backup. Write side only: nothing reads them back.
function stripConnectorArguments(item: ResponseItem): ResponseItem {
  if (
    !(import.meta.env.VITE_ZS_CONNECTORS === '1') ||
    item.type !== 'tool_call' ||
    !isConnectorToolName(item.name)
  ) {
    return item
  }
  return item.arguments === '' ? item : { ...item, arguments: '' }
}

async function encryptMessage(codec: EncryptionCodec, m: Message): Promise<MessageRecord> {
  // microUsdcCharged rides inside the AEAD-sealed `priv` blob: it's a
  // public payment fact on chain (the value is recoverable from the
  // settle txn's `amount_charged`), so the encryption is incidental — we
  // pack it here to keep the unencrypted MessageRecord shape unchanged
  // across the receipt-pinning ship. Older rows' proxy cost block rides the
  // same priv blob — same rationale (public on-chain values).
  // usageTokens rides the same blob — also incidentally encrypted; the
  // value is recoverable from upstream usage frames if a future surface
  // wants to backfill.
  const priv: MessagePriv & {
    finishedAt?: string
    microUsdcCharged: number | null
    cachedInputCount: number | null
    billedTokens?: number
    proxyCost: ProxyUsageCost | null
    usageTokens: number | null
    contextTokens: number | null
    contextWindow: number | null
    incompleteReason?: string | null
    compactedOut?: boolean
    compactionAnchor?: boolean
    notice?: MessageNotice
    viewerEdit?: ViewerEdit
  } = {
    items: m.items.map(
      import.meta.env.VITE_ZS_CONNECTORS === '1'
        ? (it) => stripConnectorArguments(stripItemPreview(it))
        : stripItemPreview,
    ),
    // Inside the sealed blob rather than beside the public createdAt: a finish
    // time is metadata about how the user's turn went, and nothing needs to
    // index on it. Omitted when absent, so older rows keep their on-disk shape.
    ...(m.finishedAt !== undefined ? { finishedAt: m.finishedAt } : {}),
    microUsdcCharged: m.microUsdcCharged,
    cachedInputCount: m.cachedInputCount,
    // Omitted when absent, so a row without receipts keeps its on-disk shape.
    ...(m.billedTokens !== undefined ? { billedTokens: m.billedTokens } : {}),
    proxyCost: m.proxyCost,
    usageTokens: m.usageTokens,
    contextTokens: m.contextTokens,
    contextWindow: m.contextWindow,
    // Omit when null so legacy decoders see the unchanged on-disk shape (same
    // pattern as the compaction flags below) — no DB_VERSION bump.
    ...(m.incompleteReason != null ? { incompleteReason: m.incompleteReason } : {}),
    // Omit compaction flags when false so legacy decoders see the same
    // shape on disk as before (matches the `model` field's pattern
    // above). Auto-compaction: default-false fields hydrate from missing-key →
    // false in `decryptMessage` below.
    ...(m.compactedOut ? { compactedOut: true } : {}),
    ...(m.compactionAnchor ? { compactionAnchor: true } : {}),
    // Notice marker rides the priv blob, omitted when absent so legacy decoders
    // see the same on-disk shape — no DB_VERSION bump.
    ...(m.notice ? { notice: m.notice } : {}),
    ...(m.viewerEdit ? { viewerEdit: m.viewerEdit } : {}),
  }
  const encrypted = await codec.encrypt(JSON.stringify(priv), messageAAD(m.conversationId, m.id))
  return {
    id: m.id,
    conversationId: m.conversationId,
    role: m.role,
    createdAt: m.createdAt,
    terminalReason: m.terminalReason,
    dirty: m.dirty,
    encrypted,
    // Per-turn `model` attribution rides pub-side: both ids are public
    // elsewhere (operator id on-chain; model id in upstream LLM API),
    // and pub-side placement decouples the renderer label from the
    // priv blob's hydration path. Omit the field for null values so
    // legacy decoders see the same shape on disk as before — no
    // DB_VERSION bump.
    ...(m.model ? { model: m.model } : {}),
  }
}

async function decryptMessage(codec: EncryptionCodec, record: MessageRecord): Promise<Message> {
  const plaintext = await codec.decrypt(
    record.encrypted,
    messageAAD(record.conversationId, record.id),
  )
  const priv = JSON.parse(plaintext) as MessagePriv & {
    finishedAt?: string
    microUsdcCharged?: number | null
    microAlgosCharged?: number | null
    cachedInputCount?: number | null
    billedTokens?: number
    proxyCost?: ProxyUsageCost | null
    usageTokens?: number | null
    contextTokens?: number | null
    contextWindow?: number | null
    incompleteReason?: string | null
    compactedOut?: boolean
    compactionAnchor?: boolean
    notice?: MessageNotice
    viewerEdit?: Partial<ViewerEdit>
  }
  // Normalize legacy items on read (no DB_VERSION bump):
  //  - Pre-7.0 rows persisted the image-tool status marker with discriminant
  //    `hayai_tool_call`; it was renamed to `zs_tool_call` in the hayai → zs
  //    rename. Upgrade it so legacy conversations keep matching the renderer /
  //    state selectors (which now only recognize `zs_tool_call`).
  //  - TextItems persisted before citations
  //    lack the `annotations` field; default it to [] so loaders/renderers can
  //    rely on it.
  //  - Rows written before the preview strip (and rows pulled from a peer still
  //    on an older build) carry `ZsToolCallItem.preview`, the in-loop latent
  //    render blob. Drop it here so it never reaches memory and sheds from disk
  //    on the record's next rewrite. See stripItemPreview above. The strip runs
  //    AFTER the discriminant upgrade so a pre-rename `hayai_tool_call` row is
  //    caught too.
  const items = priv.items.map((raw) => {
    const upgraded =
      (raw as { type?: string }).type === 'hayai_tool_call'
        ? ({ ...raw, type: 'zs_tool_call' } as ResponseItem)
        : raw
    const it = stripItemPreview(upgraded)
    return it.type === 'text' && !Array.isArray((it as { annotations?: unknown }).annotations)
      ? { ...it, annotations: [] }
      : it
  })
  // Read-tolerance: legacy records pre-dating the per-turn model
  // attribution field hydrate as `model: null`. Defensive normaliser:
  // a record carrying a malformed shape (e.g. half-populated by a buggy
  // earlier write) collapses to null rather than throwing — the
  // renderer's miss path handles null cleanly.
  const recModel = (
    record as MessageRecord & {
      model?: MessageModelAttribution | null
    }
  ).model
  const model: MessageModelAttribution | null =
    recModel &&
    typeof recModel === 'object' &&
    typeof recModel.modelId === 'string' &&
    typeof recModel.operatorId === 'bigint'
      ? {
          operatorId: recModel.operatorId,
          modelId: recModel.modelId,
          // Preserve node precision on rehydrate. The persist path
          // (encodeMessage) writes the full attribution including `nodeId`
          // (structured-clone keeps the bigint), but reconstructing only
          // `{ operatorId, modelId }` here silently dropped it — a rehydrated
          // turn then lost its node, and the renderer's node-precise
          // availability check (findAnsweringRow) fell back to the operator's
          // FIRST node, which on a multi-node operator may not serve the model,
          // producing a false "(no longer available)". Read-tolerant: legacy
          // records pre-dating the operator/node split lack `nodeId`, so keep
          // it optional (undefined → operator-level fallback still applies).
          ...(typeof recModel.nodeId === 'bigint' ? { nodeId: recModel.nodeId } : {}),
          // Kept so a past turn's cost carries its own rail's fee. Records
          // from before the field lack it, and read as Algorand.
          ...(recModel.rail === 'solana' || recModel.rail === 'algorand'
            ? { rail: recModel.rail }
            : {}),
        }
      : null
  return {
    id: record.id,
    conversationId: record.conversationId,
    role: record.role,
    createdAt: record.createdAt,
    ...(typeof priv.finishedAt === 'string' ? { finishedAt: priv.finishedAt } : {}),
    terminalReason: record.terminalReason,
    dirty: record.dirty,
    items,
    microUsdcCharged:
      typeof priv.microUsdcCharged === 'number'
        ? priv.microUsdcCharged
        : typeof priv.microAlgosCharged === 'number'
          ? priv.microAlgosCharged
          : null,
    cachedInputCount: typeof priv.cachedInputCount === 'number' ? priv.cachedInputCount : null,
    ...(typeof priv.billedTokens === 'number' ? { billedTokens: priv.billedTokens } : {}),
    proxyCost: priv.proxyCost ?? null,
    model,
    usageTokens: typeof priv.usageTokens === 'number' ? priv.usageTokens : null,
    contextTokens: typeof priv.contextTokens === 'number' ? priv.contextTokens : null,
    contextWindow: typeof priv.contextWindow === 'number' ? priv.contextWindow : null,
    incompleteReason: typeof priv.incompleteReason === 'string' ? priv.incompleteReason : null,
    compactedOut: priv.compactedOut === true,
    compactionAnchor: priv.compactionAnchor === true,
    // Read-tolerant: only the known kind hydrates a notice; anything else
    // (absent on every legacy/normal row, or an unknown future value) leaves
    // the turn a plain assistant message.
    ...(priv.notice === 'image-funds' ? { notice: priv.notice } : {}),
    // Anything but an explicit false reads as attested-only: the safe side to
    // be wrong on for where a picture goes.
    ...(typeof priv.viewerEdit?.imageId === 'string'
      ? {
          viewerEdit: {
            imageId: priv.viewerEdit.imageId,
            requireTee: priv.viewerEdit.requireTee !== false,
          },
        }
      : {}),
  }
}

// Ticket persistence: thin codec-free wrappers around the v3 `tickets`
// store. Ticket metadata is public on-chain (ids, amounts, addresses),
// so it is stored plaintext — same justification as the existing
// pub-side fields on MessageRecord.
//
// Nothing writes the store any more: a turn the SDK runs keeps its ticket in
// the SDK's own journal. The reconciler drains the rows turns wrote before,
// reading them itself when it boots from sessionReady; `hydrate()` does not.
export async function loadNonTerminalTickets(): Promise<PersistedTicket[]> {
  return getNonTerminalTicketRecords()
}

export async function deleteTicket(ticketId: string): Promise<void> {
  await deleteTicketRecord(ticketId)
}
