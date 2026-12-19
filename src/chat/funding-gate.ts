/**
 * Composes the onboarding funding gate with the selected turn's actual cost.
 *
 * The onboarding gate keys on USDC balance alone (model-agnostic). But a
 * $0-USDC account may still chat on a free (cost = 0) model — open() locks
 * max_price 0 and the operator fee-pools the group — so the gate must be
 * suppressed only when THIS turn is genuinely free AND the account is already
 * provisioned enough to open a ticket (USDC-opted-in). A priced turn, or a
 * not-yet-provisioned account (open would fail), stays gated until funded.
 *
 * Pure so the truth table is unit-tested without a React tree; chat-view feeds
 * it into both `canSend` and the composer funding notice.
 */
export function resolveFundingRequired(params: {
  /** The onboarding gate: account holds $0 USDC and onboarding is active. */
  fundingRequired: boolean
  /** The selected model resolves to a $0 worst-case max-spend this turn. */
  selectedTurnIsFree: boolean
  /** Account is USDC-opted-in — provisioned enough to open a (free) ticket. */
  readyForFreeTurn: boolean
}): boolean {
  return params.fundingRequired && !(params.selectedTurnIsFree && params.readyForFreeTurn)
}
