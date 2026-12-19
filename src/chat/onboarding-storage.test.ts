import { beforeEach, describe, expect, it } from 'vitest'

import {
  completeOnboarding,
  markOnboardingPending,
  readOnboardingStatus,
} from './onboarding-storage'

const CRED_A = 'aabbcc'
const CRED_B = 'ddeeff'

describe('onboarding-storage', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('returns null for a credential that was never marked', () => {
    expect(readOnboardingStatus(CRED_A)).toBeNull()
  })

  it('returns null for a missing credential id', () => {
    expect(readOnboardingStatus(null)).toBeNull()
    expect(readOnboardingStatus(undefined)).toBeNull()
  })

  it('round-trips pending → done', () => {
    markOnboardingPending(CRED_A)
    expect(readOnboardingStatus(CRED_A)).toBe('pending')
    completeOnboarding(CRED_A)
    expect(readOnboardingStatus(CRED_A)).toBe('done')
  })

  it('partitions state per credential', () => {
    markOnboardingPending(CRED_A)
    expect(readOnboardingStatus(CRED_B)).toBeNull()
    completeOnboarding(CRED_A)
    markOnboardingPending(CRED_B)
    expect(readOnboardingStatus(CRED_A)).toBe('done')
    expect(readOnboardingStatus(CRED_B)).toBe('pending')
  })

  it('treats unrecognized stored values as null', () => {
    window.localStorage.setItem(`hayai:onboarding:${CRED_A}`, 'garbage')
    expect(readOnboardingStatus(CRED_A)).toBeNull()
  })

  it('no-ops completeOnboarding without a credential id', () => {
    completeOnboarding(null)
    completeOnboarding(undefined)
    expect(window.localStorage.length).toBe(0)
  })
})
