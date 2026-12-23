import type { Dispatch, UnknownAction } from '@reduxjs/toolkit'
import {
  loadMessagesForConversation,
  persistForkedConversation,
  type EncryptionCodec,
  type Message,
} from '../../persistence/index.ts'
import {
  conversationCreated,
  conversationForkInserted,
  conversationSelectors,
  currentConversationSet,
  messagesReplacedForConversation,
  selectMessagesForConversation,
  streamErrored,
  userMessageSubmitted,
  type ChatMessage,
  type Conversation,
  type ConversationState,
} from './slice.ts'
import type { DocumentMime, ImageDetail, ImageMime } from './response-item.ts'
import type { ChatVendorId } from '../../connectors/chat-allowlist.ts'
import { payloadFromMessage } from '../../stream/error-catalog.ts'

interface HasConversation {
  conversation: {
    currentConversationId: string | null
  }
}

// Staged attachment handed to submitUserMessage / userMessageEdited. The
// `kind` discriminant mirrors PendingAttachment: images carry a base64 dataUrl,
// documents carry their extracted text (no original bytes — see DocumentItem).
// The slice's `prepare` maps each variant to its ResponseItem (ImageItem /
// DocumentItem).
export type AttachmentInput =
  | { kind: 'image'; id: string; mime: ImageMime; dataUrl: string; detail?: ImageDetail }
  | { kind: 'document'; id: string; name: string; mime: DocumentMime; text: string; bytes: number }

/**
 * Ensure a current conversation exists, then submit the user message.
 * Returns the conversationId used. Accepts a bare string (text-only turn)
 * or an object with optional attachments[] for image-bearing turns.
 *
 * `systemPrompt` seeds a per-conversation user-prompt override set in the
 * composer on a brand-new chat (before the conversation exists). It is applied
 * only when a new conversation is created here — an existing conversation
 * already owns its override — so the very first turn already carries it.
 * `activeConnectors`
 * does the same for the connectors switched on in a brand-new chat's + menu.
 */
export function submitUserMessage(
  input:
    | string
    | {
        content: string
        attachments?: AttachmentInput[]
        systemPrompt?: string
        activeConnectors?: readonly ChatVendorId[]
      },
) {
  return (dispatch: Dispatch<UnknownAction>, getState: () => HasConversation): string => {
    const { content, attachments, systemPrompt, activeConnectors } =
      typeof input === 'string'
        ? {
            content: input,
            attachments: [] as AttachmentInput[],
            systemPrompt: undefined,
            activeConnectors: undefined,
          }
        : {
            content: input.content,
            attachments: input.attachments ?? [],
            systemPrompt: input.systemPrompt,
            activeConnectors: input.activeConnectors,
          }
    let conversationId = getState().conversation.currentConversationId
    if (!conversationId) {
      const action = dispatch(conversationCreated({ systemPrompt, activeConnectors }))
      conversationId = (action as ReturnType<typeof conversationCreated>).payload.id
    }
    dispatch(userMessageSubmitted({ content, attachments, conversationId }))
    return conversationId
  }
}

export function toChatMessage(m: Message): ChatMessage {
  return {
    id: m.id,
    conversationId: m.conversationId,
    role: m.role,
    createdAt: m.createdAt,
    ...(m.finishedAt !== undefined ? { finishedAt: m.finishedAt } : {}),
    terminalReason: m.terminalReason,
    dirty: m.dirty,
    items: m.items,
    microUsdcCharged: m.microUsdcCharged,
    cachedInputCount: m.cachedInputCount,
    ...(m.billedTokens !== undefined ? { billedTokens: m.billedTokens } : {}),
    proxyCost: m.proxyCost,
    model: m.model,
    usageTokens: m.usageTokens,
    contextTokens: m.contextTokens,
    contextWindow: m.contextWindow,
    incompleteReason: m.incompleteReason,
    compactedOut: m.compactedOut,
    compactionAnchor: m.compactionAnchor,
    ...(m.notice ? { notice: m.notice } : {}),
    ...(m.viewerEdit ? { viewerEdit: m.viewerEdit } : {}),
  }
}

/**
 * Switch the current conversation and replace the in-memory message set with
 * the target conversation's decrypted messages. No-op when `id` is already
 * current. Decryption failures surface via `streamErrored` (same channel the
 * persistence listeners use for async persistence failures).
 */
export function switchConversation(codec: EncryptionCodec, id: string) {
  return async (
    dispatch: Dispatch<UnknownAction>,
    getState: () => HasConversation,
  ): Promise<void> => {
    if (getState().conversation.currentConversationId === id) return
    let messages: Message[]
    try {
      messages = await loadMessagesForConversation(codec, id)
    } catch (err) {
      dispatch(streamErrored(payloadFromMessage(`Failed to load conversation: ${String(err)}`)))
      return
    }
    dispatch(currentConversationSet(id))
    dispatch(
      messagesReplacedForConversation({
        conversationId: id,
        messages: messages.map(toChatMessage),
      }),
    )
  }
}

/**
 * Fork a conversation: copy the prefix up to and including `throughMessageId`
 * into a brand-new conversation, persist it atomically, and insert the new
 * conversation into the sidebar adapter. Returns the new conversation id (the
 * caller navigates to /chat/$id, which lazy-loads the copied messages from
 * IDB via `switchConversation`), or null when the source / fork point can't be
 * resolved or the write fails.
 *
 * Fork is a PURE COPY — it never dispatches a stream, never regenerates, and
 * never resubmits. The source conversation is left byte-identical (fresh UUIDs
 * everywhere; source records untouched). Original message `createdAt` values
 * are preserved so the compound `(conversationId, createdAt)` ordering stays
 * monotonic by construction; the fork's first new turn stamps fresh wall-clock
 * time, strictly later.
 */
export function forkConversation(
  codec: EncryptionCodec,
  args: { sourceConversationId: string; throughMessageId: string },
) {
  return async (
    dispatch: Dispatch<UnknownAction>,
    getState: () => { conversation: ConversationState },
  ): Promise<string | null> => {
    const state = getState()
    const source = conversationSelectors.selectById(state, args.sourceConversationId)
    if (!source) return null
    const sourceMessages = selectMessagesForConversation(state, args.sourceConversationId)
    const idx = sourceMessages.findIndex((m) => m.id === args.throughMessageId)
    if (idx === -1) return null
    const prefix = sourceMessages.slice(0, idx + 1)

    const now = new Date().toISOString()
    const newId = crypto.randomUUID()
    const forkedConversation: Conversation = {
      id: newId,
      createdAt: now,
      updatedAt: now,
      dirty: true,
      // Copy the source title verbatim — no prefix — matching the branch
      // convention users know from ChatGPT. Null stays null so the
      // "New chat" fallback renders. (A "Branch: " prefix is the fallback if
      // testers find identical sidebar titles confusing.)
      title: source.title,
      systemPrompt: source.systemPrompt,
      developerContext: source.developerContext,
      // Forks start unpinned — pinnedAt is not inherited.
      pinnedAt: null,
      // Connectors are: a fork continues the chat with what the user had on.
      // Taint travels separately, with any connector calls the copied
      // messages carry.
      ...(source.activeConnectors?.length
        ? { activeConnectors: [...source.activeConnectors] }
        : {}),
      streamingMessageId: null,
      onDevicePhase: null,
      reserveConfirmedAt: null,
      compactionInProgress: false,
      completedSinceLastView: false,
    }
    const forkedMessages: ChatMessage[] = prefix.map((m) => ({
      id: crypto.randomUUID(),
      conversationId: newId,
      role: m.role,
      // Preserved — see the monotonicity note in the docstring.
      createdAt: m.createdAt,
      ...(m.finishedAt !== undefined ? { finishedAt: m.finishedAt } : {}),
      terminalReason: m.terminalReason,
      dirty: true,
      items: m.items,
      microUsdcCharged: m.microUsdcCharged,
      // ?? null so a pre-field persisted row (missing key → undefined) hydrates
      // as null rather than leaking undefined into the number|null slice field.
      cachedInputCount: m.cachedInputCount ?? null,
      ...(m.billedTokens !== undefined ? { billedTokens: m.billedTokens } : {}),
      proxyCost: m.proxyCost,
      model: m.model,
      usageTokens: m.usageTokens,
      contextTokens: m.contextTokens,
      contextWindow: m.contextWindow,
      incompleteReason: m.incompleteReason ?? null,
      compactedOut: m.compactedOut,
      compactionAnchor: m.compactionAnchor,
      ...(m.notice ? { notice: m.notice } : {}),
      // Still names the picture: a fork copies items under their own ids.
      ...(m.viewerEdit ? { viewerEdit: m.viewerEdit } : {}),
    }))

    try {
      // Atomic single-transaction write (conversation + all copied messages),
      // re-encrypting each record under its NEW ids' AAD. Awaited before the
      // sidebar insert + navigation so the route-driven lazy-load reads a
      // committed record set.
      await persistForkedConversation(codec, forkedConversation, forkedMessages)
    } catch (err) {
      dispatch(streamErrored(payloadFromMessage(`Failed to fork conversation: ${String(err)}`)))
      return null
    }
    dispatch(conversationForkInserted(forkedConversation))
    return newId
  }
}
