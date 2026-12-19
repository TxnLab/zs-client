// @vitest-environment node
/**
 * Simulates the revoke's kill and sweep groups against live mainnet state:
 * empty signatures, nothing sent, nothing spent. The real planners and
 * builders, from the real reads (the tombstone's through the escrow's own
 * `hasTombstone` and `mbrForTombstone`), against a live card on mainnet. It is
 * the check, short of a real revoke, that the ledger and the escrow contract
 * take the groups this code builds:
 *
 * - a fee-free `setTombstone` call from a tombstone key that does not exist on
 *   chain (a fresh key per case: it holds nothing and never will), the whole
 *   group's fee carried by main's first leg;
 * - its payment directly before it, as the call's ABI transaction argument,
 *   and the contract taking exactly the MBR the read named and nothing else;
 * - fee-free legs from accounts the group itself empties, closeDeposit's inner
 *   payment paid for by the outer fee, and the order a card can close in.
 *
 * Gated, since it needs the network:
 *
 *   RUN_MAINNET_REVOKE_SIMULATE=1 pnpm vitest run src/connect/revoke-group.mainnet
 *
 * SIM_CARD_ADDRESS and SIM_MAIN_ADDRESS name a live card opted into the
 * escrow and USDC, and the account that funded it. Both are required, and
 * there is no default: an account named here would tie a person's wallet to
 * this repository. The cases that need the card to be live are skipped
 * unless SIM_CARD_LIVE=1: a card switched off since would read as a
 * regression. With empty signatures algod checks no key, so the sweep is simulated
 * as if the card were already rekeyed to main; what it does check is that
 * each transaction's authorizer is the sender's auth-addr, which for an
 * unsigned leg is the sender itself.
 */
import { APP_SPEC } from '@txnlab/zerosignal/escrow-client'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { classifyCard } from './card-state'
import {
  checkedMinFee,
  readAccount,
  readCheckedParams,
  readTombstones,
  type CardSnapshot,
  type TombstoneReadContext,
} from './chain'
import { buildKillGroup, buildSweepGroup } from './revoke-group'
import { planKill, planSweep, type RevokeSnapshot, type SweepPlan } from './revoke-plan'

const GATE = process.env.RUN_MAINNET_REVOKE_SIMULATE === '1'

const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const ESCROW = 3628061142n
const USDC = 31566704n
const CARD = process.env.SIM_CARD_ADDRESS ?? ''
const MAIN = process.env.SIM_MAIN_ADDRESS ?? ''
const TIMEOUT_MS = 20_000

const algod = new algosdk.Algodv2('', ALGOD, '')
const noSigner: algosdk.TransactionSigner = async () => []

// Looked up when a case runs, not at load: the file is collected ungated too,
// and an SDK whose ARC-56 predates the tombstone must not fail every run.
function method(name: string): algosdk.ABIMethod {
  const m = APP_SPEC.methods.find((spec) => spec.name === name)
  if (m === undefined) {
    throw new Error(`the pinned SDK's escrow ARC-56 has no ${name}: bump @txnlab/zerosignal`)
  }
  return new algosdk.ABIMethod(m as algosdk.ABIMethodParams)
}

async function read(tombstone: string): Promise<RevokeSnapshot> {
  const ids = { usdcAssetId: USDC, escrowAppId: ESCROW }
  const params = await readCheckedParams('mainnet', TIMEOUT_MS, algod)
  const ctx: TombstoneReadContext = {
    escrowAppId: ESCROW,
    params,
  }
  const [main, card, tombstones] = await Promise.all([
    readAccount(MAIN, ids, TIMEOUT_MS, algod),
    readAccount(CARD, ids, TIMEOUT_MS, algod),
    readTombstones([tombstone], ctx, TIMEOUT_MS, algod),
  ])
  return {
    network: 'mainnet',
    main,
    card,
    cardClass: classifyCard(card, MAIN),
    tombstone: { address: tombstone, revoked: tombstones.revoked[0], round: tombstones.round },
    tombstoneMbr: tombstones.mbr,
    minFee: checkedMinFee(params),
  }
}

async function simulate(txns: algosdk.Transaction[]): Promise<string | undefined> {
  const response = await algod
    .simulateTransactions(
      new algosdk.modelsv2.SimulateRequest({
        txnGroups: [
          new algosdk.modelsv2.SimulateRequestTransactionGroup({
            txns: txns.map((txn) => new algosdk.SignedTransaction({ txn })),
          }),
        ],
        allowEmptySignatures: true,
      }),
    )
    .do()
  return response.txnGroups[0].failureMessage
}

async function killTxns(s: RevokeSnapshot, cardLeg: boolean): Promise<algosdk.Transaction[]> {
  const plan = planKill(s, { cardLeg })
  return buildKillGroup(plan, {
    main: MAIN,
    tombstone: s.tombstone.address,
    card: CARD,
    escrowAppId: ESCROW,
    params: await algod.getTransactionParams().do(),
    mainSigner: noSigner,
    tombstoneSigner: noSigner,
    cardSigner: noSigner,
  })
    .buildGroup()
    .map((t) => t.txn)
}

async function sweepTxns(plan: SweepPlan): Promise<algosdk.Transaction[]> {
  return buildSweepGroup(plan, {
    main: MAIN,
    card: CARD,
    usdcAssetId: USDC,
    escrowAppId: ESCROW,
    params: await algod.getTransactionParams().do(),
    mainSigner: noSigner,
  })
    .buildGroup()
    .map((t) => t.txn)
}

/** The card as it would read once the kill has landed: rekeyed to main. */
function killed(s: RevokeSnapshot, over: Partial<CardSnapshot> = {}): RevokeSnapshot {
  const card = { ...s.card, authAddress: MAIN, ...over }
  return { ...s, card, cardClass: classifyCard(card, MAIN) }
}

describe.skipIf(!GATE || !CARD || !MAIN)('revoke groups, simulated on mainnet', () => {
  const withCard = it.skipIf(process.env.SIM_CARD_LIVE !== '1')

  // A key no one has ever used: its account does not exist on chain.
  const freshTombstone = () => algosdk.generateAccount().addr.toString()

  withCard(
    'reads the card as the live, idle card the cases need, and a fresh tombstone as unset',
    async () => {
      const tombstone = freshTombstone()
      const s = await read(tombstone)
      console.info('card', s.card, 'main', { balance: s.main.balance, usdc: s.main.usdc })
      expect(s.cardClass).toBe('live')
      expect(s.card.escrowLocal?.openTickets).toBe(0n)
      expect(s.card.usdc).not.toBeNull()
      expect(s.main.usdc).not.toBeNull()
      expect(s.tombstone).toMatchObject({ address: tombstone, revoked: false })
      // 2,500 + 33 × 400: a 33-byte name and an empty value.
      expect(s.tombstoneMbr).toBe(15_700n)
      expect(method('closeDeposit').getSignature()).toBe('closeDeposit()void')
      // The worker's rule pins this selector as a literal (./tombstone-rule).
      expect(Buffer.from(method('setTombstone').getSelector()).toString('hex')).toBe('894d750c')
      const account = await algod.accountInformation(tombstone).do()
      expect(account.amount).toBe(0n)
    },
    30_000,
  )

  withCard(
    'accepts the full kill: the payment, setTombstone from an unfunded key, the card’s rekey',
    async () => {
      const s = await read(freshTombstone())
      const txns = await killTxns(s, true)
      expect(txns).toHaveLength(3)
      expect(txns.map((t) => t.fee)).toEqual([3n * s.minFee, 0n, 0n])
      expect(await simulate(txns)).toBeUndefined()
    },
    30_000,
  )

  it('accepts the tombstone-only kill', async () => {
    const s = await read(freshTombstone())
    const txns = await killTxns(s, false)
    expect(txns).toHaveLength(2)
    expect(await simulate(txns)).toBeUndefined()
  }, 30_000)

  // If these passed too, the two above would prove nothing about the amount.
  it.each([
    ['one µALGO short', -1n],
    ['one µALGO over', 1n],
  ])(
    'rejects a payment %s of the MBR the read named',
    async (_name, delta) => {
      const s = await read(freshTombstone())
      const txns = await killTxns({ ...s, tombstoneMbr: s.tombstoneMbr + delta }, false)
      const failure = await simulate(txns)
      console.info(`payment ${delta}:`, failure)
      expect(failure).toMatch(/logic eval error/)
    },
    30_000,
  )

  // If this passed too, the full kill would prove nothing about the order.
  withCard(
    'rejects the call with the card’s rekey between it and its payment',
    async () => {
      const s = await read(freshTombstone())
      const [pay, call, rekey] = await killTxns(s, true)
      const reordered = algosdk.assignGroupID([ungrouped(pay), ungrouped(rekey), ungrouped(call)])
      const failure = await simulate(reordered)
      console.info('payment not directly before the call:', failure)
      expect(failure).toBeDefined()
    },
    30_000,
  )

  withCard(
    'accepts the full sweep of the card, as if the kill had landed',
    async () => {
      const s = killed(await read(freshTombstone()))
      const plan = planSweep(s)
      expect(plan.legs.map((l) => l.kind)).toEqual([
        'main-fee',
        'close-deposit',
        'close-usdc',
        'close-algo',
      ])
      console.info('sweep brings back', { usdc: plan.usdc, algo: plan.algo, fee: plan.fee })
      expect(await simulate(await sweepTxns(plan))).toBeUndefined()
    },
    30_000,
  )

  withCard(
    'rejects the same sweep with one fee fewer: the inner payment needs its fee',
    async () => {
      const s = killed(await read(freshTombstone()))
      const plan = planSweep(s)
      const failure = await simulate(await sweepTxns({ ...plan, fee: plan.fee - s.minFee }))
      console.info('one fee short:', failure)
      expect(failure).toMatch(/fee .* too small .* for 1 inner transactions/)
    },
    30_000,
  )

  withCard(
    'rejects the ALGO close placed before closeDeposit',
    async () => {
      const s = killed(await read(freshTombstone()))
      const plan = planSweep(s)
      const [fee, close, usdc, algo] = plan.legs
      const failure = await simulate(await sweepTxns({ ...plan, legs: [fee, algo, close, usdc] }))
      console.info('ALGO closed first:', failure)
      expect(failure).toMatch(/cannot close: min balance 471000 exceeds base 100000/)
    },
    30_000,
  )

  withCard(
    'accepts the sweep with a ticket open: USDC only',
    async () => {
      const live = await read(freshTombstone())
      const s = killed(live, {
        escrowLocal: { algoBalance: live.card.escrowLocal!.algoBalance, openTickets: 1n },
      })
      const plan = planSweep(s)
      expect(plan.legs.map((l) => l.kind)).toEqual(['main-fee', 'send-usdc'])
      expect(await simulate(await sweepTxns(plan))).toBeUndefined()
    },
    30_000,
  )
})

// A transaction as built, without its group id, to be regrouped in another order.
function ungrouped(txn: algosdk.Transaction): algosdk.Transaction {
  const copy = algosdk.decodeUnsignedTransaction(algosdk.encodeUnsignedTransaction(txn))
  copy.group = undefined
  return copy
}
