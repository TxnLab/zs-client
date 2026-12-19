import { afterEach, describe, expect, it } from 'vitest'
import {
  __resetPendingScrollForTests,
  consumePendingScroll,
  requestScrollToMessage,
} from './pending-scroll-signal.ts'

afterEach(() => {
  __resetPendingScrollForTests()
})

describe('pending-scroll-signal', () => {
  it('returns the requested messageId exactly once, then null', () => {
    requestScrollToMessage('conv-1', 'msg-9')
    expect(consumePendingScroll('conv-1')).toBe('msg-9')
    // Second consume is cleared.
    expect(consumePendingScroll('conv-1')).toBeNull()
  })

  it('does not fire for a different conversation', () => {
    requestScrollToMessage('conv-1', 'msg-9')
    // Navigating to a different conversation must not consume the latch.
    expect(consumePendingScroll('conv-2')).toBeNull()
    // The original request is still pending for its own conversation.
    expect(consumePendingScroll('conv-1')).toBe('msg-9')
  })

  it('returns null when nothing is pending', () => {
    expect(consumePendingScroll('conv-1')).toBeNull()
  })

  it('a later request overwrites an unconsumed earlier one', () => {
    requestScrollToMessage('conv-1', 'msg-1')
    requestScrollToMessage('conv-2', 'msg-2')
    expect(consumePendingScroll('conv-1')).toBeNull()
    expect(consumePendingScroll('conv-2')).toBe('msg-2')
  })
})
