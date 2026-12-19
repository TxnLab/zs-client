import { describe, expect, it } from 'vitest'

import { FIRST_RUN_GREETING, pickGreeting, type GreetingContext } from './greetings'

const base: GreetingContext = {
  hour: 2, // a night hour, to prove first-run overrides the timed pool too
  name: 'Ada',
  hasHistory: true,
  isReturning: true,
  isFirstRun: false,
}

describe('pickGreeting', () => {
  it('returns the dedicated welcome greeting for a first-run account, ignoring other context', () => {
    // Deterministic regardless of hour/name/history/returning — and not
    // personalized (a brand-new account has set no name yet anyway).
    for (let i = 0; i < 20; i++) {
      expect(pickGreeting({ ...base, isFirstRun: true })).toBe(FIRST_RUN_GREETING)
    }
  })

  it('returns a non-empty greeting for a normal (non-first-run) context', () => {
    expect(pickGreeting({ ...base, isFirstRun: false })).toBeTruthy()
  })
})
