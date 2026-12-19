// One-shot, in-memory latch that carries a "scroll to this message" request
// across the navigation from the search modal to a conversation thread.
//
// When a body-search result is selected the modal calls `router.navigate` to
// /chat/$id and closes. The target thread mounts AFTER that — and its messages
// are lazy-decrypted (switchConversation) a tick later — so a fire-and-forget
// DOM event dispatched at select time would fire before the scroll consumer
// (useScrollBehavior) subscribes and would be lost. This is the same
// mount-after-write race that ./onboarding-welcome-signal guards; a sticky
// latch survives the gap. It's keyed by conversationId so a stale request for
// conversation A can't hijack a navigation to conversation B, and consumed
// exactly once (the thread scrolls to the match on arrival, then normal
// autoscroll resumes). In-memory: it evaporates on refresh.

let pendingConversationId: string | null = null
let pendingMessageId: string | null = null

/** Request that, once `conversationId`'s thread renders, it scroll to `messageId`. */
export function requestScrollToMessage(conversationId: string, messageId: string): void {
  pendingConversationId = conversationId
  pendingMessageId = messageId
}

/**
 * Returns the pending messageId for `conversationId` exactly once, clearing the
 * latch. Returns null for any other conversation (or when nothing is pending),
 * so an unrelated navigation never triggers a scroll.
 */
export function consumePendingScroll(conversationId: string): string | null {
  if (pendingConversationId === conversationId && pendingMessageId !== null) {
    const messageId = pendingMessageId
    pendingConversationId = null
    pendingMessageId = null
    return messageId
  }
  return null
}

/** Test-only reset. */
export function __resetPendingScrollForTests(): void {
  pendingConversationId = null
  pendingMessageId = null
}
