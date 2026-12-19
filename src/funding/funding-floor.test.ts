import { planMbrDeposit } from '@txnlab/zerosignal'
import { describe, expect, it } from 'vitest'

import {
  DEPOSIT_LANE_MIN_MICROALGOS,
  MIN_TICKET_SLOTS,
  REQUIRED_SETUP_MICROALGOS,
  MIN_VIABLE_SETUP_MICROALGOS,
  SPONSOR_GRANT_MICROALGOS,
} from './funding-floor'

/**
 * The bare-minimum floor is an ESTIMATE that has to survive contact with the
 * real contract: `ensureMbrDeposit` sizes the actual deposit from on-chain
 * reads, and if the floor under-provisions, an account seeded at exactly that
 * amount provisions fewer slots than declared — silently, since the sizing has
 * no way to report "you were 0.014 ALGO short".
 *
 * So this runs the SDK's deposit sizing (`planMbrDeposit`, what
 * `ensureMbrDepositOnce` deposits) against the real on-chain values and asserts
 * the floor clears it. The failure this guards is asymmetric: a floor that's
 * too high just asks for more recoverable ALGO, one that's too low breaks
 * provisioning.
 */

// Live contract values (`mbrForTicket()` / `mbrForFreeQuota()` — asserted
// on-chain in contracts/algorand/__test__/ZeroSignalEscrow.test.ts). If a contract
// change moves these, this test is where the floor gets re-derived.
const TICKET_MBR = 115_300n
const FREE_QUOTA_MBR = 22_500n

// Account min-balance after the vUSDC opt-in: base account + one ASA.
const MIN_BALANCE_AFTER_USDC_OPTIN = 200_000n
const MIN_FEE = 1_000n

// The first deposit of a brand-new account seeded at `granted`, which has
// since paid the USDC opt-in's fee. The working set is MIN_TICKET_SLOTS, so
// the plan can't fund more than the floor promises.
function firstDeposit(granted: bigint) {
  return planMbrDeposit({
    slots: MIN_TICKET_SLOTS,
    ticketMbr: TICKET_MBR,
    quotaDue: FREE_QUOTA_MBR,
    deposit: { algoBalance: 0n, openTickets: 0n },
    optedIn: false,
    spendable: granted - MIN_FEE - MIN_BALANCE_AFTER_USDC_OPTIN,
    minFee: MIN_FEE,
  })
}

describe('MIN_VIABLE_SETUP_MICROALGOS', () => {
  it('funds MIN_TICKET_SLOTS whole slots AND the one-time free-quota box in one deposit', () => {
    // The sizing adds the sub-slot quota term only when spendable covers it
    // ON TOP of the whole slots — otherwise it drops the term. A floor that
    // misses this by any amount provisions the slots and no box.
    expect(firstDeposit(MIN_VIABLE_SETUP_MICROALGOS)).toMatchObject({
      amount: MIN_TICKET_SLOTS * TICKET_MBR + FREE_QUOTA_MBR,
      belowTarget: false,
    })
  })

  it('still backs MIN_TICKET_SLOTS after the first free open debits the quota box', () => {
    // The box MBR comes out of the pool permanently at the first free
    // (max_price 0) open. The pool has to survive that debit still backing the
    // declared working set — this is the regression: a pool funded at exactly
    // MIN_TICKET_SLOTS × TICKET_MBR silently drops to one slot fewer, and with
    // no spendable ALGO left there is no later pass to heal it.
    const { amount } = firstDeposit(MIN_VIABLE_SETUP_MICROALGOS)
    expect((amount - FREE_QUOTA_MBR) / TICKET_MBR).toBeGreaterThanOrEqual(MIN_TICKET_SLOTS)
  })

  it('is what the sponsor faucet grants', () => {
    // The grant is the floor: a trial account holds no USDC, so the autoswap
    // never refills its ALGO and it gets exactly one shot at provisioning.
    expect(SPONSOR_GRANT_MICROALGOS).toBe(MIN_VIABLE_SETUP_MICROALGOS)
  })
})

describe('DEPOSIT_LANE_MIN_MICROALGOS', () => {
  it('asks for 5 ALGO, and never less than a full provision costs', () => {
    // The number onboarding states AND waits for. It may exceed what a full
    // setup requires but must never under-state it — the ordering is what
    // survives a VITE_ZS_MBR_DEPOSIT_SLOTS bump pushing the requirement past 5.
    expect(DEPOSIT_LANE_MIN_MICROALGOS).toBeGreaterThanOrEqual(5_000_000n)
    expect(DEPOSIT_LANE_MIN_MICROALGOS).toBeGreaterThanOrEqual(REQUIRED_SETUP_MICROALGOS)
  })

  it('sits well above the trial lane floor — the two lanes are the point', () => {
    // The trial provisions at the bare minimum because the sponsor grant is
    // sized to it exactly. The deposit lane deliberately waits for much more, so
    // a partial deposit is never consumed into opt-ins and MBR it can't finish
    // paying for. Collapsing these back to one number is the regression.
    expect(DEPOSIT_LANE_MIN_MICROALGOS).toBeGreaterThan(MIN_VIABLE_SETUP_MICROALGOS)
    expect(SPONSOR_GRANT_MICROALGOS).toBeLessThan(DEPOSIT_LANE_MIN_MICROALGOS)
  })
})
