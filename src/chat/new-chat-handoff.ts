// A one-shot draft for the next new chat: "Continue in a new chat" on the
// connectors refusal card carries the unsent message over, without the
// connector history. Module state, read once by the composer when the new-chat
// seat mounts; a reload drops it, which only loses a message the user can
// still see in the old chat.
let pending: string | null = null

export function setNewChatDraft(text: string): void {
  pending = text
}

export function takeNewChatDraft(): string | null {
  const text = pending
  pending = null
  return text
}
