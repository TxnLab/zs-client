// Which assistant messages have a connector prompt open, for the two views
// that sit outside the connectors chunk: the message's loader (hidden while it
// waits on the user) and the composer's action button (muted, so the prompt's
// primary action is the one cyan element in view). Import-free and wordless on
// purpose: the chat view reads it behind the build flag, and nothing here may
// survive into a build without connectors.

const open = new Map<string, number>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const l of listeners) l()
}

/** Replaces the whole picture at once: open prompt counts per message. */
export function setPromptsOpen(counts: ReadonlyMap<string, number>): void {
  const same = counts.size === open.size && [...counts].every(([m, n]) => open.get(m) === n)
  if (same) return
  open.clear()
  for (const [m, n] of counts) if (n > 0) open.set(m, n)
  notify()
}

export function subscribePromptsOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Any prompt open, or one open on this message. */
export function promptsOpen(messageId?: string): boolean {
  return messageId === undefined ? open.size > 0 : open.has(messageId)
}
