// Per-conversation plaintext Markdown export.
// Export-only,
// no re-import: this produces a human-readable, shareable transcript, not
// the encrypted vault format. Intentionally lossy on metadata (no token
// counts, receipts, or tool-call internals).
//
// Messages are read from the persistence layer (loadMessagesForConversation)
// rather than the slice so export works for ANY conversation in the sidebar
// list, not just the currently-open one. The persistence layer decrypts via
// the active dek.content codec, so no key handling lives here.

import { loadMessagesForConversation, type EncryptionCodec, type Message } from '../persistence'
import {
  IMITATED_RESULT_NOTICE,
  stripInlineReasoningTags,
  stripToolCallDelimiters,
  truncateAtImitatedToolResult,
  type ResponseItem,
} from '../state/conversation/response-item'

// Role → transcript label. Only user/assistant turns are part of the
// shareable transcript; the synthetic `developer` role (compaction-anchor
// rollups) is internal plumbing and is omitted. The compacted-out original
// turns it summarises are still present in the loaded message list, so the
// full human conversation is preserved.
const ROLE_LABELS: Partial<Record<Message['role'], string>> = {
  user: 'You',
  assistant: 'Assistant',
}

export interface ConversationMarkdownOptions {
  // When true, images embed as a Markdown image with the full base64 data
  // URI inline (renders in previewers like MacDown, but bloats the raw file
  // with an unreadable block). When false (the default), images are replaced
  // with a compact `_[image omitted from export]_` placeholder so the file
  // stays readable as plaintext. Either way an image is never dropped
  // silently.
  includeImages?: boolean
}

// Serialize a turn's items to Markdown, in item order. Text items are
// rendered with inline reasoning-tag leaks stripped (consistent with the
// rest of the app's text seams); image items follow the `includeImages`
// option (embed vs. omitted-placeholder), and an embed with no data URI
// available falls back to a visible `_[image]_` placeholder so an image is
// never dropped silently. reasoning / tool_call / zs_tool_call items are
// omitted from the transcript.
function serializeItems(
  items: ResponseItem[],
  includeImages: boolean,
  isAssistant: boolean,
): string {
  const blocks: string[] = []
  for (const item of items) {
    if (item.type === 'text') {
      const stripped = stripToolCallDelimiters(stripInlineReasoningTags(item.text))
      // An answer that imitated a tool result exports as the app shows it: cut
      // there, with the notice, so invented numbers don't leave in a transcript.
      const cut = isAssistant
        ? truncateAtImitatedToolResult(stripped)
        : { text: stripped, imitated: false }
      const text = cut.text.trim()
      if (text.length > 0) blocks.push(text)
      if (cut.imitated) blocks.push(`_[${IMITATED_RESULT_NOTICE}]_`)
    } else if (item.type === 'image') {
      if (!includeImages) {
        blocks.push('_[image omitted from export]_')
      } else {
        blocks.push(item.dataUrl ? `![image](${item.dataUrl})` : '_[image]_')
      }
    } else if (item.type === 'document') {
      // Attached documents render as a named placeholder — the extracted text
      // can be very large and is model-context, not transcript prose.
      blocks.push(`_[document: ${item.name}]_`)
    }
    // reasoning / tool_call / zs_tool_call: omitted from the transcript.
  }
  return blocks.join('\n\n')
}

/**
 * Serialize a conversation to a plaintext Markdown transcript:
 *   `# {title}` (fallback "Conversation" when untitled), then each
 *   user/assistant turn in order, labelled by role. Turns whose only items
 *   are reasoning/tool-call plumbing render no body and are skipped.
 */
export function serializeConversationToMarkdown(
  conversation: { title: string | null },
  messages: Pick<Message, 'role' | 'items'>[],
  options: ConversationMarkdownOptions = {},
): string {
  const includeImages = options.includeImages === true
  const title = conversation.title?.trim() || 'Chat'
  const heading = `# ${title}`
  const turns: string[] = []
  for (const message of messages) {
    const label = ROLE_LABELS[message.role]
    if (label === undefined) continue
    const body = serializeItems(message.items, includeImages, message.role === 'assistant')
    if (body.length === 0) continue
    turns.push(`**${label}:**\n\n${body}`)
  }
  if (turns.length === 0) return `${heading}\n`
  // `---` thematic breaks separate consecutive turns for readability.
  return `${heading}\n\n${turns.join('\n\n---\n\n')}\n`
}

/**
 * Derive a filesystem-safe download filename from a conversation title.
 * Lowercase kebab-case: runs of non-(letter/number) characters collapse to a
 * single hyphen, the result is lowercased, leading/trailing hyphens are
 * trimmed, length is capped, and an empty or all-symbol title falls back to
 * "conversation". Always ends in `.md`.
 */
export function conversationMarkdownFilename(title: string | null): string {
  const slug = (title ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '')
  return `${slug || 'conversation'}.md`
}

// Trigger a client-side Blob download. No server round-trip, no new wire
// surface. Separated from the pure serializer above so the serializer is
// unit-testable without a DOM.
function downloadMarkdown(filename: string, markdown: string): void {
  const blob = new Blob([markdown], { type: 'text/markdown' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/**
 * Load a conversation's messages from the encrypted store, serialize them to
 * plaintext Markdown, and trigger a client-side download. Works for any
 * conversation id, not only the open one.
 */
export async function exportConversationAsMarkdown(
  codec: EncryptionCodec,
  conversation: { id: string; title: string | null },
  options: ConversationMarkdownOptions = {},
): Promise<void> {
  const messages = await loadMessagesForConversation(codec, conversation.id)
  const markdown = serializeConversationToMarkdown(conversation, messages, options)
  downloadMarkdown(conversationMarkdownFilename(conversation.title), markdown)
}
