import { describe, expect, it } from 'vitest'

import type { ApprovalStage } from './approve'
import { progressStep } from './progress'

// Walks stages in order, carrying the furthest step, as the sheet does.
function walk(stages: ApprovalStage[], swaps: boolean): string[] {
  let reached = 0
  return stages.map((stage) => {
    const { step, of } = progressStep(stage, swaps, reached)
    reached = step
    return `${step}/${of}`
  })
}

describe('progressStep', () => {
  it('counts four steps without a conversion', () => {
    expect(walk(['verifying', 'checking', 'funding', 'handing-over'], false)).toEqual([
      '1/4',
      '2/4',
      '3/4',
      '4/4',
    ])
  })

  it('counts five with one, confirming as part of getting ALGO', () => {
    expect(
      walk(
        ['verifying', 'checking', 'swapping', 'confirming', 'checking', 'funding', 'handing-over'],
        true,
      ),
    ).toEqual(['1/5', '2/5', '3/5', '3/5', '3/5', '4/5', '5/5'])
  })

  // The account is read again after the swap; a bar that slid back to step 2
  // would read as a failure.
  it('never moves back', () => {
    expect(progressStep('checking', true, 3)).toEqual({ step: 3, of: 5 })
    expect(progressStep('verifying', false, 2)).toEqual({ step: 2, of: 4 })
  })

  it('never passes the last step', () => {
    expect(progressStep('handing-over', false, 9)).toEqual({ step: 4, of: 4 })
  })
})
