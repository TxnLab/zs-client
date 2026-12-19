import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  BACKGROUND_GRACE_MS,
  __resetPageBackgroundForTests,
  brokeInBackground,
} from './page-background.ts'

const T0 = 1_800_000_000_000

describe('brokeInBackground', () => {
  let visibility: MockInstance<() => DocumentVisibilityState>

  // Flips the page's visibility at an absolute time, as the browser would.
  const setVisibility = (state: DocumentVisibilityState, at: number) => {
    vi.setSystemTime(at)
    visibility.mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    __resetPageBackgroundForTests()
  })

  afterEach(() => {
    visibility.mockRestore()
    vi.useRealTimers()
    __resetPageBackgroundForTests()
  })

  it('is false for a page that was never hidden', () => {
    expect(brokeInBackground(T0, T0 + 1_000)).toBe(false)
  })

  it('is true while the page is hidden', () => {
    setVisibility('hidden', T0 + 1_000)
    expect(brokeInBackground(T0, T0 + 60_000)).toBe(true)
  })

  it('holds for the grace after the page comes back, and not a millisecond longer', () => {
    setVisibility('hidden', T0 + 1_000)
    setVisibility('visible', T0 + 30_000)
    expect(brokeInBackground(T0, T0 + 30_000)).toBe(true)
    expect(brokeInBackground(T0, T0 + 30_000 + BACKGROUND_GRACE_MS)).toBe(true)
    expect(brokeInBackground(T0, T0 + 30_000 + BACKGROUND_GRACE_MS + 1)).toBe(false)
  })

  it('ignores an absence that ended before the turn began', () => {
    setVisibility('hidden', T0 + 1_000)
    setVisibility('visible', T0 + 30_000)
    // The turn began a millisecond after the return: not its absence.
    expect(brokeInBackground(T0 + 30_001, T0 + 30_002)).toBe(false)
    // The turn began on the return itself: it did sit through the tail of it.
    expect(brokeInBackground(T0 + 30_000, T0 + 30_002)).toBe(true)
  })

  it('counts a failure that runs before the return’s visibilitychange event', () => {
    setVisibility('hidden', T0 + 1_000)
    // The page is visible again, but its event has not been delivered yet.
    visibility.mockReturnValue('visible')
    expect(brokeInBackground(T0, T0 + 30_000)).toBe(true)
    // That read stands in for the missing event: the grace runs from it.
    expect(brokeInBackground(T0, T0 + 30_000 + BACKGROUND_GRACE_MS)).toBe(true)
    expect(brokeInBackground(T0, T0 + 30_000 + BACKGROUND_GRACE_MS + 1)).toBe(false)
  })

  it('doesn’t pin a lost return event on a turn that began after the page left', () => {
    setVisibility('hidden', T0 + 1_000)
    visibility.mockReturnValue('visible')
    expect(brokeInBackground(T0 + 1_001, T0 + 30_000)).toBe(false)
    // The turn that began as the page left did sit through it.
    expect(brokeInBackground(T0 + 1_000, T0 + 30_000)).toBe(true)
  })

  it('measures the grace from the latest return, not an earlier one', () => {
    setVisibility('hidden', T0 + 1_000)
    setVisibility('visible', T0 + 2_000)
    setVisibility('hidden', T0 + 40_000)
    setVisibility('visible', T0 + 50_000)
    expect(brokeInBackground(T0, T0 + 50_000 + BACKGROUND_GRACE_MS)).toBe(true)
    expect(brokeInBackground(T0, T0 + 50_000 + BACKGROUND_GRACE_MS + 1)).toBe(false)
  })
})
