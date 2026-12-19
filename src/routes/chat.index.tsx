import { createFileRoute, redirect } from '@tanstack/react-router'

// /chat → /chat/new. Catches the canonical inbound path (and any stale
// query string the future may attach) so all entry points converge on
// the explicit empty-state seat. Uses `replace` so a back-button after
// the redirect doesn't bounce the user back to bare /chat.
export const Route = createFileRoute('/chat/')({
  beforeLoad: () => {
    throw redirect({ to: '/chat/new', replace: true })
  },
})
