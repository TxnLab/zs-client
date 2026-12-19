// Whether a function-call name is shaped like a connector tool. Import-free on
// purpose: the chat loop, persistence and the message view all ask, and a
// module they import that the dev page also uses would ride into the app's
// startup chunks even in builds without connectors. The prefixes mirror
// CHAT_VENDOR_IDS in chat-allowlist.ts (a test pins the two together).

// `notes__` is the local folder's name before it was renamed `folder__`. No
// build offers it, but chats from before the rename hold calls under it, and
// they must stay tainted, keep their arguments blanked and be scrubbed from
// diagnostics like any other connector call. Fail-safe, so it stays.
const LEGACY_PREFIXES = ['notes__']

const PREFIXES = ['linear__', 'notion__', 'drive__', 'folder__', ...LEGACY_PREFIXES]

/**
 * Shaped like a connector tool — on the allowlist or not. The chat loop uses
 * this to treat a call to a connector tool it didn't offer (withdrawn,
 * disconnected, or invented by the model) as a lookup that needs a
 * force-answer, not as the turn's answer. Always false without the build flag,
 * so every path behind it compiles out of builds that have no connectors.
 */
export function isConnectorToolName(name: string): boolean {
  if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) return false
  return PREFIXES.some((p) => name.startsWith(p))
}

/**
 * Whether a conversation has ever called a connector tool — the exfiltration
 * rule's taint (connectors/guardrails.ts). Pass EVERY message, compacted-out
 * ones included: models echo connector results into their answers, and those
 * answers are replayed (or summarised into the anchor) long after the call
 * scrolls out of the live slice. Persisted calls keep their name with blanked
 * arguments, which is all this reads. Structural, so importing it stays free.
 */
export function messagesUseConnectors(
  messages: ReadonlyArray<{ items: ReadonlyArray<{ type: string; name?: string }> }>,
): boolean {
  if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) return false
  return messages.some((m) =>
    m.items.some(
      (it) =>
        it.type === 'tool_call' && typeof it.name === 'string' && isConnectorToolName(it.name),
    ),
  )
}

/**
 * Whether a conversation holds a connector call that actually ran: one with
 * no recorded decision (denied, not sent, unanswered, held back by a limit).
 * Narrower than the taint on purpose: the model is told earlier answers were
 * grounded in lookups (guardrails.ts, the history line), which a chat whose
 * every call was declined can't claim. Pass every message, as for the taint.
 */
export function messagesRanConnectors(
  messages: ReadonlyArray<{
    items: ReadonlyArray<{ type: string; name?: string; connectorDecision?: string }>
  }>,
): boolean {
  if (!(import.meta.env.VITE_ZS_CONNECTORS === '1')) return false
  return messages.some((m) =>
    m.items.some(
      (it) =>
        it.type === 'tool_call' &&
        typeof it.name === 'string' &&
        isConnectorToolName(it.name) &&
        it.connectorDecision === undefined,
    ),
  )
}

/**
 * The turn's loader while a connector lookup runs: "Checking Google Drive…".
 * Named per connector rather than defaulted: a new connector that isn't
 * listed here says a plain "Checking…", never another connector's name.
 */
export function connectorWorkingLabel(toolId: string): string {
  // `notes__`: the folder's calls before the rename, if a model imitates old history.
  if (toolId.startsWith('folder__') || toolId.startsWith('notes__')) return 'Checking your folder…'
  if (toolId.startsWith('drive__')) return 'Checking Google Drive…'
  if (toolId.startsWith('notion__')) return 'Checking Notion…'
  if (toolId.startsWith('linear__')) return 'Checking Linear…'
  return 'Checking…'
}
