import { afterEach, describe, expect, it } from 'vitest'

import { isCoarsePointer } from './is-coarse-pointer.ts'
import { setMatchMediaCoarsePointer } from '../test/use-mobile.ts'

describe('isCoarsePointer', () => {
  afterEach(() => {
    // Also restores window.matchMedia after the unavailability test.
    setMatchMediaCoarsePointer(false)
  })

  it('returns true when the primary pointer is coarse', () => {
    setMatchMediaCoarsePointer(true)
    expect(isCoarsePointer()).toBe(true)
  })

  it('returns false when the primary pointer is fine', () => {
    setMatchMediaCoarsePointer(false)
    expect(isCoarsePointer()).toBe(false)
  })

  it('returns false when matchMedia is unavailable', () => {
    // SSR / exotic embedder: keyboard behavior (Enter submits) is the
    // status-quo fallback.
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    expect(isCoarsePointer()).toBe(false)
  })
})
