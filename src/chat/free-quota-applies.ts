import type { ModelInfo } from '../stream/operator-details'
import type { Affordability } from './model-affordability'

/**
 * Does the CURRENT SEND PATH consume the account's free-message allowance?
 *
 * The single source of truth for every free-quota affordance: the sidebar's
 * "N / M free" counter and the composer's proactive free-allowance card. Both
 * answer the same user question — "what will my next message cost" — so both
 * track the current SELECTION, not spend history or account state. Gating on
 * `remaining < limit` could only ever turn a surface on within a window, never
 * off, so it survived a switch back to a paid model and said nothing about the
 * next send.
 *
 *   - Free-model-only account (PROVISIONED, $0 SPENDABLE): always true. Free
 *     models are its only send path, so the allowance always applies. Keyed to
 *     spendable, not the raw balance: the emergency reserve carves a floor off
 *     the top, so an account holding e.g. $0.07 has zero spendable and routes
 *     exactly like a $0 one (`freeOnly`) — Auto sends it to a free model and
 *     burns allowance. A raw `=== 0n` test would leave that band in neither
 *     this arm nor the funded arm and hide the surfaces while it drains.
 *   - Funded account: true if and only if the selected model is free,
 *     INCLUDING the untouched Y/Y state — that's the most useful moment, since
 *     it says before sending that this turn won't draw down the balance.
 *   - Funded + Auto: false. Auto no longer routes funded accounts to free
 *     models (see resolveRepresentativeRow), so no free-quota signal applies.
 *   - Unresolved or stale selection: `modelInfo` is null, which `isFree` treats
 *     as not-free, so the surfaces stay hidden rather than guessing.
 *
 * The opt-in is load-bearing, not belt-and-braces: freeTicketAllowance is a
 * per-payer counter the contract reports as a full 20/20 for ANY address,
 * provisioned or not, so a never-provisioned account would otherwise be shown
 * free messages the send gate simultaneously refuses (the same `usdcOptedIn`
 * predicate keeps `resolveFundingRequired` gating it). It therefore guards BOTH
 * arms: "can this account spend a free ticket" is one question with one answer,
 * so an unprovisioned account is shown no free-quota affordance regardless of
 * WHY one would otherwise show — including the manual free pick that used to
 * reach the selection arm unguarded (inherited from the shipped counter,
 * since fixed).
 *
 * Deliberately says nothing about whether the COUNT is known — that's each
 * caller's own `freeQuota != null` check. Pure so the truth table is
 * unit-tested without a React tree; factoring the rule here (rather than
 * re-deriving it per surface) is what keeps counter and card from drifting, as
 * they did while the card keyed on a raw `usdcBaseUnits === 0n`.
 */
export function resolveFreeQuotaApplies(params: {
  /** Affordability slice: spendable-keyed `freeOnly` plus the `isFree` probe. */
  afford: Pick<Affordability, 'freeOnly' | 'isFree'>
  /** Account is USDC-opted-in — provisioned enough to open a (free) ticket. */
  usdcOptedIn: boolean | null
  /** Router picks the model for this turn, so the manual selection doesn't apply. */
  autoMode: boolean
  /** The persisted manual pick, or null when unresolved/stale/filtered out. */
  selectedModelInfo: ModelInfo | null | undefined
}): boolean {
  // Can this account spend a free ticket at all? If not, no arm applies.
  if (params.usdcOptedIn !== true) return false
  return (
    params.afford.freeOnly || (!params.autoMode && params.afford.isFree(params.selectedModelInfo))
  )
}
