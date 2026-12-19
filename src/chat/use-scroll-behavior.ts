import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { usePrefersReducedMotion } from '@/hooks/use-prefers-reduced-motion'
import type { ChatMessage } from '../state/conversation/slice'
import { consumePendingScroll } from './pending-scroll-signal'

export interface UseScrollBehaviorParams {
  messages: ChatMessage[]
  conversationId: string | undefined
}

/**
 * Scroll behavior for the chat thread. Branches in priority order:
 *
 *  - Conversation switch / shrink / large hydration → land at tail,
 *    re-engage stickiness. Covers session-unlock-after-refresh and
 *    inter-conversation switches.
 *  - Submit-shaped grow (`grew` is 1 or 2): scan the new tail for a
 *    user message. If one is present, anchor *that* user message to
 *    the top of the scroll port and release stickiness — matches
 *    Claude.ai / Cowork. `grew === 2` is the React/Redux auto-batched
 *    path where `userMessageSubmitted` and the streaming-start
 *    dispatch land in a single commit; we still need to anchor the
 *    user message (not the assistant) even though it's no longer the
 *    last item. `grew === 1` covers the unbatched path. If the new
 *    tail is assistant-only (streaming-start without an accompanying
 *    user grow), leave the existing anchor untouched.
 *  - Same-length delta (streaming text into an existing assistant
 *    message): scroll to bottom only if `stickyRef.current` is true.
 *
 * `convChanged` is gated to `realId → realId` so the brand-new-chat
 * lazy-create (`null/undefined → realId` on the first submit) is not
 * mistaken for a conversation switch.
 *
 * `programmaticScrollUntilRef` is a short wall-clock lock that the
 * scroll handler honors to skip its sticky-update on scroll events
 * emitted by our own `scrollIntoView`. Without it, the spacer makes
 * an anchored single-message turn land at `distanceFromBottom === 0`,
 * which the handler would otherwise read as "user is at the bottom"
 * and re-engage stickiness — causing every subsequent streaming
 * delta to follow the tail and push the user prompt off-screen.
 */
export function useScrollBehavior({ messages, conversationId }: UseScrollBehaviorParams) {
  const prefersReducedMotion = usePrefersReducedMotion()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickyRef = useRef(true)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const prevLenRef = useRef(0)
  const prevConvIdRef = useRef<string | null | undefined>(undefined)
  const prevLastMessageIdRef = useRef<string | null>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const programmaticScrollUntilRef = useRef(0)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const prevLen = prevLenRef.current
    const prevConvId = prevConvIdRef.current
    const prevLastId = prevLastMessageIdRef.current
    const nextConvId = conversationId ?? null
    const currentLastId = messages.length > 0 ? messages[messages.length - 1].id : null
    prevLenRef.current = messages.length
    prevConvIdRef.current = nextConvId
    prevLastMessageIdRef.current = currentLastId

    const grew = messages.length - prevLen
    const convChanged = prevConvId !== undefined && prevConvId !== null && prevConvId !== nextConvId

    // Jump-to-message from body search. When a search result is selected the
    // modal latches (conversationId, messageId) and navigates here; consume it
    // once this conversation's thread has actually populated (guarded on
    // `messages.length > 0` so the latch survives the empty first render while
    // switchConversation decrypts). Scroll the matched message to center. If
    // the match is compacted-out it's elided from the visible list (no node),
    // so fall back to the nearest compaction anchor — the collapse affordance
    // that stands in for the elided range. Takes priority over the arrival /
    // anchor branches below so the jump wins over the default tail-scroll.
    if (nextConvId !== null && messages.length > 0) {
      const pendingId = consumePendingScroll(nextConvId)
      if (pendingId !== null) {
        const targetId = messages.some((m) => m.id === pendingId)
          ? pendingId
          : (messages.find((m) => m.compactionAnchor)?.id ?? null)
        if (targetId !== null) {
          stickyRef.current = false
          programmaticScrollUntilRef.current = performance.now() + 150
          requestAnimationFrame(() => {
            const node = el.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`)
            node?.scrollIntoView({ block: 'center', behavior: 'auto' })
          })
          return
        }
      }
    }

    // First-arrival branch: conversation switch (convChanged), mounting
    // onto an already-populated conversation (initialPopulation — post-
    // PRF unlock, HMR, route refresh, or the URL ↔ slice catch-up
    // render after a sidebar click), and bulk grow (>2 messages
    // appearing at once). All three share the same intent: the user
    // just arrived, so show as much of the latest turn(s) as fits —
    // conversation context, not a freshly-anchored prompt with empty
    // space below.
    //
    // We can't use `el.scrollTop = el.scrollHeight` here: the bottom
    // spacer (sized for anchor-at-top in the new-submit flow) pads the
    // scrollable area enough that a raw scroll-to-bottom lands the last
    // message flush at the *top* of the viewport, with the spacer
    // filling the visible space below — the opposite of what we want.
    // scrollIntoView({ block: 'end' }) on the last message bypasses the
    // spacer entirely: the browser aligns the bottom edge of the
    // element with the bottom edge of the scrollport, regardless of
    // what's below it in DOM.
    const initialPopulation = prevLen === 0 && messages.length > 0
    if (convChanged || initialPopulation || grew > 2) {
      // Default to not-sticky; onScrollContainer will correct based on
      // actual geometry once the scroll event from our scrollIntoView
      // fires. A tall last message ends up with distanceFromBottom ≈
      // spacer-only ≈ small → sticky (correct for arrival on a
      // streaming conversation). A short last message ends up with
      // distanceFromBottom ≈ clientHeight - lastHeight → not sticky
      // (correct — user hasn't asked to follow).
      stickyRef.current = false
      if (currentLastId !== null) {
        // Same one-frame defer rationale as the anchor branch below.
        requestAnimationFrame(() => {
          const lastNode = el.querySelector<HTMLElement>(`[data-message-id="${currentLastId}"]`)
          lastNode?.scrollIntoView({ block: 'end', behavior: 'auto' })
        })
      }
      return
    }

    // In-place replacement detection. When grew === 0 but the
    // last-message id changed, the slot at the tail was swapped
    // rather than text-deltas being appended to it. Today this fires
    // for the auto-batched regenerate flow: assistantMessageRegenerated
    // (removes A_old) + assistantMessageStarted (adds A_new) land in
    // the same React commit, so React 18 batching shows a single
    // render with a net length change of 0. Treat the swap like a
    // shrink event for the anchor scan; without this branch the
    // streaming "Thinking…" indicator lands flush against the
    // viewport top because the bottom spacer pushes a sticky-snap
    // up there.
    const lastIdChanged =
      grew === 0 && prevLastId !== null && currentLastId !== null && prevLastId !== currentLastId

    if (grew !== 0 || lastIdChanged) {
      // grew can be:
      //   +1 / +2  → submit (user, or user+assistant auto-batched)
      //   -1       → assistantMessageRegenerated (the prior assistant
      //              turn was evicted from the slice ahead of a fresh
      //              stream against the same user tail)
      //   < -1     → conversationCompacted (a swathe of pre-cut
      //              turns flipped `compactedOut: true`; the visible
      //              list collapses to anchor + non-pending tail)
      // All three want the same anchor-on-most-recent-user-message
      // outcome: the user message that triggered the new turn (or the
      // anchor's pending submission) sits at the top of the viewport
      // with the anchor / prior turn's bottom one gap above the fold.
      // For positive grew, restrict to the new tail; for negative grew
      // the relevant user message isn't in a "new tail" — it was
      // already there, only its peers vanished — so scan the entire
      // visible list.
      const scanStart = grew > 0 ? messages.length - grew : 0
      let anchorIdx = -1
      for (let i = messages.length - 1; i >= scanStart; i--) {
        if (messages[i].role === 'user') {
          anchorIdx = i
          break
        }
      }
      if (anchorIdx >= 0) {
        const anchor = messages[anchorIdx]
        stickyRef.current = false
        // Animate the anchor scroll on fresh submits / regenerate /
        // compaction so prior turns visibly scroll up instead of
        // vanishing — without the transition the cut reads as "the old
        // messages were replaced". Skip the animation for
        // initialPopulation (HMR, post-PRF unlock, route refresh): the
        // content just appeared, so animating it would itself feel like
        // jank. Also honor prefers-reduced-motion.
        const animateAnchor = !initialPopulation && !prefersReducedMotion
        // Suppress sticky-update on the scroll events our programmatic
        // scrollIntoView is about to emit. For instant scrolls 150ms
        // comfortably covers the single dispatch frame; for smooth
        // scrolls 700ms covers the full animation transit (Chrome/Safari
        // smooth-scroll durations are typically 300-500ms) so an
        // intermediate frame near the bottom doesn't flip stickyRef on.
        programmaticScrollUntilRef.current = performance.now() + (animateAnchor ? 700 : 150)
        // Defer one frame so the spacer's layout effect has flushed
        // with the freshly-rendered last-message height before we call
        // scrollIntoView; otherwise the browser clamps and the
        // anchor lands mid-viewport.
        requestAnimationFrame(() => {
          const node = el.querySelector<HTMLElement>(`[data-message-id="${anchor.id}"]`)
          node?.scrollIntoView({
            block: 'start',
            behavior: animateAnchor ? 'smooth' : 'auto',
          })
        })
        return
      }
      // No user message in the scan window. For grew=1/2 this is the
      // assistant-only append case (streaming-start dispatch arriving
      // after the user-message dispatch in a separate tick); leave the
      // existing anchor put. For grew<0 with no user message anywhere
      // visible (very unlikely — would mean every user turn got
      // compacted) fall through to the same "leave anchor put"
      // behavior rather than snapping the viewport.
      return
    }

    // Same-length update (text delta during streaming).
    if (stickyRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages, conversationId])
  // Bottom-spacer height: enough scrollable slack below the last
  // message so a user-message anchor can always reach the top of the
  // viewport. Written imperatively to a ref-bound DOM node — keeping
  // it out of React state means the recomputation lands in the same
  // synchronous useLayoutEffect tick as the message render, so the
  // scroll effect's `scrollIntoView` sees the updated spacer height
  // and doesn't clamp.
  //
  // Recomputed on scroll-container resize and on last-message
  // identity change. The ResizeObserver also catches in-place
  // height changes on the last message (e.g. user expanding the
  // Show-more toggle on the most-recent prompt).
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : null
  useLayoutEffect(() => {
    const el = scrollRef.current
    const spacer = spacerRef.current
    if (!el || !spacer) return
    const compute = () => {
      const lastNode =
        lastMessageId !== null
          ? el.querySelector<HTMLElement>(`[data-message-id="${lastMessageId}"]`)
          : null
      const lastHeight = lastNode?.offsetHeight ?? 0
      // pb-10 (40px) on the inner content gives a final bottom gap;
      // size the spacer so that subtracting the last message and that
      // padding still leaves the anchored message flush at the top of
      // the scroll port.
      const next = Math.max(0, el.clientHeight - lastHeight - 40)
      spacer.style.minHeight = `${next}px`
    }
    compute()
    const ro = new ResizeObserver(compute)
    ro.observe(el)
    if (lastMessageId !== null) {
      const lastNode = el.querySelector<HTMLElement>(`[data-message-id="${lastMessageId}"]`)
      if (lastNode !== null) ro.observe(lastNode)
    }
    return () => ro.disconnect()
  }, [lastMessageId])
  // Pixel slack before the user is considered to have scrolled away.
  // Bottom-pinned programmatic scrolls land at distanceFromBottom = 0;
  // manual reads can sit a row or two above the bottom on intermediate
  // frames, so a small threshold avoids flapping.
  const STICKY_THRESHOLD_PX = 40
  const onScrollContainer = useCallback(() => {
    // Skip the scroll event our anchor-to-top scrollIntoView emits —
    // see the `programmaticScrollUntilRef` comment in the scroll
    // effect above.
    if (performance.now() < programmaticScrollUntilRef.current) return
    const el = scrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickyRef.current = distanceFromBottom <= STICKY_THRESHOLD_PX
    // "At content bottom" for button visibility ignores the decorative
    // bottom spacer (see the scroll-effect comment around scrollIntoView
    // / block:'end'): a user looking at the end of the last message is
    // visually at the bottom even though scrollHeight extends past it.
    const spacerHeight = spacerRef.current?.offsetHeight ?? 0
    const atContentBottom = distanceFromBottom - spacerHeight <= STICKY_THRESHOLD_PX
    setIsAtBottom((prev) => (prev === atContentBottom ? prev : atContentBottom))
  }, [])

  const handleJumpToLatest = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const nodes = el.querySelectorAll<HTMLElement>('[data-message-id]')
    const lastNode = nodes[nodes.length - 1]
    if (!lastNode) return
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth'
    programmaticScrollUntilRef.current = performance.now() + (behavior === 'smooth' ? 700 : 150)
    lastNode.scrollIntoView({ block: 'end', behavior })
    setIsAtBottom(true)
  }, [prefersReducedMotion])

  return { scrollRef, spacerRef, isAtBottom, onScrollContainer, handleJumpToLatest }
}
