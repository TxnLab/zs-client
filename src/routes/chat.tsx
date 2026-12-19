import { Outlet, createFileRoute, redirect } from '@tanstack/react-router'
import { ChatViewLayout } from '../chat/chat-view'
import { getSessionRouteGate } from '../auth/route-gate'

// Parent layout for /chat/* — owns the auth gate, the sidebar chrome,
// and renders an <Outlet /> for the empty-state (/chat/new) and
// populated-state (/chat/$id) sub-routes. "Which conversation is active"
// lives on the URL, not in slice state; layout-level concerns (sidebar, settings modal,
// session-lock) stay parent-level so the sub-routes only carry the
// Chat surface itself.
export const Route = createFileRoute('/chat')({
  beforeLoad: () => {
    const gate = getSessionRouteGate()
    // Only redirect when there is genuinely no session at all. A warm
    // record without a loaded publicKey is the lock-panel case (reload
    // dropped the SharedWorker, or the watchdog cleared the rootKey
    // under lock-by-default) — <ChatViewLayout> handles that path itself
    // by rendering <SessionLockPanel>. Skipping the redirect until ready
    // flips avoids bouncing a returning user on every cold load; the
    // provider re-runs beforeLoad via router.invalidate() once init
    // resolves.
    //
    // /login, not /: since the marketing flip `/` is the brochure on
    // zerosignal.ai, and whoever reaches /chat signed out is almost always a
    // returning user with an expired session or a shared-link follower. /login
    // is an app route on every origin, so this can never loop back through the
    // app's own `/` (which forwards to /chat).
    if (gate.ready && !gate.hasPublicKey && !gate.hasWarmRecord) {
      throw redirect({ to: '/login' })
    }
  },
  component: ChatLayoutRoute,
})

function ChatLayoutRoute() {
  return (
    <ChatViewLayout>
      <Outlet />
    </ChatViewLayout>
  )
}
