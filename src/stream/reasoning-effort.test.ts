import { beforeEach, describe, expect, it } from 'vitest'

import { getReasoningEffort, setReasoningEffort } from './reasoning-effort'

describe('reasoning-effort store', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('defaults to null (unset → no effort sent)', () => {
    expect(getReasoningEffort()).toBeNull()
  })

  it('round-trips a stored effort string', () => {
    setReasoningEffort('high')
    expect(getReasoningEffort()).toBe('high')
    setReasoningEffort('low')
    expect(getReasoningEffort()).toBe('low')
  })

  it('clears back to unset on null', () => {
    setReasoningEffort('medium')
    expect(getReasoningEffort()).toBe('medium')
    setReasoningEffort(null)
    expect(getReasoningEffort()).toBeNull()
  })

  it('treats an empty string as unset (never stored as "")', () => {
    setReasoningEffort('high')
    setReasoningEffort('')
    expect(getReasoningEffort()).toBeNull()
  })
})
