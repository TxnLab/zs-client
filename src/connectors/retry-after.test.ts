import { describe, expect, it, vi } from 'vitest'

import {
  parseRetryAfter,
  RATE_LIMIT_DEFAULT_WAIT_SEC,
  RATE_LIMIT_MAX_WAIT_SEC,
  retryWaitMs,
  sleepUnlessAborted,
} from './retry-after.ts'

describe('Retry-After', () => {
  it('reads seconds or an HTTP date, and nothing else', () => {
    const now = Date.parse('2026-09-30T12:00:00Z')
    expect(parseRetryAfter('7', now)).toBe(7)
    expect(parseRetryAfter(' 0 ', now)).toBe(0)
    expect(parseRetryAfter('Wed, 30 Sep 2026 12:00:05 GMT', now)).toBe(5)
    expect(parseRetryAfter('Wed, 30 Sep 2026 11:59:00 GMT', now)).toBe(0)
    expect(parseRetryAfter('soon', now)).toBeNull()
    expect(parseRetryAfter('5abc', now)).toBeNull()
    expect(parseRetryAfter(' 5 ', now)).toBe(5)
    // A date part of a second ahead rounds up: never retry early.
    expect(parseRetryAfter(new Date(now + 1_500).toUTCString(), now + 500)).toBe(1)
    expect(parseRetryAfter(new Date(now + 2_000).toUTCString(), now + 500)).toBe(2)
    expect(parseRetryAfter(null, now)).toBeNull()
  })

  it('waits the default when none is named, and not at all past the most it will wait', () => {
    expect(retryWaitMs(null)).toBe(RATE_LIMIT_DEFAULT_WAIT_SEC * 1000)
    // "Now" means now, not the default.
    expect(retryWaitMs(0)).toBe(0)
    expect(RATE_LIMIT_DEFAULT_WAIT_SEC).toBe(2)
    expect(RATE_LIMIT_MAX_WAIT_SEC).toBe(10)
    expect(retryWaitMs(RATE_LIMIT_MAX_WAIT_SEC)).toBe(RATE_LIMIT_MAX_WAIT_SEC * 1000)
    expect(retryWaitMs(RATE_LIMIT_MAX_WAIT_SEC + 1)).toBeNull()
  })

  it('a stop ends the wait', async () => {
    const controller = new AbortController()
    const wait = sleepUnlessAborted(60_000, controller.signal)
    controller.abort()
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' })
    await expect(sleepUnlessAborted(1, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})

describe('the wait', () => {
  it('leaves no timer or listener behind, however it ends', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const remove = vi.spyOn(controller.signal, 'removeEventListener')
      const done = sleepUnlessAborted(5_000, controller.signal)
      await vi.advanceTimersByTimeAsync(5_000)
      await done
      expect(remove).toHaveBeenCalled()
      const stopped = sleepUnlessAborted(5_000, controller.signal)
      controller.abort()
      await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
