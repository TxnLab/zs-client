import { useEffect } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import type { useRouter } from '@tanstack/react-router'
import type { EncryptionCodec } from '../persistence'
import { switchConversation } from '../state/conversation/actions'
import {
  conversationSelectors,
  currentConversationSet,
  selectCurrentConversationId,
  selectHydrationStatus,
  selectMessagesForCurrentConversation,
  selectVisibleMessagesForCurrentConversation,
  type ChatMessage,
} from '../state/conversation/slice'
import type { AppDispatch, RootState } from '../state/store'

// Module-level empty array used as the gated fallback for `messages`
// / `allMessages` while the URL conversation id and the slice's
// `currentConversationId` are out of sync (one render after a sidebar
// click, before `switchConversation`'s IDB read resolves and the
// batched slice update lands). Stable identity keeps the scroll
// effect from re-running on the mismatch render. Frozen as a runtime
// guard against accidental future mutation of the shared instance.
const EMPTY_MESSAGES: ChatMessage[] = Object.freeze([] as ChatMessage[]) as ChatMessage[]

export interface UseConversationSwitchParams {
  emptyState: boolean
  conversationId: string | undefined
  router: ReturnType<typeof useRouter> | undefined
  codec: EncryptionCodec
}

/**
 * URL ↔ slice alignment for the chat surface. Keeps the slice's
 * `currentConversationId` aligned with the route param, loads messages
 * on demand via `switchConversation`, and gates the message selectors
 * during the one-render window where URL and slice disagree.
 */
export function useConversationSwitch({
  emptyState,
  conversationId,
  router,
  codec,
}: UseConversationSwitchParams) {
  const dispatch = useDispatch<AppDispatch>()
  // The default render uses the visible-shape selector — `compactedOut`
  // messages are elided, anchors stay so the affordance can render.
  // The expand path reads back from the full message map via the
  // selector below.
  //
  // Gate on URL ↔ slice alignment. After a sidebar click /chat/A →
  // /chat/B, `conversationId` flips to B for one render before
  // `switchConversation`'s async IDB read resolves and the batched
  // slice update lands. During that one render the selector still
  // returns A's messages, and the scroll effect's convChanged branch
  // would scroll-to-bottom against A — followed on the next render by
  // a grew>2 scroll-to-bottom against B, leaving B's assistant tail
  // flush at the spacer-padded top of the viewport. Substituting an
  // empty list during the mismatch render hides the stale-thread flash
  // and makes Render 2 look — to the scroll effect — like an initial
  // mount (prevLen=0 → messages.length=N), which our existing
  // `initialPopulation` clause already routes to the anchor branch.
  const currentConversationId = useSelector(selectCurrentConversationId)
  // Gate only engages when a `conversationId` prop is supplied (the
  // /chat/$id seat) and it disagrees with the slice. On /chat/new
  // (emptyState=true) and on the prop-less test seat, the gate is
  // open — the slice is treated as authoritative there.
  const conversationMismatched =
    !emptyState && conversationId !== undefined && conversationId !== currentConversationId
  const rawMessages = useSelector(selectVisibleMessagesForCurrentConversation)
  const rawAllMessages = useSelector(selectMessagesForCurrentConversation)
  const messages = conversationMismatched ? EMPTY_MESSAGES : rawMessages
  const allMessages = conversationMismatched ? EMPTY_MESSAGES : rawAllMessages
  const hydrationStatus = useSelector(selectHydrationStatus)
  const conversationExists = useSelector((s: RootState) =>
    conversationId ? conversationSelectors.selectById(s, conversationId) !== undefined : false,
  )

  // URL → slice. Single seat that keeps the slice's
  // `currentConversationId` aligned with the route param. The slice's
  // `currentConversationSet` becomes route-driven inside the chat
  // surface. On /chat/new the pointer is forced
  // to null so the empty-thread render is correct; on /chat/$id we
  // dispatch switchConversation to load messages on demand once
  // hydration has resolved and the id has been verified to exist.
  useEffect(() => {
    if (emptyState) {
      dispatch(currentConversationSet(null))
    }
  }, [emptyState, dispatch])

  useEffect(() => {
    if (emptyState) return
    if (!conversationId) return
    if (hydrationStatus !== 'ready') return
    if (!conversationExists) {
      void router?.navigate({ to: '/chat/new', replace: true })
      return
    }
    void dispatch(switchConversation(codec, conversationId))
  }, [emptyState, conversationId, conversationExists, hydrationStatus, dispatch, codec, router])

  return { messages, allMessages, currentConversationId, hydrationStatus }
}
