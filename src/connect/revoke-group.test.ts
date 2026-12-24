import { DEPOSIT_OPT_IN_MBR } from '@txnlab/zerosignal'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { makeAccountTransactionSigner } from '../algorand/signer'
import { classifyCard } from './card-state'
import type { AccountSnapshot, CardSnapshot, TombstoneSnapshot } from './chain'
import {
  REVOKE_VALIDITY_ROUNDS,
  buildKillGroup,
  buildSweepGroup,
  type KillGroupContext,
  type SweepGroupContext,
} from './revoke-group'
import {
  planKill,
  planSweep,
  type KillPlan,
  type RevokeSnapshot,
  type SweepPlan,
} from './revoke-plan'
import { tombstoneSetAllowed } from './tombstone-rule'

const MAIN_KEY = new Uint8Array(32).fill(1)
const TOMBSTONE_KEY = new Uint8Array(32).fill(101)
const MAIN = algosdk.encodeAddress(MAIN_KEY)
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const TOMBSTONE = algosdk.encodeAddress(TOMBSTONE_KEY)
const OTHER = algosdk.encodeAddress(new Uint8Array(32).fill(2))
const USDC = 31566704n
const ESCROW = 3628061142n
const FIRST = 1_000n
const ESCROW_ADDRESS = algosdk.getApplicationAddress(ESCROW).toString()
const POOL = 253_100n
const TOMBSTONE_MBR = 15_700n

const mainSigner: algosdk.TransactionSigner = async () => []
const tombstoneSigner: algosdk.TransactionSigner = async () => []
const cardSigner: algosdk.TransactionSigner = async () => []
const signerName = (s: algosdk.TransactionSigner) =>
  s === mainSigner
    ? 'main'
    : s === tombstoneSigner
      ? 'tombstone'
      : s === cardSigner
        ? 'card'
        : 'other'

const params: algosdk.SuggestedParams = {
  fee: 0,
  flatFee: false,
  firstValid: FIRST,
  lastValid: FIRST + 1_000n,
  genesisID: 'mainnet-v1.0',
  genesisHash: new Uint8Array(32).fill(3),
  minFee: 1_000,
}
// Written out, not taken from the SDK's table: what the groups must call,
// whatever the builders look up.
const closeDepositMethod = algosdk.ABIMethod.fromSignature('closeDeposit()void')
const setTombstoneMethod = algosdk.ABIMethod.fromSignature('setTombstone(pay)void')
// The tombstone's box: `r` and the key.
const tombstoneBoxName = (key: Uint8Array) => Uint8Array.of(0x72, ...key)

const killCtx: KillGroupContext = {
  main: MAIN,
  tombstone: TOMBSTONE,
  card: CARD,
  escrowAppId: ESCROW,
  params,
  mainSigner,
  tombstoneSigner,
  cardSigner,
}
const sweepCtx: SweepGroupContext = {
  main: MAIN,
  card: CARD,
  usdcAssetId: USDC,
  escrowAppId: ESCROW,
  params,
  mainSigner,
}

const MAIN_ACCOUNT: AccountSnapshot = {
  address: MAIN,
  balance: 1_008_901n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 788_274n,
  escrowOptedIn: true,
  round: 10n,
}
const LIVE: CardSnapshot = {
  address: CARD,
  balance: 481_000n,
  minBalance: 471_000n,
  authAddress: null,
  usdc: 499_818n,
  escrowOptedIn: true,
  round: 10n,
  escrowLocal: { algoBalance: POOL, openTickets: 0n },
}
const HELD: CardSnapshot = { ...LIVE, authAddress: MAIN }

const tombstoneAt = (revoked: boolean): TombstoneSnapshot => ({
  address: TOMBSTONE,
  revoked,
  round: 10n,
})
const UNSET = tombstoneAt(false)
const SET = tombstoneAt(true)

function snapshot(card: CardSnapshot, tombstone: TombstoneSnapshot = UNSET): RevokeSnapshot {
  return {
    network: 'mainnet',
    main: MAIN_ACCOUNT,
    card,
    cardClass: classifyCard(card, MAIN),
    tombstone,
    tombstoneMbr: TOMBSTONE_MBR,
    minFee: 1_000n,
  }
}

// The worker's rule, with this test's escrow and genesis.
const ruleAllows = (txn: algosdk.Transaction) =>
  tombstoneSetAllowed(txn.bytesToSign(), TOMBSTONE_KEY, ESCROW, params.genesisHash!)

const addr = (a: algosdk.Address | undefined) => a?.toString()
const kill = (plan: KillPlan) => buildKillGroup(plan, killCtx).buildGroup()
const sweep = (plan: SweepPlan) => buildSweepGroup(plan, sweepCtx).buildGroup()

/** Every kill plan the planner can emit, over the states it reads. */
function everyKillPlan(): KillPlan[] {
  const cards: CardSnapshot[] = [
    LIVE,
    HELD,
    { ...LIVE, authAddress: OTHER },
    { ...LIVE, balance: 0n, usdc: null, escrowLocal: null, escrowOptedIn: false },
  ]
  const plans: KillPlan[] = []
  for (const card of cards) {
    for (const tombstone of [UNSET, SET]) {
      for (const cardLeg of [true, false]) {
        const plan = planKill(snapshot(card, tombstone), { cardLeg })
        if (plan.legs.length > 0) plans.push(plan)
      }
    }
  }
  return plans
}

/** Every sweep plan the planner can emit, over the card states it reads. */
function everySweepPlan(): { card: CardSnapshot; plan: SweepPlan }[] {
  const out: { card: CardSnapshot; plan: SweepPlan }[] = []
  for (const usdc of [null, 0n, 499_818n]) {
    for (const local of [
      null,
      { algoBalance: POOL, openTickets: 0n },
      { algoBalance: POOL, openTickets: 2n },
    ]) {
      for (const extra of [0n, 200_000n]) {
        const minBalance =
          100_000n +
          (usdc === null ? 0n : 100_000n) +
          (local === null ? 0n : DEPOSIT_OPT_IN_MBR) +
          extra
        for (const authAddress of [MAIN, null, OTHER]) {
          const card: CardSnapshot = {
            ...LIVE,
            balance: minBalance + 7_000n,
            minBalance,
            usdc,
            authAddress,
            escrowOptedIn: local !== null,
            escrowLocal: local,
          }
          out.push({ card, plan: planSweep(snapshot(card)) })
        }
      }
    }
  }
  return out
}

describe('buildKillGroup, a full kill', () => {
  const plan = planKill(snapshot(LIVE), { cardLeg: true })
  const txns = kill(plan)
  const [pay, call, rekeyCard] = txns.map((t) => t.txn)

  it('is the three transactions the plan counts, in one group', () => {
    expect(txns).toHaveLength(3)
    const ids = txns.map((t) => Buffer.from(t.txn.group!).toString('hex'))
    expect(new Set(ids).size).toBe(1)
  })

  it('pays the escrow’s application address the plan’s amount from main, with the whole fee', () => {
    expect(pay.type).toBe('pay')
    expect(addr(pay.sender)).toBe(MAIN)
    expect(addr(pay.payment?.receiver)).toBe(ESCROW_ADDRESS)
    expect(pay.payment?.amount).toBe(TOMBSTONE_MBR)
    expect(pay.payment?.closeRemainderTo).toBeUndefined()
    expect(addr(pay.rekeyTo)).toBeUndefined()
    expect(txns.map((t) => t.txn.fee)).toEqual([3_000n, 0n, 0n])
    expect(signerName(txns[0].signer)).toBe('main')
  })

  it('pays whatever amount the plan carries', () => {
    const dearer = planKill({ ...snapshot(LIVE), tombstoneMbr: 23_456n }, { cardLeg: true })
    expect(kill(dearer)[0].txn.payment?.amount).toBe(23_456n)
  })

  it('calls setTombstone as the tombstone key, its box named, directly after its payment', () => {
    expect(call.type).toBe('appl')
    expect(addr(call.sender)).toBe(TOMBSTONE)
    expect(signerName(txns[1].signer)).toBe('tombstone')
    expect(call.applicationCall?.appIndex).toBe(ESCROW)
    expect(call.applicationCall?.onComplete).toBe(algosdk.OnApplicationComplete.NoOpOC)
    expect(call.applicationCall?.appArgs).toEqual([setTombstoneMethod.getSelector()])
    expect(call.applicationCall?.boxes).toEqual([
      { appIndex: 0n, name: tombstoneBoxName(TOMBSTONE_KEY) },
      ...Array.from({ length: 4 }, () => ({ appIndex: 0n, name: new Uint8Array() })),
    ])
    expect(call.fee).toBe(0n)
  })

  // The worker signs as the tombstone key only bytes identical to its own
  // rebuild: any key algosdk adds (an access list in place of `apbx`, a
  // `fee`, a note) and the call never lands.
  it('encodes the call with exactly the keys the worker’s rule rebuilds', () => {
    const decoded = algosdk.msgpackRawDecode(call.toByte()) as Record<string, unknown>
    expect(Object.keys(decoded).sort()).toEqual(
      ['apaa', 'apbx', 'apid', 'fv', 'gen', 'gh', 'grp', 'lv', 'snd', 'type'].sort(),
    )
    expect(decoded.type).toBe('appl')
    expect(decoded.fee).toBeUndefined()
    expect(decoded.al).toBeUndefined()
    // The box on the called app: index 0, which the encoding omits. The four
    // after it name nothing, so each encodes as an empty map.
    const boxes = decoded.apbx as Record<string, unknown>[]
    expect(boxes).toHaveLength(5)
    expect(Object.keys(boxes[0])).toEqual(['n'])
    expect(boxes[0].n).toEqual(tombstoneBoxName(TOMBSTONE_KEY))
    expect(boxes.slice(1).flatMap((ref) => Object.keys(ref))).toEqual([])
  })

  it('builds a call the worker’s rule accepts, and no other leg it would', () => {
    expect(ruleAllows(call)).toBe(true)
    expect(ruleAllows(pay)).toBe(false)
    expect(ruleAllows(rekeyCard)).toBe(false)
  })

  it('rekeys the card to main by its own key', () => {
    expect(rekeyCard.type).toBe('pay')
    expect(addr(rekeyCard.sender)).toBe(CARD)
    expect(addr(rekeyCard.payment?.receiver)).toBe(CARD)
    expect(rekeyCard.payment?.amount).toBe(0n)
    expect(addr(rekeyCard.rekeyTo)).toBe(MAIN)
    expect(signerName(txns[2].signer)).toBe('card')
  })

  it('is valid for ten rounds from the first, with no lease and no note', () => {
    expect(REVOKE_VALIDITY_ROUNDS).toBe(10n)
    for (const t of txns) {
      expect(t.txn.firstValid).toBe(FIRST)
      expect(t.txn.lastValid).toBe(FIRST + 10n)
      expect(t.txn.lease).toBeUndefined()
      expect(t.txn.note).toHaveLength(0)
    }
  })
})

describe('buildKillGroup, other plans', () => {
  it('writes the record alone: the payment then the call, and no card leg', () => {
    const txns = kill(planKill(snapshot(LIVE), { cardLeg: false }))
    expect(txns.map((t) => [t.txn.type, addr(t.txn.sender)])).toEqual([
      ['pay', MAIN],
      ['appl', TOMBSTONE],
    ])
    expect(addr(txns[0].txn.payment?.receiver)).toBe(ESCROW_ADDRESS)
    expect(txns.map((t) => t.txn.fee)).toEqual([2_000n, 0n])
    expect(ruleAllows(txns[1].txn)).toBe(true)
  })

  it('rescues a live card with a fee leg of main’s to itself', () => {
    const txns = kill(planKill(snapshot(LIVE, SET), { cardLeg: true }))
    expect(txns).toHaveLength(2)
    expect(addr(txns[0].txn.sender)).toBe(MAIN)
    expect(addr(txns[0].txn.payment?.receiver)).toBe(MAIN)
    expect(txns[0].txn.payment?.amount).toBe(0n)
    expect(txns[0].txn.fee).toBe(2_000n)
    expect(addr(txns[1].txn.sender)).toBe(CARD)
    expect(addr(txns[1].txn.rekeyTo)).toBe(MAIN)
    expect(txns.some((t) => t.txn.type === 'appl')).toBe(false)
  })

  it('refuses an empty plan, and one with no leg of main’s first', () => {
    expect(() =>
      buildKillGroup({ legs: [], transactions: 0, fee: 0n, algoFromMain: 0n }, killCtx),
    ).toThrow('nothing to revoke')
    expect(() =>
      buildKillGroup(
        { legs: [{ kind: 'set-tombstone' }], transactions: 1, fee: 1_000n, algoFromMain: 1_000n },
        killCtx,
      ),
    ).toThrow('no leg to carry the fee')
  })

  // The call reads the transaction before it as its payment; anything else
  // there and the contract refuses the group, or reads the wrong one.
  it.each<[string, KillPlan['legs']]>([
    ['a payment with no call', [{ kind: 'pay-tombstone', amount: TOMBSTONE_MBR }]],
    [
      'a payment followed by the card',
      [{ kind: 'pay-tombstone', amount: TOMBSTONE_MBR }, { kind: 'rekey-card' }],
    ],
    ['a call after main’s fee leg', [{ kind: 'main-fee' }, { kind: 'set-tombstone' }]],
    [
      'a call after the card',
      [{ kind: 'main-fee' }, { kind: 'rekey-card' }, { kind: 'set-tombstone' }],
    ],
    [
      'a second call',
      [
        { kind: 'pay-tombstone', amount: TOMBSTONE_MBR },
        { kind: 'set-tombstone' },
        { kind: 'set-tombstone' },
      ],
    ],
  ])('refuses %s', (_name, legs) => {
    const plan: KillPlan = {
      legs,
      transactions: legs.length,
      fee: BigInt(legs.length) * 1_000n,
      algoFromMain: 0n,
    }
    expect(() => buildKillGroup(plan, killCtx)).toThrow(/tombstone/)
  })
})

describe('buildSweepGroup', () => {
  it('closes the pool, the holding and the account to main, every card leg signed by main', () => {
    const plan = planSweep(snapshot(HELD))
    const txns = sweep(plan)
    const [fee, close, usdc, algo] = txns.map((t) => t.txn)
    expect(txns).toHaveLength(4)
    expect(txns.map((t) => signerName(t.signer))).toEqual(['main', 'main', 'main', 'main'])
    expect(txns.map((t) => t.txn.fee)).toEqual([5_000n, 0n, 0n, 0n])

    expect(addr(fee.sender)).toBe(MAIN)
    expect(addr(fee.payment?.receiver)).toBe(MAIN)
    expect(fee.payment?.amount).toBe(0n)

    expect(close.type).toBe('appl')
    expect(addr(close.sender)).toBe(CARD)
    expect(close.applicationCall?.appIndex).toBe(ESCROW)
    expect(close.applicationCall?.onComplete).toBe(algosdk.OnApplicationComplete.CloseOutOC)
    expect(close.applicationCall?.appArgs).toEqual([closeDepositMethod.getSelector()])
    // closeDeposit names no box, and algod refuses a call whose references
    // don't cover the escrow's program size.
    expect(close.applicationCall?.boxes).toEqual(
      Array.from({ length: 5 }, () => ({ appIndex: 0n, name: new Uint8Array() })),
    )

    expect(usdc.type).toBe('axfer')
    expect(addr(usdc.sender)).toBe(CARD)
    expect(addr(usdc.assetTransfer?.receiver)).toBe(MAIN)
    expect(addr(usdc.assetTransfer?.closeRemainderTo)).toBe(MAIN)
    expect(usdc.assetTransfer?.amount).toBe(0n)
    expect(usdc.assetTransfer?.assetIndex).toBe(USDC)

    expect(algo.type).toBe('pay')
    expect(addr(algo.sender)).toBe(CARD)
    expect(addr(algo.payment?.receiver)).toBe(MAIN)
    expect(addr(algo.payment?.closeRemainderTo)).toBe(MAIN)
    expect(algo.payment?.amount).toBe(0n)

    for (const t of txns) {
      expect(t.txn.lastValid).toBe(FIRST + REVOKE_VALIDITY_ROUNDS)
      expect(addr(t.txn.rekeyTo)).toBeUndefined()
    }
  })

  it('sends a plain USDC transfer with a ticket open', () => {
    const plan = planSweep(
      snapshot({ ...HELD, escrowLocal: { algoBalance: POOL, openTickets: 1n } }),
    )
    const [, send] = sweep(plan).map((t) => t.txn)
    expect(send.type).toBe('axfer')
    // main→main would be a valid transfer too, and the card's USDC would
    // silently stay where it is.
    expect(addr(send.sender)).toBe(CARD)
    expect(send.assetTransfer?.amount).toBe(499_818n)
    expect(addr(send.assetTransfer?.receiver)).toBe(MAIN)
    expect(send.assetTransfer?.closeRemainderTo).toBeUndefined()
  })

  it('sends a plain ALGO payment of what the card can spare', () => {
    const card = { ...HELD, balance: 771_000n, minBalance: 671_000n }
    const txns = sweep(planSweep(snapshot(card)))
    const algo = txns.at(-1)!.txn
    expect(addr(algo.sender)).toBe(CARD)
    expect(algo.payment?.amount).toBe(771_000n + POOL - 300_000n)
    expect(algo.payment?.closeRemainderTo).toBeUndefined()
  })

  // The card is rekeyed to main by now: algod checks the signed transaction
  // names main as its signer.
  it('signs each card leg as main, naming main as the signer', async () => {
    const sign = async () => new Uint8Array(64)
    const atc = buildSweepGroup(planSweep(snapshot(HELD)), {
      ...sweepCtx,
      mainSigner: makeAccountTransactionSigner({ sign }, MAIN),
    })
    const signed = (await atc.gatherSignatures()).map((b) => algosdk.decodeSignedTransaction(b))
    expect(signed.map((s) => addr(s.sgnr))).toEqual([undefined, MAIN, MAIN, MAIN])
  })

  it('refuses an empty plan', () => {
    expect(() => buildSweepGroup(planSweep(snapshot(LIVE)), sweepCtx)).toThrow('nothing to sweep')
  })

  // The fee rides main's leg: on a card leg it would come out of what the
  // sweep is meant to bring back, or leave the card short of its minimum.
  it('refuses a plan whose first leg is not main’s fee leg', () => {
    const plan = planSweep(snapshot(HELD))
    expect(() => buildSweepGroup({ ...plan, legs: plan.legs.slice(1) }, sweepCtx)).toThrow(
      'no leg to carry the fee',
    )
  })
})

describe('kill groups, every plan', () => {
  const plans = everyKillPlan()

  it('covers each shape the planner emits', () => {
    const shapes = new Set(plans.map((p) => p.legs.map((l) => l.kind).join(',')))
    expect([...shapes].sort()).toEqual([
      'main-fee,rekey-card',
      'pay-tombstone,set-tombstone',
      'pay-tombstone,set-tombstone,rekey-card',
    ])
  })

  // So no two kill groups can both land: the contract refuses a second
  // setTombstone (`tombstone exists`), and whichever rekey lands first takes
  // the authority the other's signature relies on.
  it('holds a setTombstone or a rekey whose signer the group itself de-authorises', () => {
    for (const plan of plans) {
      const txns = kill(plan)
      const once = txns.filter(({ txn, signer }) => {
        const sender = addr(txn.sender)
        if (txn.type === 'appl') return sender === TOMBSTONE && ruleAllows(txn)
        return addr(txn.rekeyTo) === MAIN && sender === CARD && signerName(signer) === 'card'
      })
      expect(once.length).toBeGreaterThan(0)
    }
  })

  it('pays only the escrow the plan’s amount, main to itself, and the card to itself', () => {
    for (const plan of plans) {
      const head = plan.legs[0]
      for (const { txn } of kill(plan)) {
        if (txn.type === 'appl') continue
        expect(txn.type).toBe('pay')
        expect(txn.payment?.closeRemainderTo).toBeUndefined()
        const sender = addr(txn.sender)
        const receiver = addr(txn.payment?.receiver)
        if (sender === MAIN) {
          expect(addr(txn.rekeyTo)).toBeUndefined()
          if (receiver === ESCROW_ADDRESS) {
            expect(head.kind).toBe('pay-tombstone')
            expect(txn.payment?.amount).toBe(head.kind === 'pay-tombstone' ? head.amount : -1n)
          } else {
            expect(receiver).toBe(MAIN)
            expect(txn.payment?.amount).toBe(0n)
          }
        } else {
          expect(sender).toBe(CARD)
          expect(receiver).toBe(CARD)
          expect(txn.payment?.amount).toBe(0n)
          expect(addr(txn.rekeyTo)).toBe(MAIN)
        }
      }
    }
  })

  it('has the tombstone key send only its setTombstone, once, right after its payment', () => {
    for (const plan of plans) {
      const txns = kill(plan)
      const fromTombstone = txns
        .map((t, i) => ({ ...t, i }))
        .filter(({ txn }) => addr(txn.sender) === TOMBSTONE)
      expect(fromTombstone.length).toBeLessThanOrEqual(1)
      for (const { txn, signer, i } of fromTombstone) {
        expect(ruleAllows(txn)).toBe(true)
        expect(signerName(signer)).toBe('tombstone')
        const before = txns[i - 1].txn
        expect(addr(before.sender)).toBe(MAIN)
        expect(addr(before.payment?.receiver)).toBe(ESCROW_ADDRESS)
      }
    }
  })

  // A payment main could also send to itself is still a valid transaction
  // sent from the wrong account: it just does nothing.
  it('sends each leg from the account its kind names', () => {
    const from = {
      'pay-tombstone': MAIN,
      'set-tombstone': TOMBSTONE,
      'main-fee': MAIN,
      'rekey-card': CARD,
    } as const
    for (const plan of plans) {
      const txns = kill(plan)
      expect(txns).toHaveLength(plan.legs.length)
      plan.legs.forEach((leg, i) => expect(addr(txns[i].txn.sender)).toBe(from[leg.kind]))
    }
  })

  it('puts the whole fee on main’s first leg', () => {
    for (const plan of plans) {
      const txns = kill(plan)
      expect(addr(txns[0].txn.sender)).toBe(MAIN)
      expect(txns.map((t) => t.txn.fee)).toEqual([plan.fee, ...txns.slice(1).map(() => 0n)])
    }
  })
})

describe('sweep groups, every plan', () => {
  const cases = everySweepPlan()

  it('plans a sweep only for a card held by main', () => {
    for (const { card, plan } of cases) {
      if (card.authAddress !== MAIN) expect(plan.legs).toEqual([])
    }
    expect(cases.some(({ plan }) => plan.legs.length > 0)).toBe(true)
  })

  it('sends and closes everything to main, and nothing to anyone else', () => {
    for (const { plan } of cases) {
      if (plan.legs.length === 0) continue
      for (const { txn, signer } of sweep(plan)) {
        expect(signerName(signer)).toBe('main')
        expect(addr(txn.rekeyTo)).toBeUndefined()
        if (txn.type === 'pay') {
          expect(addr(txn.payment?.receiver)).toBe(MAIN)
          expect([undefined, MAIN]).toContain(addr(txn.payment?.closeRemainderTo))
        } else if (txn.type === 'axfer') {
          expect(addr(txn.assetTransfer?.receiver)).toBe(MAIN)
          expect([undefined, MAIN]).toContain(addr(txn.assetTransfer?.closeRemainderTo))
          expect(txn.assetTransfer?.assetIndex).toBe(USDC)
        } else {
          expect(txn.type).toBe('appl')
          expect(txn.applicationCall?.onComplete).toBe(algosdk.OnApplicationComplete.CloseOutOC)
        }
      }
    }
  })

  // A card leg sent from main is a valid main→main transfer: the group lands
  // and the card's funds never come back.
  it('sends every leg but main’s fee leg from the card', () => {
    const kinds = new Set<string>()
    for (const { plan } of cases) {
      if (plan.legs.length === 0) continue
      const txns = sweep(plan)
      expect(txns).toHaveLength(plan.legs.length)
      plan.legs.forEach((leg, i) => {
        kinds.add(leg.kind)
        expect(addr(txns[i].txn.sender)).toBe(leg.kind === 'main-fee' ? MAIN : CARD)
      })
    }
    expect([...kinds].sort()).toEqual([
      'close-algo',
      'close-deposit',
      'close-usdc',
      'main-fee',
      'send-algo',
      'send-usdc',
    ])
  })

  it('with a ticket open, never closes the pool or the holding, and moves no ALGO', () => {
    for (const { card, plan } of cases) {
      if ((card.escrowLocal?.openTickets ?? 0n) === 0n || plan.legs.length === 0) continue
      for (const { txn } of sweep(plan)) {
        expect(txn.type).not.toBe('appl')
        expect(txn.assetTransfer?.closeRemainderTo).toBeUndefined()
        if (txn.type === 'pay') expect(addr(txn.sender)).toBe(MAIN)
      }
    }
  })
})
