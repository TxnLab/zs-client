/**
 * What it takes to make an origin's card a working payer holding a target
 * USDC balance: one atomic group, built from the card's state on chain and
 * holding only the legs that state still lacks. So one function covers a
 * first fund, a reconnect, a top-up, and a card its app has since taken apart.
 *
 * Pure. The pool is sized by the SDK's planMbrDeposit; nothing here restates
 * that rule.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { DEPOSIT_OPT_IN_MBR, planMbrDeposit, type PayerDeposit } from '@txnlab/zerosignal'
import { CONNECT_TICKET_SLOTS } from '@txnlab/zerosignal/connect'

import type { AccountSnapshot } from './chain'

/**
 * ALGO left on the card above its minimum balance, so the app's SDK can pay
 * the fee on a `refundInactive` or a `protest`. A turn itself costs the card
 * no ALGO: the node pools the open and settle fees.
 */
export const CARD_FEE_FLOAT_MICROALGOS = 10_000n

// Consensus minimum balances: an account, and each asset it holds.
const ACCOUNT_MBR_MICROALGOS = 100_000n
const ASSET_MBR_MICROALGOS = 100_000n

// Main pays for the pool, so the card's own balance is no limit on its size.
const UNBOUNDED = 1n << 62n

// The SDK's CONNECT_CLIENT_CONFIG sizes an app's Client for this many tickets
// at once, so the popup funds that many. A pool funded for fewer has that
// Client retry a deposit the card cannot afford on every request; one funded
// for more locks ALGO the app never uses, which is what an app built on an
// SDK with a smaller count gets.
const POOL_SLOTS = BigInt(CONNECT_TICKET_SLOTS)

export type FundLeg =
  /** main → card, ALGO. */
  | { kind: 'pay-card'; amount: bigint }
  /** The card opts into USDC. */
  | { kind: 'usdc-opt-in' }
  /**
   * Two transactions: the card pays the escrow app, then calls depositMbr
   * naming that payment. The contract requires the payment's sender to be the
   * caller, so main cannot fund the pool directly.
   */
  | { kind: 'pool-deposit'; amount: bigint; optIn: boolean }
  /** main → card, USDC. */
  | { kind: 'send-usdc'; amount: bigint }
  /** A zero-amount payment from the card to itself. */
  | { kind: 'card-proof' }

export function legSender(leg: FundLeg): 'main' | 'card' {
  return leg.kind === 'pay-card' || leg.kind === 'send-usdc' ? 'main' : 'card'
}

export interface CardFundingInputs {
  card: Pick<AccountSnapshot, 'balance' | 'minBalance' | 'usdc' | 'escrowOptedIn'>
  /** The card's prepaid pool in the escrow app. */
  deposit: PayerDeposit
  ticketMbr: bigint
  /** The free-quota box MBR the pool still owes; 0 once the card has the box. */
  quotaDue: bigint
  minFee: bigint
  /** The USDC the card should hold once the group lands. */
  targetUsdc: bigint
}

export interface CardFundingPlan {
  /** In group order. Empty when the card lacks nothing. */
  legs: FundLeg[]
  transactions: number
  /** The whole group's fee, paid by main on its first leg; card legs pay none. */
  fee: bigint
  /** ALGO that leaves main: the payment to the card plus the fee. */
  algoFromMain: bigint
  usdcFromMain: bigint
}

export function planCardFunding(i: CardFundingInputs): CardFundingPlan {
  const poolShort = planMbrDeposit({
    slots: POOL_SLOTS,
    ticketMbr: i.ticketMbr,
    quotaDue: i.quotaDue,
    deposit: i.deposit,
    optedIn: i.card.escrowOptedIn,
    spendable: UNBOUNDED,
    minFee: i.minFee,
  }).amount

  // algod reports what the card must hold for what it has opted into NOW. An
  // account always holds at least that, so an app that opts its card into
  // more cannot raise what main is asked for past this group's own needs.
  const minBalanceAfter =
    (i.card.minBalance > ACCOUNT_MBR_MICROALGOS ? i.card.minBalance : ACCOUNT_MBR_MICROALGOS) +
    (i.card.usdc === null ? ASSET_MBR_MICROALGOS : 0n) +
    (i.card.escrowOptedIn ? 0n : DEPOSIT_OPT_IN_MBR)
  const required = minBalanceAfter + poolShort + CARD_FEE_FLOAT_MICROALGOS
  const algoShort = required > i.card.balance ? required - i.card.balance : 0n

  const held = i.card.usdc ?? 0n
  const usdcShort = i.targetUsdc > held ? i.targetUsdc - held : 0n

  const legs: FundLeg[] = []
  if (algoShort > 0n) legs.push({ kind: 'pay-card', amount: algoShort })
  if (i.card.usdc === null) legs.push({ kind: 'usdc-opt-in' })
  if (poolShort > 0n) {
    legs.push({ kind: 'pool-deposit', amount: poolShort, optIn: !i.card.escrowOptedIn })
  }
  if (usdcShort > 0n) legs.push({ kind: 'send-usdc', amount: usdcShort })

  if (legs.length === 0) {
    return { legs, transactions: 0, fee: 0n, algoFromMain: 0n, usdcFromMain: 0n }
  }
  // Main pays every fee, so a group of card legs alone still needs a leg of
  // main's to carry them.
  if (!legs.some((leg) => legSender(leg) === 'main')) {
    legs.unshift({ kind: 'pay-card', amount: 0n })
  }
  // And a group of main's legs alone would land whoever controls the card by
  // then: the card's state was read before this group was built, and its key
  // is in the app's hands. With a leg the card must sign, money moves only if
  // the key about to be handed out still signs for the account.
  if (!legs.some((leg) => legSender(leg) === 'card')) {
    legs.push({ kind: 'card-proof' })
  }

  const transactions = legs.reduce((n, leg) => n + (leg.kind === 'pool-deposit' ? 2 : 1), 0)
  const fee = BigInt(transactions) * i.minFee
  return { legs, transactions, fee, algoFromMain: algoShort + fee, usdcFromMain: usdcShort }
}

/**
 * The lease for the fee-carrying leg of a card's fund group. The network
 * admits one transaction per (sender, lease) at a time, so a second group for
 * the same card cannot land while the first is still valid. Without it, a
 * retry after a confirmation that timed out would plan from a card that reads
 * as unfunded and pay a top-up twice.
 */
export function fundLease(cardPublicKey: Uint8Array): Uint8Array {
  const tag = new TextEncoder().encode('zs-connect-fund')
  const input = new Uint8Array(tag.length + cardPublicKey.length)
  input.set(tag, 0)
  input.set(cardPublicKey, tag.length)
  return sha256(input)
}
