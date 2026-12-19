import { DEPOSIT_OPT_IN_MBR } from '@txnlab/zerosignal'
import { CONNECT_TICKET_SLOTS } from '@txnlab/zerosignal/connect'
import { describe, expect, it } from 'vitest'

import {
  CARD_FEE_FLOAT_MICROALGOS,
  fundLease,
  legSender,
  planCardFunding,
  type CardFundingInputs,
  type CardFundingPlan,
} from './fund-plan'

// The contract's figures on mainnet (mbrForTicket, mbrForFreeQuota).
const TICKET = 115_300n
const QUOTA = 22_500n
const MIN_FEE = 1_000n
const POOL = 4n * TICKET + QUOTA // 483,700
const SET_UP_MBR = 100_000n + 100_000n + DEPOSIT_OPT_IN_MBR // 471,000

type Card = CardFundingInputs['card']

const NEW_CARD: Card = { balance: 0n, minBalance: 100_000n, usdc: null, escrowOptedIn: false }
const SET_UP_CARD: Card = {
  balance: SET_UP_MBR + CARD_FEE_FLOAT_MICROALGOS,
  minBalance: SET_UP_MBR,
  usdc: 250_000n,
  escrowOptedIn: true,
}
const NO_POOL = { algoBalance: 0n, openTickets: 0n }
const FULL_POOL = { algoBalance: POOL, openTickets: 0n }

function inputs(over: Partial<CardFundingInputs> = {}): CardFundingInputs {
  return {
    card: NEW_CARD,
    deposit: NO_POOL,
    ticketMbr: TICKET,
    quotaDue: QUOTA,
    minFee: MIN_FEE,
    targetUsdc: 250_000n,
    ...over,
  }
}

const kinds = (plan: CardFundingPlan) => plan.legs.map((leg) => leg.kind)

/**
 * Replays a plan against the card's account as the ledger would: the minimum
 * balance is checked after each transaction, not at the end of the group.
 * Returns the card's ALGO above its minimum once the group has landed.
 */
function replay(card: Card, plan: CardFundingPlan): bigint {
  let balance = card.balance
  let min = card.minBalance
  const check = (after: string) => {
    if (balance < min) throw new Error(`card below its minimum balance after ${after}`)
  }
  for (const leg of plan.legs) {
    switch (leg.kind) {
      case 'pay-card':
        balance += leg.amount
        break
      case 'usdc-opt-in':
        min += 100_000n
        break
      case 'pool-deposit':
        balance -= leg.amount
        check('the pool payment')
        if (leg.optIn) min += DEPOSIT_OPT_IN_MBR
        break
      case 'send-usdc':
      case 'card-proof':
        break
    }
    check(leg.kind)
  }
  return balance - min
}

describe('planCardFunding, a card never funded', () => {
  const plan = planCardFunding(inputs())

  it('emits every leg, in the order the ledger needs them', () => {
    expect(plan.legs).toEqual([
      { kind: 'pay-card', amount: SET_UP_MBR + POOL + CARD_FEE_FLOAT_MICROALGOS },
      { kind: 'usdc-opt-in' },
      { kind: 'pool-deposit', amount: POOL, optIn: true },
      { kind: 'send-usdc', amount: 250_000n },
    ])
  })

  it('has main send the ALGO and the USDC, and the card do its own setup', () => {
    expect(plan.legs.map(legSender)).toEqual(['main', 'card', 'card', 'main'])
  })

  it('charges main one minimum fee per transaction, the pool deposit being two', () => {
    expect(plan.transactions).toBe(5)
    expect(plan.fee).toBe(5_000n)
  })

  it('totals what leaves main', () => {
    expect(plan.algoFromMain).toBe(964_700n + 5_000n)
    expect(plan.usdcFromMain).toBe(250_000n)
  })

  it('keeps the card at or above its minimum balance after every leg', () => {
    expect(replay(NEW_CARD, plan)).toBe(CARD_FEE_FLOAT_MICROALGOS)
  })

  it('sizes the pool for the fee the network asks, not a fixed one', () => {
    const dear = planCardFunding(inputs({ minFee: 2_000n }))
    expect(dear.fee).toBe(10_000n)
    expect(dear.legs[2]).toEqual({ kind: 'pool-deposit', amount: POOL, optIn: true })
  })

  // Pinned to a literal so that a change of count in the SDK fails here, where
  // it changes what the user is asked to pay, rather than passing silently.
  it('deposits four ticket slots and the quota term into the pool', () => {
    expect(plan.legs[2]).toEqual({ kind: 'pool-deposit', amount: 4n * TICKET + QUOTA, optIn: true })
  })

  it('funds the pool the app’s Client is sized for, so the popup and the Client agree', () => {
    expect(plan.legs[2]).toEqual({
      kind: 'pool-deposit',
      amount: BigInt(CONNECT_TICKET_SLOTS) * TICKET + QUOTA,
      optIn: true,
    })
  })
})

describe('planCardFunding, a card fully set up', () => {
  it('emits nothing when the card holds its target', () => {
    const plan = planCardFunding(inputs({ card: SET_UP_CARD, deposit: FULL_POOL, quotaDue: 0n }))
    expect(plan).toEqual({
      legs: [],
      transactions: 0,
      fee: 0n,
      algoFromMain: 0n,
      usdcFromMain: 0n,
    })
  })

  it('emits nothing when the card holds more than its target', () => {
    const plan = planCardFunding(
      inputs({ card: SET_UP_CARD, deposit: FULL_POOL, quotaDue: 0n, targetUsdc: 1n }),
    )
    expect(plan.legs).toEqual([])
  })

  // A top-up alone is all main's legs. The card's key is in the app's hands,
  // so without a leg the card signs, the group would land on an account
  // rekeyed since it was read.
  it('tops up USDC with a leg the card must sign beside it', () => {
    const plan = planCardFunding(
      inputs({ card: SET_UP_CARD, deposit: FULL_POOL, quotaDue: 0n, targetUsdc: 500_000n }),
    )
    expect(plan.legs).toEqual([{ kind: 'send-usdc', amount: 250_000n }, { kind: 'card-proof' }])
    expect(plan.fee).toBe(2_000n)
    expect(plan.algoFromMain).toBe(2_000n)
    expect(plan.usdcFromMain).toBe(250_000n)
  })

  it.each([
    ['one below', 499_999n, [{ kind: 'send-usdc', amount: 1n }, { kind: 'card-proof' }]],
    ['at', 500_000n, []],
    ['one above', 500_001n, []],
  ] as const)('with USDC %s the target, sends only the difference', (_name, usdc, legs) => {
    const plan = planCardFunding(
      inputs({
        card: { ...SET_UP_CARD, usdc },
        deposit: FULL_POOL,
        quotaDue: 0n,
        targetUsdc: 500_000n,
      }),
    )
    expect(plan.legs).toEqual(legs)
  })

  it.each([
    ['one below', -1n, [{ kind: 'pay-card', amount: 1n }, { kind: 'card-proof' }]],
    ['at', 0n, []],
    ['one above', 1n, []],
  ] as const)('with ALGO %s the requirement, sends only the difference', (_name, delta, legs) => {
    const card = { ...SET_UP_CARD, balance: SET_UP_CARD.balance + delta }
    const plan = planCardFunding(inputs({ card, deposit: FULL_POOL, quotaDue: 0n }))
    expect(plan.legs).toEqual(legs)
  })
})

describe('planCardFunding, a card set up in part', () => {
  it('opts into USDC only, when that is all it lacks', () => {
    const card: Card = {
      balance: 371_000n + CARD_FEE_FLOAT_MICROALGOS,
      minBalance: 371_000n,
      usdc: null,
      escrowOptedIn: true,
    }
    const plan = planCardFunding(inputs({ card, deposit: FULL_POOL, quotaDue: 0n, targetUsdc: 0n }))
    expect(plan.legs).toEqual([{ kind: 'pay-card', amount: 100_000n }, { kind: 'usdc-opt-in' }])
    expect(replay(card, plan)).toBe(CARD_FEE_FLOAT_MICROALGOS)
  })

  it('refills a pool its app withdrew, without opting in again', () => {
    const plan = planCardFunding(inputs({ card: SET_UP_CARD, deposit: NO_POOL, quotaDue: 0n }))
    expect(plan.legs).toEqual([
      { kind: 'pay-card', amount: 4n * TICKET },
      { kind: 'pool-deposit', amount: 4n * TICKET, optIn: false },
    ])
    expect(replay(SET_UP_CARD, plan)).toBe(CARD_FEE_FLOAT_MICROALGOS)
  })

  it('opts into the escrow app again after its app closed the pool out', () => {
    const card: Card = {
      balance: 200_000n + CARD_FEE_FLOAT_MICROALGOS,
      minBalance: 200_000n,
      usdc: 250_000n,
      escrowOptedIn: false,
    }
    const plan = planCardFunding(inputs({ card }))
    expect(plan.legs).toEqual([
      { kind: 'pay-card', amount: DEPOSIT_OPT_IN_MBR + POOL },
      { kind: 'pool-deposit', amount: POOL, optIn: true },
    ])
    expect(replay(card, plan)).toBe(CARD_FEE_FLOAT_MICROALGOS)
  })

  // The pool's ALGO came back to the card when its app withdrew it. Nothing is
  // owed by main but the fees, which still need a leg of main's to ride on.
  it('adds a zero payment to carry the fees when the card can pay for itself', () => {
    const card = { ...SET_UP_CARD, balance: SET_UP_CARD.balance + POOL }
    const plan = planCardFunding(inputs({ card, deposit: NO_POOL, quotaDue: 0n }))
    expect(plan.legs).toEqual([
      { kind: 'pay-card', amount: 0n },
      { kind: 'pool-deposit', amount: 4n * TICKET, optIn: false },
    ])
    expect(plan.algoFromMain).toBe(3_000n)
    expect(replay(card, plan)).toBeGreaterThanOrEqual(CARD_FEE_FLOAT_MICROALGOS)
  })

  it('tops a part-funded pool up to four slots and the quota term', () => {
    const plan = planCardFunding(
      inputs({ card: SET_UP_CARD, deposit: { algoBalance: TICKET, openTickets: 1n } }),
    )
    expect(plan.legs[1]).toEqual({
      kind: 'pool-deposit',
      amount: 3n * TICKET + QUOTA,
      optIn: false,
    })
  })

  it('leaves the quota term out once the card has its quota box', () => {
    const plan = planCardFunding(inputs({ quotaDue: 0n }))
    expect(plan.legs[2]).toEqual({ kind: 'pool-deposit', amount: 4n * TICKET, optIn: true })
  })

  it.each([
    ['with its quota box', 2n * TICKET, 0n],
    ['before its quota box', 2n * TICKET + QUOTA, QUOTA],
  ] as const)(
    'brings a card funded for two slots up to four at its next approval, %s',
    (_name, algoBalance, quotaDue) => {
      const plan = planCardFunding(
        inputs({ card: SET_UP_CARD, deposit: { algoBalance, openTickets: 0n }, quotaDue }),
      )
      expect(plan.legs).toEqual([
        { kind: 'pay-card', amount: 2n * TICKET },
        { kind: 'pool-deposit', amount: 2n * TICKET, optIn: false },
      ])
      expect(replay(SET_UP_CARD, plan)).toBe(CARD_FEE_FLOAT_MICROALGOS)
    },
  )

  it('restores a fee float its app spent', () => {
    const card = { ...SET_UP_CARD, balance: SET_UP_MBR + 4_000n }
    const plan = planCardFunding(inputs({ card, deposit: FULL_POOL, quotaDue: 0n }))
    expect(plan.legs).toEqual([{ kind: 'pay-card', amount: 6_000n }, { kind: 'card-proof' }])
  })
})

// The app holds the card's key and can opt the card into anything. What main
// is asked for must not grow with it.
describe('planCardFunding, a card its app has loaded with other holdings', () => {
  const HEAVY_MBR = SET_UP_MBR + 50n * 100_000n

  it('asks main for nothing when the card covers its own raised minimum', () => {
    const card: Card = {
      balance: HEAVY_MBR + CARD_FEE_FLOAT_MICROALGOS,
      minBalance: HEAVY_MBR,
      usdc: 250_000n,
      escrowOptedIn: true,
    }
    expect(planCardFunding(inputs({ card, deposit: FULL_POOL, quotaDue: 0n })).legs).toEqual([])
  })

  it('never asks for more than the float and the pool, however high the minimum', () => {
    // An account cannot hold less than its minimum balance.
    const card: Card = {
      balance: HEAVY_MBR,
      minBalance: HEAVY_MBR,
      usdc: 250_000n,
      escrowOptedIn: true,
    }
    const plan = planCardFunding(inputs({ card, deposit: NO_POOL }))
    expect(plan.legs[0]).toEqual({
      kind: 'pay-card',
      amount: POOL + CARD_FEE_FLOAT_MICROALGOS,
    })
    expect(replay(card, plan)).toBe(CARD_FEE_FLOAT_MICROALGOS)
  })

  it('treats a reported minimum below the base as the base', () => {
    const plan = planCardFunding(inputs({ card: { ...NEW_CARD, minBalance: 0n } }))
    expect(plan.legs[0]).toEqual({
      kind: 'pay-card',
      amount: SET_UP_MBR + POOL + CARD_FEE_FLOAT_MICROALGOS,
    })
  })
})

describe('planCardFunding, every state', () => {
  const cards: Card[] = []
  for (const usdc of [null, 0n, 250_000n]) {
    for (const escrowOptedIn of [false, true]) {
      const minBalance =
        100_000n + (usdc === null ? 0n : 100_000n) + (escrowOptedIn ? 271_000n : 0n)
      for (const spare of [0n, 5_000n, CARD_FEE_FLOAT_MICROALGOS, 400_000n]) {
        cards.push({ balance: minBalance + spare, minBalance, usdc, escrowOptedIn })
      }
    }
  }
  cards.push(NEW_CARD)
  const deposits = [NO_POOL, { algoBalance: TICKET, openTickets: 1n }, FULL_POOL]

  it('never drops the card below its minimum, and always leaves it the float', () => {
    for (const card of cards) {
      for (const deposit of card.escrowOptedIn ? deposits : [NO_POOL]) {
        for (const targetUsdc of [0n, 250_000n, 500_000n]) {
          const plan = planCardFunding(inputs({ card, deposit, targetUsdc }))
          if (plan.legs.length === 0) continue
          expect(replay(card, plan)).toBeGreaterThanOrEqual(CARD_FEE_FLOAT_MICROALGOS)
        }
      }
    }
  })

  it('puts a leg of main’s and a leg of the card’s in every group it emits', () => {
    for (const card of cards) {
      for (const deposit of card.escrowOptedIn ? deposits : [NO_POOL]) {
        for (const targetUsdc of [0n, 250_000n, 500_000n]) {
          const plan = planCardFunding(inputs({ card, deposit, targetUsdc }))
          if (plan.legs.length === 0) continue
          const senders = plan.legs.map(legSender)
          expect(senders).toContain('main')
          expect(senders).toContain('card')
          expect(plan.fee).toBe(BigInt(plan.transactions) * MIN_FEE)
        }
      }
    }
  })

  it('never opts in twice, nor sends USDC before the card can hold it', () => {
    for (const card of cards) {
      const plan = planCardFunding(inputs({ card, targetUsdc: 500_000n }))
      const order = kinds(plan)
      expect(order.filter((k) => k === 'usdc-opt-in')).toHaveLength(card.usdc === null ? 1 : 0)
      if (card.usdc === null) {
        expect(order.indexOf('usdc-opt-in')).toBeLessThan(order.indexOf('send-usdc'))
        expect(order.indexOf('pay-card')).toBeLessThan(order.indexOf('usdc-opt-in'))
      }
    }
  })
})

describe('fundLease', () => {
  const card = new Uint8Array(32).fill(7)

  it('is 32 bytes, the same for one card every time', () => {
    expect(fundLease(card)).toHaveLength(32)
    expect(fundLease(card)).toEqual(fundLease(new Uint8Array(32).fill(7)))
  })

  it('differs between cards', () => {
    expect(fundLease(card)).not.toEqual(fundLease(new Uint8Array(32).fill(8)))
  })

  // Changing it would let a group built by an older tab land beside a newer
  // tab's group for the same card.
  it('is pinned', () => {
    expect(Buffer.from(fundLease(card)).toString('hex')).toMatchInlineSnapshot(
      `"1810669f2c1fd7c7a3f334df3ac14e8777628ef9c41b681957e5bdf19a6147e2"`,
    )
  })
})
