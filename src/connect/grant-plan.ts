/**
 * What it takes for a grant to hold a target USDC balance and pay the
 * operators the user picked: the calls for one atomic group, holding only what
 * the grant on chain still lacks. So one function covers a first connect, a
 * reconnect, a top-up, a change of operators, and a grant the user makes for
 * an agent of their own.
 *
 * Pure. The calls and their fees are the SDK's.
 */
import {
  type GrantCall,
  GRANT_KEY_MBR,
  GRANT_MBR,
  grantCalls,
  grantCallsFee,
} from '@txnlab/zerosignal'
import { CONNECT_TICKET_SLOTS } from '@txnlab/zerosignal/connect'
import type { GrantKeyLimits, GrantTerms } from '@txnlab/zs-proto/grant'

import { type OwnedGrant, approvedOperators } from './grant-read'

/** The contract's "no limit", and "never" for an expiry. */
export const NO_LIMIT = 0xffff_ffff_ffff_ffffn

const SLOTS = BigInt(CONNECT_TICKET_SLOTS)

/** The grant to fund: one that is there, or the one that would be made. */
export interface SiteGrant {
  /** Decimal. The next number the contract gives out while `held` is null. */
  id: string
  /** The key on it that spends: the site's, or the one the user gives an agent. */
  agent: string
  /** Null when there is none yet. */
  held: OwnedGrant | null
}

/** How a grant is made, besides its operators and its USDC. */
export interface GrantSetup {
  /** Unix seconds, or NO_LIMIT for never. */
  expiresAt: bigint
  /** Base units of USDC in a day, or NO_LIMIT. */
  dailyLimit: bigint
  /**
   * The requests that can be open at once, each of which the deposit has to
   * back. A grant that is there is brought up to this many, never down.
   */
  slots: bigint
}

/** A site's grant: its balance is the only limit. */
const SITE_SETUP: GrantSetup = { expiresAt: NO_LIMIT, dailyLimit: NO_LIMIT, slots: SLOTS }

export interface GrantFundingInputs {
  grant: SiteGrant
  /** Absent for a site's. */
  setup?: GrantSetup
  /** The operators it should pay; null leaves an existing grant's alone. */
  operators: readonly bigint[] | null
  ticketMbr: bigint
  minFee: bigint
  /** The USDC the grant should hold free of open tickets once the group lands. */
  targetUsdc: bigint
}

export interface GrantFundingPlan {
  /** In group order. Empty when the grant lacks nothing. */
  calls: readonly GrantCall[]
  /** The group makes the grant, so it names a number another owner can take first. */
  creates: boolean
  /** µALGO paid into the escrow, all of which a close brings back. */
  deposit: bigint
  /** The whole group's fee. */
  fee: bigint
  /** ALGO that leaves the account: the deposit and the fee. */
  algoFromMain: bigint
  usdcFromMain: bigint
}

function sameOperators(a: readonly bigint[], b: readonly bigint[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((id) => right.has(id))
}

/**
 * `operators` as a grant's terms list them. An empty list is refused: the
 * contract reads one as "any operator", and whoever holds the key could then
 * pay a node of their own and keep the money: a dishonest site, or anyone a
 * CI job's secret leaks to.
 */
function named(operators: readonly bigint[]): bigint[] {
  const ids = [...new Set(operators)].filter((id) => id !== 0n)
  if (ids.length === 0) throw new Error('connect: a grant must name the operators it pays')
  return ids.sort((a, b) => (a < b ? -1 : 1))
}

/** A key held to nothing but its grant's own limits, once its open tickets are set. */
export const UNLIMITED_KEY = {
  expiresAt: NO_LIMIT,
  maxPerTicket: NO_LIMIT,
  dailyLimit: NO_LIMIT,
  totalLimit: NO_LIMIT,
} satisfies Omit<GrantKeyLimits, 'maxOpenTickets'>

/** The grant's terms with only its operators changed. */
export function withOperators(grant: OwnedGrant, operators: readonly bigint[]): GrantTerms {
  return {
    expiresAt: grant.expiresAt,
    dailyLimit: grant.dailyLimit,
    operators: named(operators),
  }
}

/** Whether the grant pays exactly `operators`. */
export function paysOperators(grant: OwnedGrant, operators: readonly bigint[]): boolean {
  return sameOperators(approvedOperators(grant), operators)
}

export function planGrantFunding(i: GrantFundingInputs): GrantFundingPlan {
  const { id, agent, held } = i.grant
  const setup = i.setup ?? SITE_SETUP
  const slots = setup.slots * i.ticketMbr
  const calls: GrantCall[] = []
  let deposit = 0n
  let usdc: bigint
  if (held === null) {
    usdc = i.targetUsdc
    deposit = GRANT_MBR + GRANT_KEY_MBR + slots
    const operators = named(i.operators ?? [])
    calls.push(
      grantCalls.create(
        id,
        { expiresAt: setup.expiresAt, dailyLimit: setup.dailyLimit, operators },
        { usdc, deposit: slots },
      ),
      // The grant's own limits are the key's. The tickets are held to what the
      // deposit backs, so the key can't ask for one the grant has no room for.
      grantCalls.addKey(id, agent, { ...UNLIMITED_KEY, maxOpenTickets: setup.slots }),
    )
  } else {
    usdc = i.targetUsdc > held.usdcBalance ? i.targetUsdc - held.usdcBalance : 0n
    // An open ticket's part of the deposit is still in algoBalance.
    deposit = slots > held.algoBalance ? slots - held.algoBalance : 0n
    if (usdc > 0n || deposit > 0n) calls.push(grantCalls.fund(id, { usdc, deposit }))
    if (i.operators !== null && !paysOperators(held, i.operators)) {
      calls.push(grantCalls.update(id, withOperators(held, i.operators)))
    }
  }
  const fee = grantCallsFee(calls, i.minFee)
  return {
    calls,
    creates: held === null,
    deposit,
    fee,
    algoFromMain: deposit + fee,
    usdcFromMain: usdc,
  }
}
