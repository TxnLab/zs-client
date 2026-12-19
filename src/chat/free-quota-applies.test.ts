import { describe, expect, it } from 'vitest'

import { resolveFreeQuotaApplies } from './free-quota-applies'
import type { ModelInfo } from '../stream/operator-details'

// Mirrors `useAffordability().isFree`: zero-cost means both token rates are
// EXACTLY 0 and there is no per-image rate. Undeclared (undefined) rates are NOT
// free — the price is simply unknown, and a null selection is never free.
const isFree = (info: ModelInfo | null | undefined): boolean =>
  info != null && info.inputUsdPer1m === 0 && info.outputUsdPer1m === 0 && !info.imageRateMicroUsdc

/**
 * Build the affordability slice the helper reads. `freeOnly` is SPENDABLE-keyed
 * in production (raw minus the emergency reserve, floored at 0), which is why a
 * sub-reserve account and a $0 one land in the same arm here.
 */
const afford = (freeOnly: boolean) => ({ freeOnly, isFree })

const paidModel = { inputUsdPer1m: 3, outputUsdPer1m: 15 } as ModelInfo
// Rates declared as exactly 0 — what a genuinely free model advertises.
const freeModel = { inputUsdPer1m: 0, outputUsdPer1m: 0 } as ModelInfo

describe('resolveFreeQuotaApplies', () => {
  it('applies to a provisioned $0 account whatever it has selected', () => {
    expect(
      resolveFreeQuotaApplies({
        afford: afford(true),
        usdcOptedIn: true,
        autoMode: false,
        selectedModelInfo: paidModel,
      }),
    ).toBe(true)
  })

  it('applies to a provisioned $0 account in Auto', () => {
    // Auto routes a freeOnly account to a free model, so the turn burns quota.
    expect(
      resolveFreeQuotaApplies({
        afford: afford(true),
        usdcOptedIn: true,
        autoMode: true,
        selectedModelInfo: paidModel,
      }),
    ).toBe(true)
  })

  it('applies in the sub-reserve band (raw > 0, zero spendable)', () => {
    // E.g. $0.07 held against the emergency reserve: `freeOnly` is spendable-
    // keyed, so this routes exactly like a $0 account and drains allowance. The
    // deleted raw `usdcBaseUnits === 0n` predicate put this band in neither arm.
    expect(
      resolveFreeQuotaApplies({
        afford: afford(true),
        usdcOptedIn: true,
        autoMode: true,
        selectedModelInfo: null,
      }),
    ).toBe(true)
  })

  it('does not apply to a $0 account that was never provisioned', () => {
    // freeTicketAllowance reports a full N/N for ANY address, but an account
    // that isn't USDC-opted-in can't open a ticket to spend one.
    expect(
      resolveFreeQuotaApplies({
        afford: afford(true),
        usdcOptedIn: false,
        autoMode: true,
        selectedModelInfo: freeModel,
      }),
    ).toBe(false)
  })

  it('does not apply to an unprovisioned account holding an explicit free pick', () => {
    // The opt-in guards BOTH arms: whether the account can spend a free ticket is
    // independent of why the affordance would show, so a manual free pick doesn't
    // get to route around it. Inherited from the shipped counter, where the guard
    // covered the freeOnly arm only and this account was promised "20 / 20 free"
    // in the sidebar while the send gate refused every one of them.
    expect(
      resolveFreeQuotaApplies({
        afford: afford(true),
        usdcOptedIn: false,
        autoMode: false,
        selectedModelInfo: freeModel,
      }),
    ).toBe(false)
  })

  it('does not apply to an unprovisioned FUNDED-looking account on a free pick', () => {
    // The guard is not just a freeOnly concern: any account that can't open a
    // ticket gets no free-quota affordance. (Not reachable in production — holding
    // USDC implies the opt-in — but the predicate no longer depends on that.)
    expect(
      resolveFreeQuotaApplies({
        afford: afford(false),
        usdcOptedIn: false,
        autoMode: false,
        selectedModelInfo: freeModel,
      }),
    ).toBe(false)
  })

  it('applies to a funded account sitting on an explicit free pick', () => {
    expect(
      resolveFreeQuotaApplies({
        afford: afford(false),
        usdcOptedIn: true,
        autoMode: false,
        selectedModelInfo: freeModel,
      }),
    ).toBe(true)
  })

  it('does not apply to a funded account on a paid pick', () => {
    expect(
      resolveFreeQuotaApplies({
        afford: afford(false),
        usdcOptedIn: true,
        autoMode: false,
        selectedModelInfo: paidModel,
      }),
    ).toBe(false)
  })

  it('does not apply to a funded account in Auto, even on a persisted free pair', () => {
    // Auto no longer routes funded accounts to free models, so the persisted
    // manual override says nothing about what this turn will cost.
    expect(
      resolveFreeQuotaApplies({
        afford: afford(false),
        usdcOptedIn: true,
        autoMode: true,
        selectedModelInfo: freeModel,
      }),
    ).toBe(false)
  })

  it('does not apply when the selection is unresolved or stale', () => {
    expect(
      resolveFreeQuotaApplies({
        afford: afford(false),
        usdcOptedIn: true,
        autoMode: false,
        selectedModelInfo: null,
      }),
    ).toBe(false)
  })

  it('does not apply while the balance is still loading', () => {
    // `freeOnly` is false mid-load (spendable null), and so is `funded` — the
    // paid pick keeps the surfaces quiet rather than guessing.
    expect(
      resolveFreeQuotaApplies({
        afford: afford(false),
        usdcOptedIn: null,
        autoMode: false,
        selectedModelInfo: paidModel,
      }),
    ).toBe(false)
  })
})
