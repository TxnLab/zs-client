/**
 * What revoking an origin's card does on chain, planned from one read of the
 * user's account, the card and the generation's tombstone. Two groups, each
 * holding only the legs the chain still lacks, so one planner covers a first
 * revoke, a retry, and a revoke another tab or device half-finished.
 *
 * The kill writes the record and takes the app's key away: main pays the
 * escrow the tombstone's box MBR, the tombstone key calls `setTombstone` with
 * that payment (the record: an empty box, `r` and that key), and the card
 * rekeys itself to main (the app's key stops signing for it). The sweep then brings the money
 * back, every leg signed by main as the card's auth-addr, every receiver main.
 *
 * Pure. The escrow's opt-in minimum is the SDK's DEPOSIT_OPT_IN_MBR, and the
 * tombstone's price the contract's own `mbrForTombstone()`, read with the
 * tombstone; nothing here restates either.
 */
import { DEPOSIT_OPT_IN_MBR } from '@txnlab/zerosignal'

import type { Network } from '../algorand/algod'
import type { CardClass } from './card-state'
import type { AccountSnapshot, CardSnapshot, TombstoneSnapshot } from './chain'

// Consensus minimum balances: an account, and each asset it holds.
const ACCOUNT_MBR_MICROALGOS = 100_000n
const ASSET_MBR_MICROALGOS = 100_000n

/**
 * The fees a revoke keeps back for its sweep, counted in minimum fees: more
 * than the largest sweep needs (four outer transactions and closeDeposit's
 * inner payment), so the kill never spends what the sweep after it needs.
 */
export const SWEEP_FEE_BUDGET_TRANSACTIONS = 6n

/** Everything a revoke is planned from, read together. */
export interface RevokeSnapshot {
  network: Network
  /** The user's account. */
  main: AccountSnapshot
  card: CardSnapshot
  cardClass: CardClass
  tombstone: TombstoneSnapshot
  /**
   * µALGO `setTombstone`'s payment must be: the contract's `mbrForTombstone()`,
   * read in the same simulate as `tombstone`. The contract refuses any other
   * amount, so it is read rather than pinned here.
   */
  tombstoneMbr: bigint
  minFee: bigint
}

export type RevokeRefusal =
  /** The card holds USDC and the user's account cannot receive it. */
  | 'main-usdc-not-opted-in'
  /** The user's account cannot pay for the revoke and stay above its minimum. */
  | 'needs-algo'

export class RevokeRefusedError extends Error {
  constructor(
    readonly reason: RevokeRefusal,
    /** For `needs-algo`: the µALGO the user's account is short by. */
    readonly shortfall: bigint = 0n,
  ) {
    super(
      reason === 'main-usdc-not-opted-in'
        ? 'your account cannot receive the card’s USDC'
        : `your account is short ${shortfall} µALGO for the revoke`,
    )
    this.name = 'RevokeRefusedError'
  }
}

export type KillLeg =
  /**
   * main → the escrow's application address, the tombstone's box MBR. It
   * never comes back: nothing in the contract deletes a tombstone.
   */
  | { kind: 'pay-tombstone'; amount: bigint }
  /**
   * The tombstone key's `setTombstone` call, with the payment before it as
   * its ABI transaction argument.
   */
  | { kind: 'set-tombstone' }
  /** A zero payment from main to itself, to carry the fee. */
  | { kind: 'main-fee' }
  /** A zero payment from the card to itself, rekeying it to main. */
  | { kind: 'rekey-card' }

export function killLegSender(leg: KillLeg): 'main' | 'tombstone' | 'card' {
  if (leg.kind === 'set-tombstone') return 'tombstone'
  if (leg.kind === 'rekey-card') return 'card'
  return 'main'
}

export interface KillPlan {
  /** In group order. Empty when the chain lacks nothing. */
  legs: KillLeg[]
  transactions: number
  /**
   * The whole group's fee, paid by main on its first leg; the tombstone's
   * call and the card's rekey pay none.
   */
  fee: bigint
  /** ALGO that leaves main: the tombstone's payment plus the fee. */
  algoFromMain: bigint
}

const NO_KILL: KillPlan = { legs: [], transactions: 0, fee: 0n, algoFromMain: 0n }

/**
 * The kill's legs. `cardLeg: false` leaves the card out even when it is
 * live: the app holds the card's key until that leg lands, so it can make any
 * group holding it fail, and the record must not depend on the app.
 *
 * Throws when the record is still to be written and `tombstoneMbr` is not
 * positive: the read that produced it is broken, and the contract refuses a
 * payment of any amount but its own.
 */
export function planKill(
  s: Pick<RevokeSnapshot, 'cardClass' | 'tombstone' | 'tombstoneMbr' | 'minFee'>,
  options: { cardLeg: boolean },
): KillPlan {
  const cardLeg = options.cardLeg && s.cardClass === 'live'

  const legs: KillLeg[] = []
  if (!s.tombstone.revoked) {
    if (s.tombstoneMbr <= 0n) {
      throw new Error(`connect: the tombstone's MBR read as ${s.tombstoneMbr}`)
    }
    legs.push({ kind: 'pay-tombstone', amount: s.tombstoneMbr }, { kind: 'set-tombstone' })
  } else if (cardLeg) {
    legs.push({ kind: 'main-fee' })
  }
  if (cardLeg) legs.push({ kind: 'rekey-card' })
  if (legs.length === 0) return NO_KILL

  const fee = BigInt(legs.length) * s.minFee
  const head = legs[0]
  const payment = head.kind === 'pay-tombstone' ? head.amount : 0n
  return { legs, transactions: legs.length, fee, algoFromMain: payment + fee }
}

export type SweepLeg =
  /** A zero payment from main to itself, to carry the fee. */
  | { kind: 'main-fee' }
  /** The card's closeDeposit (CloseOut): its pool comes back to the card. */
  | { kind: 'close-deposit' }
  /** A zero USDC transfer to main closing the holding to main. */
  | { kind: 'close-usdc' }
  /** The card's whole USDC balance to main, the holding kept. */
  | { kind: 'send-usdc'; amount: bigint }
  /** A zero payment to main closing the card's account to main. */
  | { kind: 'close-algo' }
  /** The card's ALGO above what it must keep, to main. */
  | { kind: 'send-algo'; amount: bigint }

export interface SweepPlan {
  /** In group order. Empty when nothing can move now. */
  legs: SweepLeg[]
  /** Outer transactions; closeDeposit's inner payment is not one. */
  transactions: number
  /** Every outer transaction's fee and closeDeposit's inner one, paid by main. */
  fee: bigint
  /** USDC this group brings back to main. */
  usdc: bigint
  /** µALGO this group brings back to main, before the fee main pays. */
  algo: bigint
  /**
   * A ticket is open against the card's pool: the pool, the holding and the
   * ALGO stay until it settles.
   */
  waitingOnTickets: boolean
  /** Why the plan is empty; null when it is not. */
  emptyBecause: 'not-held' | 'waiting-on-tickets' | 'nothing-to-move' | null
}

/**
 * The sweep's legs: only for a card whose auth-addr is main, since main signs
 * every one. Throws `main-usdc-not-opted-in` when the card holds USDC main
 * could not receive.
 *
 * With a ticket open only the USDC moves. The escrow refunds a ticket to its
 * payer's USDC holding, or to its treasury for good when there is none, and
 * `closeDeposit` refuses while any ticket is live; the ALGO the pool and the
 * holding lock comes back once the ticket settles.
 */
export function planSweep(s: Pick<RevokeSnapshot, 'main' | 'card' | 'minFee'>): SweepPlan {
  const tickets = s.card.escrowLocal?.openTickets ?? 0n
  const waitingOnTickets = tickets > 0n
  const empty = (emptyBecause: SweepPlan['emptyBecause']): SweepPlan => ({
    legs: [],
    transactions: 0,
    fee: 0n,
    usdc: 0n,
    algo: 0n,
    waitingOnTickets,
    emptyBecause,
  })
  if (s.card.authAddress !== s.main.address) return empty('not-held')

  const usdcHeld = s.card.usdc ?? 0n
  if (usdcHeld > 0n && s.main.usdc === null) throw new RevokeRefusedError('main-usdc-not-opted-in')

  const legs: SweepLeg[] = [{ kind: 'main-fee' }]
  let algo = 0n
  if (waitingOnTickets) {
    if (usdcHeld === 0n) return empty('waiting-on-tickets')
    legs.push({ kind: 'send-usdc', amount: usdcHeld })
  } else {
    let balance = s.card.balance
    let minBalance = s.card.minBalance
    if (s.card.escrowLocal !== null) {
      legs.push({ kind: 'close-deposit' })
      balance += s.card.escrowLocal.algoBalance
      minBalance -= DEPOSIT_OPT_IN_MBR
    }
    // A holding main is not opted into cannot close to main; with nothing
    // in it, it stays, and so does its 0.1 ALGO.
    if (s.card.usdc !== null && s.main.usdc !== null) {
      legs.push({ kind: 'close-usdc' })
      minBalance -= ASSET_MBR_MICROALGOS
    }
    // The app can opt its card into anything. With nothing left but the
    // account itself the card closes to main; otherwise what its other
    // holdings lock stays, and the rest comes back.
    if (minBalance <= ACCOUNT_MBR_MICROALGOS) {
      legs.push({ kind: 'close-algo' })
      algo = balance
    } else if (balance > minBalance) {
      legs.push({ kind: 'send-algo', amount: balance - minBalance })
      algo = balance - minBalance
    }
  }
  if (legs.length === 1) return empty('nothing-to-move')

  const transactions = legs.length
  const inner = legs.some((leg) => leg.kind === 'close-deposit') ? 1 : 0
  return {
    legs,
    transactions,
    fee: BigInt(transactions + inner) * s.minFee,
    usdc: usdcHeld,
    algo,
    waitingOnTickets,
    emptyBecause: null,
  }
}

/**
 * The µALGO main is short of paying for the kill and the largest sweep while
 * staying at its minimum balance; 0 when it can. No swap is made for a revoke:
 * the shortfall is what the user is told to add.
 */
export function revokeAlgoShortfall(
  main: Pick<AccountSnapshot, 'balance' | 'minBalance'>,
  kill: Pick<KillPlan, 'algoFromMain'>,
  minFee: bigint,
): bigint {
  const needed = main.minBalance + kill.algoFromMain + SWEEP_FEE_BUDGET_TRANSACTIONS * minFee
  return needed > main.balance ? needed - main.balance : 0n
}

/** Throws `needs-algo`, with the shortfall, unless main can pay for the revoke. */
export function assertRevokeAffordable(
  main: Pick<AccountSnapshot, 'balance' | 'minBalance'>,
  kill: Pick<KillPlan, 'algoFromMain'>,
  minFee: bigint,
): void {
  const shortfall = revokeAlgoShortfall(main, kill, minFee)
  if (shortfall > 0n) throw new RevokeRefusedError('needs-algo', shortfall)
}

/** Where an app's card stands, for its row in Settings and for an account move. */
export type RevokeRowState =
  /** The card's own key controls it, and it holds something. */
  | 'live'
  /** Rekeyed to a key neither the app's nor the user's, and not revoked. */
  | 'foreign'
  /** Rekeyed to the user's account, its tombstone not yet written. */
  | 'held'
  /** Revoked and held by the user's account, with something to bring back now. */
  | 'finishing-ready'
  /** Revoked and held, nothing to bring back until a ticket settles. */
  | 'finishing-waiting'
  /** Revoked, but the card is still under its own key and holds something. */
  | 'exposed'
  /** Revoked, and nothing more can come back: a foreign card, or what cannot move. */
  | 'off-leftover'
  /** Revoked and empty. */
  | 'off-empty'
  /** Not revoked and empty: nothing to show. */
  | 'hidden'

/**
 * The row's state. `sweep` is the card's sweep plan, or null when planning it
 * was refused; it decides only for a revoked card held by the user's account.
 */
export function revokeRowState(
  tombstoneSet: boolean,
  cardClass: CardClass,
  sweep: SweepPlan | null,
): RevokeRowState {
  if (!tombstoneSet) {
    if (cardClass === 'killed') return 'held'
    if (cardClass === 'empty') return 'hidden'
    return cardClass
  }
  switch (cardClass) {
    case 'empty':
      return 'off-empty'
    case 'live':
      return 'exposed'
    case 'foreign':
      return 'off-leftover'
    case 'killed':
      if (sweep !== null && sweep.legs.length > 0) return 'finishing-ready'
      if (sweep !== null && sweep.waitingOnTickets) return 'finishing-waiting'
      return 'off-leftover'
  }
}

/**
 * Whether the row holds an account move back: something on it can still come
 * back, is still on its way, or still answers to the app's key.
 */
export function rowBlocksMove(state: RevokeRowState): boolean {
  switch (state) {
    case 'live':
    case 'foreign':
    case 'held':
    case 'finishing-ready':
    case 'finishing-waiting':
    case 'exposed':
      return true
    case 'off-leftover':
    case 'off-empty':
    case 'hidden':
      return false
  }
}
