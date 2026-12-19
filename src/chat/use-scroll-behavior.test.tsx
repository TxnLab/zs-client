import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { useScrollBehavior } from './use-scroll-behavior'
import { __resetPendingScrollForTests, requestScrollToMessage } from './pending-scroll-signal'
import type { ChatMessage } from '../state/conversation/slice'

// The hook reads only id / role / compactionAnchor off each message; a minimal
// cast keeps the fixtures readable.
function msg(over: Partial<ChatMessage> & { id: string }): ChatMessage {
  return { role: 'user', compactionAnchor: false, ...over } as unknown as ChatMessage
}

function Harness({
  messages,
  conversationId,
}: {
  messages: ChatMessage[]
  conversationId: string | undefined
}) {
  const { scrollRef } = useScrollBehavior({ messages, conversationId })
  return (
    <div ref={scrollRef}>
      {messages.map((m) => (
        <div key={m.id} data-message-id={m.id}>
          {m.id}
        </div>
      ))}
    </div>
  )
}

let scrollIntoView: Mock<(arg?: boolean | ScrollIntoViewOptions) => void>

beforeEach(() => {
  scrollIntoView = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoView
  // Run rAF callbacks synchronously so the deferred scrollIntoView fires within
  // the test's act() flush.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0)
    return 0
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  __resetPendingScrollForTests()
})

// The element scrollIntoView was invoked on (spy is on the prototype, so `this`
// is the node).
function scrolledMessageId(): string | undefined {
  const el = scrollIntoView.mock.instances[scrollIntoView.mock.instances.length - 1] as
    | HTMLElement
    | undefined
  return el?.getAttribute('data-message-id') ?? undefined
}

describe('useScrollBehavior jump-to-message', () => {
  it('scrolls to the pending message when its conversation populates', async () => {
    const { rerender } = render(<Harness messages={[]} conversationId="c1" />)
    // A search result was selected: latch the target, then the thread loads.
    requestScrollToMessage('c1', 'm2')
    await act(async () => {
      rerender(
        <Harness
          messages={[msg({ id: 'm1' }), msg({ id: 'm2' }), msg({ id: 'm3', role: 'assistant' })]}
          conversationId="c1"
        />,
      )
    })
    expect(scrollIntoView).toHaveBeenCalled()
    expect(scrolledMessageId()).toBe('m2')
  })

  it('falls back to the compaction anchor when the match is compacted-out', async () => {
    const { rerender } = render(<Harness messages={[]} conversationId="c1" />)
    // 'gone' is compacted-out, so it never renders; the anchor stands in.
    requestScrollToMessage('c1', 'gone')
    await act(async () => {
      rerender(
        <Harness
          messages={[
            msg({ id: 'anchor', role: 'developer', compactionAnchor: true }),
            msg({ id: 'm1' }),
          ]}
          conversationId="c1"
        />,
      )
    })
    expect(scrolledMessageId()).toBe('anchor')
  })

  it('does not consume the latch until the thread has populated', async () => {
    // Navigate to c1 with an empty thread (switchConversation still decrypting).
    render(<Harness messages={[]} conversationId="c1" />)
    requestScrollToMessage('c1', 'm2')
    // Latch is still pending — a later populated render for c1 should honor it.
    const { rerender } = render(<Harness messages={[]} conversationId="c1" />)
    await act(async () => {
      rerender(<Harness messages={[msg({ id: 'm2' })]} conversationId="c1" />)
    })
    expect(scrolledMessageId()).toBe('m2')
  })
})
