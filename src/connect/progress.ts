import type { ApprovalStage } from './approve'

// The approval's progress, as steps of a whole. The stages are approve()'s;
// a swap adds a step. The step never goes back: after a swap the account is
// read again ("checking"), and a bar that slid back there would read as a
// failure.

const STEP_WITH_SWAP: Record<ApprovalStage, number> = {
  verifying: 1,
  checking: 2,
  swapping: 3,
  confirming: 3,
  funding: 4,
  'handing-over': 5,
}

const STEP_WITHOUT: Record<ApprovalStage, number> = {
  ...STEP_WITH_SWAP,
  funding: 3,
  'handing-over': 4,
}

export const STAGE_NAME: Record<ApprovalStage, string> = {
  verifying: 'Verifying',
  checking: 'Checking',
  swapping: 'Getting ALGO',
  confirming: 'Confirming',
  funding: 'Sending',
  'handing-over': 'Finishing',
}

/**
 * `swaps` is whether the approval the user saw converts USDC first; `reached`
 * the furthest step shown so far in this approval (0 before it starts).
 */
export function progressStep(
  stage: ApprovalStage,
  swaps: boolean,
  reached: number,
): { step: number; of: number } {
  const of = swaps ? 5 : 4
  const step = Math.max(reached, (swaps ? STEP_WITH_SWAP : STEP_WITHOUT)[stage])
  return { step: Math.min(step, of), of }
}
