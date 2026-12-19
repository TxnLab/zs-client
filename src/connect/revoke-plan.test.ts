import { DEPOSIT_OPT_IN_MBR } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { classifyCard, type CardClass } from './card-state'
import type { AccountSnapshot, CardSnapshot, TombstoneSnapshot } from './chain'
import {
  RevokeRefusedError,
  SWEEP_FEE_BUDGET_TRANSACTIONS,
  assertRevokeAffordable,
  killLegSender,
  planKill,
  planSweep,
  revokeAlgoShortfall,
  revokeRowState,
  rowBlocksMove,
  type KillPlan,
  type RevokeRowState,
  type RevokeSnapshot,
  type SweepPlan,
} from './revoke-plan'

const MAIN = algosdk.encodeAddress(new Uint8Array(32).fill(1))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const TOMBSTONE = algosdk.encodeAddress(new Uint8Array(32).fill(101))
const ESCROW_ADDRESS = algosdk.getApplicationAddress(3628061142n).toString()
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))
const MIN_FEE = 1_000n
const POOL = 253_100n
const SET_UP_MBR = 100_000n + 100_000n + DEPOSIT_OPT_IN_MBR // 471,000
// The contract's mbrForTombstone() today: 2,500 + 33 × 400.
const TOMBSTONE_MBR = 15_700n

const MAIN_ACCOUNT: AccountSnapshot = {
  address: MAIN,
  balance: 1_008_901n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 788_274n,
  escrowOptedIn: true,
  round: 10n,
}

// A live card on mainnet, as read on 2026-12-03.
const LIVE: CardSnapshot = {
  address: CARD,
  balance: 481_000n,
  minBalance: SET_UP_MBR,
  authAddress: null,
  usdc: 499_818n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: POOL, openTickets: 0n },
}
const HELD: CardSnapshot = { ...LIVE, authAddress: MAIN }
const FOREIGN: CardSnapshot = { ...LIVE, authAddress: OTHER }
const EMPTY: CardSnapshot = {
  address: CARD,
  balance: 0n,
  minBalance: 0n,
  authAddress: null,
  usdc: null,
  escrowOptedIn: false,
  round: 10n,
  escrowLocal: null,
}
const CARDS: Record<CardClass, CardSnapshot> = {
  empty: EMPTY,
  live: LIVE,
  killed: HELD,
  foreign: FOREIGN,
}

const tombstone = (revoked: boolean): TombstoneSnapshot => ({
  address: TOMBSTONE,
  revoked,
  round: 10n,
})
const TOMBSTONES = { unset: tombstone(false), set: tombstone(true) }

function snapshot(card: CardSnapshot, t: TombstoneSnapshot = TOMBSTONES.unset): RevokeSnapshot {
  return {
    network: 'mainnet',
    main: MAIN_ACCOUNT,
    card,
    cardClass: classifyCard(card, MAIN),
    tombstone: t,
    tombstoneMbr: TOMBSTONE_MBR,
    minFee: MIN_FEE,
  }
}

const kinds = (plan: { legs: { kind: string }[] }) => plan.legs.map((leg) => leg.kind)

interface Ledger {
  balance: Record<string, bigint>
  min: Record<string, bigint>
  auth: Record<string, string>
  usdc: Record<string, bigint | null>
  tombstoneSet: boolean
}

function ledgerOf(s: RevokeSnapshot): Ledger {
  return {
    balance: { [MAIN]: s.main.balance, [CARD]: s.card.balance, [ESCROW_ADDRESS]: 0n },
    min: { [MAIN]: s.main.minBalance, [CARD]: s.card.minBalance, [ESCROW_ADDRESS]: 0n },
    auth: {
      [MAIN]: s.main.authAddress ?? MAIN,
      [CARD]: s.card.authAddress ?? CARD,
    },
    usdc: { [MAIN]: s.main.usdc, [CARD]: s.card.usdc },
    tombstoneSet: s.tombstone.revoked,
  }
}

function checkMin(l: Ledger, account: string, after: string) {
  if (l.balance[account] < l.min[account]) {
    throw new Error(`${account.slice(0, 4)} below its minimum balance after ${after}`)
  }
}

/**
 * Replays a kill as the ledger and the escrow would: the fee leaves main on
 * the first leg, the minimum balance is checked after each transaction, each
 * account leg must be signed by its sender's authority at that point in the
 * group, and `setTombstone` takes the transaction before it as its payment,
 * refusing any amount but the contract's and a tombstone already written.
 */
function replayKill(s: RevokeSnapshot, plan: KillPlan, contractMbr = s.tombstoneMbr): Ledger {
  const l = ledgerOf(s)
  plan.legs.forEach((leg, index) => {
    if (index === 0) l.balance[MAIN] -= plan.fee
    const sender = { main: MAIN, tombstone: TOMBSTONE, card: CARD }[killLegSender(leg)]
    // The tombstone key holds no account; the escrow checks only that it is
    // the call's sender. The others must be under their own key.
    if (sender !== TOMBSTONE && l.auth[sender] !== sender) {
      throw new Error(`${leg.kind}: ${sender} not under its own key`)
    }
    switch (leg.kind) {
      case 'pay-tombstone':
        l.balance[MAIN] -= leg.amount
        l.balance[ESCROW_ADDRESS] += leg.amount
        break
      case 'set-tombstone': {
        const payment = plan.legs[index - 1]
        if (payment?.kind !== 'pay-tombstone') throw new Error('setTombstone without its payment')
        if (payment.amount !== contractMbr) throw new Error('mbrPayment amount mismatch')
        if (l.tombstoneSet) throw new Error('tombstone exists')
        l.tombstoneSet = true
        break
      }
      case 'main-fee':
        break
      case 'rekey-card':
        l.auth[CARD] = MAIN
        break
    }
    if (sender !== TOMBSTONE) checkMin(l, sender, leg.kind)
    checkMin(l, MAIN, leg.kind)
  })
  return l
}

/**
 * Replays a sweep as the ledger would, with every card leg authorised by
 * main. A close of an account that still has to keep more than the base
 * minimum is refused, as algod refuses it ("cannot close").
 */
function replaySweep(s: RevokeSnapshot, plan: SweepPlan): Ledger {
  const l = ledgerOf(s)
  let optedIn = s.card.escrowLocal !== null
  let pool = s.card.escrowLocal?.algoBalance ?? 0n
  const tickets = s.card.escrowLocal?.openTickets ?? 0n
  plan.legs.forEach((leg) => {
    if (leg.kind !== 'main-fee' && l.auth[CARD] !== MAIN) throw new Error('card not held by main')
    switch (leg.kind) {
      case 'main-fee':
        l.balance[MAIN] -= plan.fee
        checkMin(l, MAIN, leg.kind)
        return
      case 'close-deposit':
        if (!optedIn) throw new Error('closeDeposit on a card not opted in')
        if (tickets > 0n) throw new Error('closeDeposit with a ticket open')
        l.balance[CARD] += pool
        pool = 0n
        optedIn = false
        l.min[CARD] -= DEPOSIT_OPT_IN_MBR
        break
      case 'close-usdc':
        if (l.usdc[CARD] === null) throw new Error('no USDC holding to close')
        if (l.usdc[MAIN] === null) throw new Error('main cannot receive USDC')
        if (tickets > 0n) throw new Error('USDC holding closed with a ticket open')
        l.usdc[MAIN] = l.usdc[MAIN] + l.usdc[CARD]
        l.usdc[CARD] = null
        l.min[CARD] -= 100_000n
        break
      case 'send-usdc':
        if (l.usdc[MAIN] === null || l.usdc[CARD] === null) throw new Error('no holding')
        if (l.usdc[CARD] < leg.amount) throw new Error('USDC overspend')
        l.usdc[CARD] -= leg.amount
        l.usdc[MAIN] += leg.amount
        break
      case 'close-algo':
        if (tickets > 0n) throw new Error('ALGO leg with a ticket open')
        if (l.min[CARD] > 100_000n) throw new Error('cannot close: min balance exceeds base')
        l.balance[MAIN] += l.balance[CARD]
        l.balance[CARD] = 0n
        l.min[CARD] = 0n
        break
      case 'send-algo':
        if (tickets > 0n) throw new Error('ALGO leg with a ticket open')
        l.balance[CARD] -= leg.amount
        l.balance[MAIN] += leg.amount
        break
    }
    checkMin(l, CARD, leg.kind)
  })
  return l
}

describe('planKill, card class × tombstone state', () => {
  type Row = [CardClass, keyof typeof TOMBSTONES, boolean, string[]]
  const rows: Row[] = []
  for (const cardLeg of [true, false]) {
    for (const cardClass of ['empty', 'live', 'killed', 'foreign'] as const) {
      const withCard = cardLeg && cardClass === 'live' ? ['rekey-card'] : []
      rows.push([cardClass, 'unset', cardLeg, ['pay-tombstone', 'set-tombstone', ...withCard]])
      rows.push([cardClass, 'set', cardLeg, withCard.length ? ['main-fee', ...withCard] : []])
    }
  }

  it.each(rows)('a %s card, tombstone %s, cardLeg %s: %j', (cardClass, t, cardLeg, expected) => {
    const s = snapshot(CARDS[cardClass], TOMBSTONES[t])
    const plan = planKill(s, { cardLeg })
    expect(kinds(plan)).toEqual(expected)
    if (plan.legs.length === 0) {
      expect(plan).toEqual({ legs: [], transactions: 0, fee: 0n, algoFromMain: 0n })
      return
    }
    // Main's leg first, carrying the fee.
    expect(killLegSender(plan.legs[0])).toBe('main')
    expect(plan.transactions).toBe(plan.legs.length)
    const after = replayKill(s, plan)
    expect(after.tombstoneSet).toBe(true)
    expect(after.auth[CARD]).toBe(
      cardLeg && cardClass === 'live' ? MAIN : (CARDS[cardClass].authAddress ?? CARD),
    )
    expect(MAIN_ACCOUNT.balance - after.balance[MAIN]).toBe(plan.algoFromMain)
  })

  it('names each leg’s sender', () => {
    expect(killLegSender({ kind: 'pay-tombstone', amount: 1n })).toBe('main')
    expect(killLegSender({ kind: 'main-fee' })).toBe('main')
    expect(killLegSender({ kind: 'set-tombstone' })).toBe('tombstone')
    expect(killLegSender({ kind: 'rekey-card' })).toBe('card')
  })
})

describe('planKill, amounts and fees', () => {
  it('pays the escrow the tombstone’s MBR, and charges a fee per transaction', () => {
    const plan = planKill(snapshot(LIVE), { cardLeg: true })
    expect(plan.legs).toEqual([
      { kind: 'pay-tombstone', amount: TOMBSTONE_MBR },
      { kind: 'set-tombstone' },
      { kind: 'rekey-card' },
    ])
    // The payment and the app call are two transactions.
    expect(plan.transactions).toBe(3)
    expect(plan.fee).toBe(3_000n)
    expect(plan.algoFromMain).toBe(TOMBSTONE_MBR + 3_000n)
  })

  // The amount is the one the contract reported, whatever it is.
  it('pays whatever MBR the contract reports, and adds the fee to it', () => {
    const s = { ...snapshot(LIVE), tombstoneMbr: 23_456n, minFee: 2_000n }
    const full = planKill(s, { cardLeg: true })
    expect(full.legs[0]).toEqual({ kind: 'pay-tombstone', amount: 23_456n })
    expect(full.fee).toBe(6_000n)
    expect(full.algoFromMain).toBe(29_456n)
    const alone = planKill(s, { cardLeg: false })
    expect(kinds(alone)).toEqual(['pay-tombstone', 'set-tombstone'])
    expect(alone.fee).toBe(4_000n)
    expect(alone.algoFromMain).toBe(27_456n)
  })

  it('charges the fee the network asks', () => {
    const plan = planKill({ ...snapshot(LIVE), minFee: 2_000n }, { cardLeg: true })
    expect(plan.fee).toBe(6_000n)
    expect(plan.algoFromMain).toBe(TOMBSTONE_MBR + 6_000n)
  })

  it('rescues a live card after the tombstone landed for the fees alone', () => {
    const plan = planKill(snapshot(LIVE, TOMBSTONES.set), { cardLeg: true })
    expect(plan).toEqual({
      legs: [{ kind: 'main-fee' }, { kind: 'rekey-card' }],
      transactions: 2,
      fee: 2_000n,
      algoFromMain: 2_000n,
    })
  })

  // A broken read must not become a payment the contract refuses, or one of
  // nothing; once the tombstone is written the figure is not used.
  it.each([0n, -1n])('throws on an MBR of %s only when the record is still to write', (mbr) => {
    const unset = { ...snapshot(LIVE), tombstoneMbr: mbr }
    for (const cardLeg of [true, false]) {
      expect(() => planKill(unset, { cardLeg })).toThrow(/MBR/)
    }
    const set = { ...snapshot(LIVE, TOMBSTONES.set), tombstoneMbr: mbr }
    expect(kinds(planKill(set, { cardLeg: true }))).toEqual(['main-fee', 'rekey-card'])
    expect(planKill(set, { cardLeg: false }).legs).toEqual([])
  })

  it('is refused by the replay with the payment one short, after its call, or twice', () => {
    const s = snapshot(LIVE)
    const plan = planKill(s, { cardLeg: false })
    const short: KillPlan = {
      ...plan,
      legs: [{ kind: 'pay-tombstone', amount: TOMBSTONE_MBR - 1n }, plan.legs[1]],
    }
    expect(() => replayKill(s, short)).toThrow(/amount mismatch/)
    const late: KillPlan = { ...plan, legs: [plan.legs[1], plan.legs[0]] }
    expect(() => replayKill(s, late)).toThrow(/without its payment/)
    expect(() => replayKill(snapshot(LIVE, TOMBSTONES.set), plan)).toThrow(/tombstone exists/)
  })
})

describe('planSweep, no ticket open', () => {
  it('closes the pool, then the USDC holding, then the account, all to main', () => {
    const s = snapshot(HELD, TOMBSTONES.set)
    const plan = planSweep(s)
    expect(plan.legs).toEqual([
      { kind: 'main-fee' },
      { kind: 'close-deposit' },
      { kind: 'close-usdc' },
      { kind: 'close-algo' },
    ])
    // Four outer transactions and closeDeposit's inner payment.
    expect(plan.transactions).toBe(4)
    expect(plan.fee).toBe(5_000n)
    expect(plan.usdc).toBe(499_818n)
    expect(plan.algo).toBe(481_000n + POOL)
    expect(plan.waitingOnTickets).toBe(false)
    expect(plan.emptyBecause).toBeNull()

    const after = replaySweep(s, plan)
    expect(after.balance[CARD]).toBe(0n)
    expect(after.usdc[CARD]).toBeNull()
    expect(after.balance[MAIN]).toBe(MAIN_ACCOUNT.balance - 5_000n + 481_000n + POOL)
    expect(after.usdc[MAIN]).toBe(788_274n + 499_818n)
  })

  it('charges the fee the network asks, the inner payment included', () => {
    const plan = planSweep({ ...snapshot(HELD), minFee: 2_000n })
    expect(plan.fee).toBe(10_000n)
  })

  // Every order but this one is refused by the ledger: the account cannot
  // close while the app's local state or the holding still adds to its
  // minimum balance.
  it('is refused by the replay with the ALGO closed before the pool', () => {
    const s = snapshot(HELD)
    const plan = planSweep(s)
    const early: SweepPlan = {
      ...plan,
      legs: [plan.legs[0], plan.legs[3], plan.legs[1], plan.legs[2]],
    }
    expect(() => replaySweep(s, early)).toThrow(/cannot close/)
  })

  it('still closes an empty USDC holding, for the 0.1 ALGO it locks', () => {
    const s = snapshot({ ...HELD, usdc: 0n })
    const plan = planSweep(s)
    expect(kinds(plan)).toEqual(['main-fee', 'close-deposit', 'close-usdc', 'close-algo'])
    expect(plan.usdc).toBe(0n)
    expect(replaySweep(s, plan).balance[CARD]).toBe(0n)
  })

  it('skips what the card has already closed', () => {
    const noPool: CardSnapshot = {
      ...HELD,
      balance: 300_000n,
      minBalance: 200_000n,
      escrowOptedIn: false,
      escrowLocal: null,
    }
    expect(kinds(planSweep(snapshot(noPool)))).toEqual(['main-fee', 'close-usdc', 'close-algo'])
    expect(planSweep(snapshot(noPool)).fee).toBe(3_000n)

    const bare: CardSnapshot = {
      ...noPool,
      balance: 150_000n,
      minBalance: 100_000n,
      usdc: null,
    }
    const plan = planSweep(snapshot(bare))
    expect(kinds(plan)).toEqual(['main-fee', 'close-algo'])
    expect(plan.algo).toBe(150_000n)
    expect(plan.fee).toBe(2_000n)
  })

  // The app can opt its card into other assets and apps; their minimum stays,
  // and the rest comes back.
  it('returns what it can from a card loaded with other holdings, ending it at its new minimum', () => {
    const loaded: CardSnapshot = {
      ...HELD,
      balance: SET_UP_MBR + 3n * 100_000n + 40_000n,
      minBalance: SET_UP_MBR + 3n * 100_000n,
    }
    const s = snapshot(loaded)
    const plan = planSweep(s)
    const minAfter = 100_000n + 3n * 100_000n
    expect(plan.legs).toEqual([
      { kind: 'main-fee' },
      { kind: 'close-deposit' },
      { kind: 'close-usdc' },
      { kind: 'send-algo', amount: loaded.balance + POOL - minAfter },
    ])
    expect(plan.algo).toBe(loaded.balance + POOL - minAfter)
    const after = replaySweep(s, plan)
    expect(after.balance[CARD]).toBe(minAfter)
    expect(after.min[CARD]).toBe(minAfter)
  })

  it('sends what closing the pool and the holding frees, and plans nothing when nothing is free', () => {
    const loaded: CardSnapshot = {
      ...HELD,
      balance: SET_UP_MBR + 300_000n,
      minBalance: SET_UP_MBR + 300_000n,
      escrowLocal: { algoBalance: 0n, openTickets: 0n },
    }
    const plan = planSweep(snapshot(loaded))
    expect(kinds(plan)).toEqual(['main-fee', 'close-deposit', 'close-usdc', 'send-algo'])
    expect(plan.legs[3]).toEqual({ kind: 'send-algo', amount: 371_000n })

    const stuck: CardSnapshot = {
      ...HELD,
      balance: 400_000n,
      minBalance: 400_000n,
      usdc: null,
      escrowOptedIn: false,
      escrowLocal: null,
    }
    expect(planSweep(snapshot(stuck))).toMatchObject({
      legs: [],
      emptyBecause: 'nothing-to-move',
    })
  })

  it('leaves an empty holding main cannot receive into, with its minimum', () => {
    const s = { ...snapshot({ ...HELD, usdc: 0n }), main: { ...MAIN_ACCOUNT, usdc: null } }
    const plan = planSweep(s)
    expect(kinds(plan)).toEqual(['main-fee', 'close-deposit', 'send-algo'])
    const after = replaySweep(s, plan)
    expect(after.balance[CARD]).toBe(200_000n)
    expect(after.usdc[CARD]).toBe(0n)
  })
})

describe('planSweep, a ticket open', () => {
  const open = { algoBalance: POOL, openTickets: 1n }

  it('sends only the USDC, keeping the holding, the pool and the ALGO', () => {
    const s = snapshot({ ...HELD, escrowLocal: open })
    const plan = planSweep(s)
    expect(plan.legs).toEqual([{ kind: 'main-fee' }, { kind: 'send-usdc', amount: 499_818n }])
    expect(plan.fee).toBe(2_000n)
    expect(plan.usdc).toBe(499_818n)
    expect(plan.algo).toBe(0n)
    expect(plan.waitingOnTickets).toBe(true)
    const after = replaySweep(s, plan)
    expect(after.usdc[CARD]).toBe(0n)
    expect(after.balance[CARD]).toBe(HELD.balance)
  })

  it('plans nothing, and says it is waiting, when the card holds no USDC', () => {
    for (const usdc of [0n, null]) {
      const plan = planSweep(snapshot({ ...HELD, usdc, escrowLocal: open }))
      expect(plan).toEqual({
        legs: [],
        transactions: 0,
        fee: 0n,
        usdc: 0n,
        algo: 0n,
        waitingOnTickets: true,
        emptyBecause: 'waiting-on-tickets',
      })
    }
  })
})

describe('planSweep, a card main does not hold', () => {
  it.each([
    ['live', LIVE],
    ['foreign', FOREIGN],
    ['empty', EMPTY],
  ])('plans nothing for a %s card', (_name, card) => {
    expect(planSweep(snapshot(card))).toMatchObject({ legs: [], emptyBecause: 'not-held' })
  })

  it('refuses a card holding USDC main is not opted into', () => {
    const s = { ...snapshot(HELD), main: { ...MAIN_ACCOUNT, usdc: null } }
    expect(() => planSweep(s)).toThrow(RevokeRefusedError)
    try {
      planSweep(s)
    } catch (err) {
      expect((err as RevokeRefusedError).reason).toBe('main-usdc-not-opted-in')
    }
    const waiting = { ...s, card: { ...HELD, escrowLocal: { algoBalance: 0n, openTickets: 2n } } }
    expect(() => planSweep(waiting)).toThrow(RevokeRefusedError)
  })
})

// Held cards in every shape a sweep plans from: holding or not, pool or not,
// tickets or not, extra minimum balance, ALGO to spare.
function everyHeldCard(): CardSnapshot[] {
  const cards: CardSnapshot[] = []
  for (const usdc of [null, 0n, 1n, 499_818n]) {
    for (const local of [
      null,
      { algoBalance: 0n, openTickets: 0n },
      { algoBalance: POOL, openTickets: 0n },
      { algoBalance: POOL, openTickets: 1n },
      { algoBalance: 115_300n, openTickets: 3n },
    ]) {
      for (const extra of [0n, 1n, 2n]) {
        const minBalance =
          100_000n +
          (usdc === null ? 0n : 100_000n) +
          (local === null ? 0n : DEPOSIT_OPT_IN_MBR) +
          extra * 100_000n
        for (const spare of [0n, 1n, 10_000n]) {
          cards.push({
            ...HELD,
            balance: minBalance + spare,
            minBalance,
            usdc,
            escrowOptedIn: local !== null,
            escrowLocal: local,
          })
        }
      }
    }
  }
  return cards
}

describe('planSweep, every state', () => {
  const cards = everyHeldCard()

  it('lands in the replay, ends the card at its new minimum or closed, and takes nothing a ticket needs', () => {
    for (const card of cards) {
      const s = snapshot(card)
      const plan = planSweep(s)
      const tickets = card.escrowLocal?.openTickets ?? 0n
      if (tickets > 0n) {
        for (const kind of ['close-deposit', 'close-usdc', 'close-algo', 'send-algo']) {
          expect(kinds(plan)).not.toContain(kind)
        }
      }
      if (plan.legs.length === 0) continue
      expect(plan.legs[0]).toEqual({ kind: 'main-fee' })
      const inner = kinds(plan).includes('close-deposit') ? 1n : 0n
      expect(plan.fee).toBe((BigInt(plan.transactions) + inner) * MIN_FEE)
      const after = replaySweep(s, plan)
      if (tickets === 0n) {
        // Nothing movable is left behind.
        expect(after.balance[CARD]).toBe(after.min[CARD])
      }
      expect(after.balance[MAIN] + after.balance[CARD] + plan.fee).toBe(
        s.main.balance +
          card.balance +
          (tickets === 0n ? (card.escrowLocal?.algoBalance ?? 0n) : 0n),
      )
    }
  })
})

describe('revokeAlgoShortfall', () => {
  const kill = planKill(snapshot(LIVE), { cardLeg: true }) // 18,700
  const budget = SWEEP_FEE_BUDGET_TRANSACTIONS * MIN_FEE
  const exactly = MAIN_ACCOUNT.minBalance + kill.algoFromMain + budget

  it('keeps back six minimum fees for the sweep', () => {
    expect(SWEEP_FEE_BUDGET_TRANSACTIONS).toBe(6n)
  })

  it('passes a balance of exactly enough', () => {
    const main = { ...MAIN_ACCOUNT, balance: exactly }
    expect(revokeAlgoShortfall(main, kill, MIN_FEE)).toBe(0n)
    expect(() => assertRevokeAffordable(main, kill, MIN_FEE)).not.toThrow()
  })

  it('refuses one µALGO short, and says by how much', () => {
    const main = { ...MAIN_ACCOUNT, balance: exactly - 1n }
    expect(revokeAlgoShortfall(main, kill, MIN_FEE)).toBe(1n)
    let caught: unknown
    try {
      assertRevokeAffordable(main, kill, MIN_FEE)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(RevokeRefusedError)
    expect(caught).toMatchObject({ reason: 'needs-algo', shortfall: 1n })
  })

  it('measures from main’s own minimum balance, whatever it holds', () => {
    const main = { ...MAIN_ACCOUNT, minBalance: 900_000n, balance: 900_000n }
    expect(revokeAlgoShortfall(main, kill, MIN_FEE)).toBe(kill.algoFromMain + budget)
  })

  it('counts the tombstone’s payment, at the MBR the contract reports', () => {
    expect(kill.algoFromMain).toBe(TOMBSTONE_MBR + 3n * MIN_FEE)
    const dearer = planKill(
      { ...snapshot(LIVE), tombstoneMbr: TOMBSTONE_MBR + 500n },
      {
        cardLeg: true,
      },
    )
    const main = { ...MAIN_ACCOUNT, balance: exactly }
    expect(revokeAlgoShortfall(main, dearer, MIN_FEE)).toBe(500n)
    // Once the tombstone is written the rescue pays only its fees.
    const rescue = planKill(snapshot(LIVE, TOMBSTONES.set), { cardLeg: true })
    expect(revokeAlgoShortfall(main, rescue, MIN_FEE)).toBe(0n)
    expect(
      revokeAlgoShortfall(
        { ...MAIN_ACCOUNT, balance: MAIN_ACCOUNT.minBalance + 2n * MIN_FEE + budget },
        rescue,
        MIN_FEE,
      ),
    ).toBe(0n)
  })

  it('budgets the sweep’s fees even when the kill has nothing left to do', () => {
    const none = planKill(snapshot(HELD, TOMBSTONES.set), { cardLeg: true })
    expect(none.legs).toEqual([])
    const main = { ...MAIN_ACCOUNT, balance: MAIN_ACCOUNT.minBalance + budget - 1n }
    expect(revokeAlgoShortfall(main, none, MIN_FEE)).toBe(1n)
  })
})

// runRevoke checks what main can pay once, before anything is signed: the
// full kill and this budget. The sweep after a kill is not checked again, so
// the budget must cover the costliest path a run can take.
describe('the sweep fee budget', () => {
  const budget = SWEEP_FEE_BUDGET_TRANSACTIONS * MIN_FEE
  const largestSweep = everyHeldCard()
    .map((card) => planSweep(snapshot(card)).fee)
    .reduce((a, b) => (b > a ? b : a), 0n)

  it('covers every sweep the planner emits', () => {
    expect(largestSweep).toBeGreaterThan(0n)
    expect(largestSweep).toBeLessThanOrEqual(budget)
  })

  // The full kill refused, so it cost nothing; the record alone, then the
  // card's own rescue, then the largest sweep.
  it('covers the costliest run, against the full kill it was checked with', () => {
    const s = snapshot(LIVE)
    const full = planKill(s, { cardLeg: true })
    const recordAlone = planKill(s, { cardLeg: false })
    const rescue = planKill(snapshot(LIVE, TOMBSTONES.set), { cardLeg: true })
    expect(kinds(recordAlone)).toEqual(['pay-tombstone', 'set-tombstone'])
    expect(kinds(rescue)).toEqual(['main-fee', 'rekey-card'])
    expect(recordAlone.algoFromMain + rescue.algoFromMain + largestSweep).toBeLessThanOrEqual(
      full.algoFromMain + budget,
    )
  })
})

describe('revokeRowState', () => {
  const ready = planSweep(snapshot(HELD))
  const waiting = planSweep(
    snapshot({ ...HELD, usdc: 0n, escrowLocal: { algoBalance: POOL, openTickets: 1n } }),
  )
  const nothing: SweepPlan = {
    ...waiting,
    waitingOnTickets: false,
    emptyBecause: 'nothing-to-move',
  }
  const notHeld = planSweep(snapshot(LIVE))

  it.each([
    [false, 'live', notHeld, 'live'],
    [false, 'foreign', notHeld, 'foreign'],
    [false, 'killed', ready, 'held'],
    [false, 'killed', waiting, 'held'],
    [false, 'killed', null, 'held'],
    [false, 'empty', notHeld, 'hidden'],
    [true, 'killed', ready, 'finishing-ready'],
    [true, 'killed', waiting, 'finishing-waiting'],
    [true, 'killed', nothing, 'off-leftover'],
    [true, 'killed', null, 'off-leftover'],
    [true, 'live', notHeld, 'exposed'],
    [true, 'foreign', notHeld, 'off-leftover'],
    [true, 'empty', notHeld, 'off-empty'],
  ] satisfies [boolean, CardClass, SweepPlan | null, RevokeRowState][])(
    'tombstone set %s, card %s → %s',
    (revoked, cardClass, sweep, expected) => {
      expect(revokeRowState(revoked, cardClass, sweep)).toBe(expected)
    },
  )

  // USDC that reached the card while a ticket is still open can come back now.
  it('is finishing-ready, not waiting, when a ticket is open and USDC can move', () => {
    const both = planSweep(
      snapshot({ ...HELD, escrowLocal: { algoBalance: POOL, openTickets: 1n } }),
    )
    expect(both.waitingOnTickets).toBe(true)
    expect(revokeRowState(true, 'killed', both)).toBe('finishing-ready')
  })
})

describe('rowBlocksMove', () => {
  it.each([
    ['live', true],
    ['foreign', true],
    ['held', true],
    ['finishing-ready', true],
    ['finishing-waiting', true],
    ['exposed', true],
    ['off-leftover', false],
    ['off-empty', false],
    ['hidden', false],
  ] satisfies [RevokeRowState, boolean][])('%s → %s', (state, blocks) => {
    expect(rowBlocksMove(state)).toBe(blocks)
  })
})
