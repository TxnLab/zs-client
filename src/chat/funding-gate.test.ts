import { describe, expect, it } from 'vitest'

import { resolveFundingRequired } from './funding-gate'

describe('resolveFundingRequired', () => {
  it('ungates a free turn on a provisioned account', () => {
    expect(
      resolveFundingRequired({
        fundingRequired: true,
        selectedTurnIsFree: true,
        readyForFreeTurn: true,
      }),
    ).toBe(false)
  })

  it('keeps gating a free turn before the account is provisioned', () => {
    expect(
      resolveFundingRequired({
        fundingRequired: true,
        selectedTurnIsFree: true,
        readyForFreeTurn: false,
      }),
    ).toBe(true)
  })

  it('keeps gating a priced turn even when provisioned', () => {
    expect(
      resolveFundingRequired({
        fundingRequired: true,
        selectedTurnIsFree: false,
        readyForFreeTurn: true,
      }),
    ).toBe(true)
  })

  it('is a no-op once onboarding no longer requires funding', () => {
    expect(
      resolveFundingRequired({
        fundingRequired: false,
        selectedTurnIsFree: false,
        readyForFreeTurn: false,
      }),
    ).toBe(false)
  })
})
