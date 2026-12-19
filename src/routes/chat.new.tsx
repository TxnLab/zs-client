import { createFileRoute } from '@tanstack/react-router'
import { Chat } from '../chat/chat-view'

// Empty-state new-conversation seat. No id materializes on landing —
// the existing `submitUserMessage` ensure-then-submit path generates
// the UUID via `conversationCreated()` on first send, after which the
// composer replace-navigates to /chat/$id.
export const Route = createFileRoute('/chat/new')({
  component: () => <Chat emptyState />,
})
