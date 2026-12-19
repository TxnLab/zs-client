import { createFileRoute } from '@tanstack/react-router'
import { Chat } from '../chat/chat-view'

// Populated-conversation seat keyed by the conversation UUID. The id
// in the URL is the source of truth for `currentConversationId`; the
// <Chat> surface dispatches `currentConversationSet(id)` (or
// `switchConversation(codec, id)` for the lazy message-load path) on
// mount and on URL-param changes, and silently redirects to /chat/new
// when the id doesn't match any conversation post-hydration.
export const Route = createFileRoute('/chat/$id')({
  component: ChatById,
})

function ChatById() {
  const { id } = Route.useParams()
  return <Chat conversationId={id} />
}
