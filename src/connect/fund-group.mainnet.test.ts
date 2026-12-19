// @vitest-environment node
/**
 * Simulates the card fund group against live mainnet state: no signatures,
 * nothing sent, nothing spent. It is the one check, short of a real approval,
 * that the ledger and the escrow contract accept the group this code builds:
 * the minimum-balance order of the legs, fee-free legs from an account the
 * group itself creates, the lease, a sealed note on either leg that can carry
 * it, and `depositMbr` taking the card's own payment as its opt-in deposit.
 *
 * Gated, since it needs the network:
 *
 *   RUN_MAINNET_FUND_SIMULATE=1 pnpm vitest run src/connect/fund-group.mainnet
 *
 * Optional: SIM_MAIN_ADDRESS, an account holding about 1.5 ALGO and some USDC
 * to stand in for the user's. Unset, the escrow app's own account stands in;
 * with empty signatures algod does not ask who could really sign.
 */
import { escrowMethod, planMbrDeposit, withReadBudget } from '@txnlab/zerosignal'
import { APP_SPEC } from '@txnlab/zerosignal/escrow-client'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { buildFundGroup, type FundGroupContext } from './fund-group'
import { CARD_FEE_FLOAT_MICROALGOS, planCardFunding, type CardFundingPlan } from './fund-plan'

const GATE = process.env.RUN_MAINNET_FUND_SIMULATE === '1'

const ALGOD = 'https://mainnet-api.4160.nodely.dev'
const ESCROW = 3628061142n
const USDC = 31566704n
const APP_ADDRESS = algosdk.getApplicationAddress(ESCROW).toString()

const algod = new algosdk.Algodv2('', ALGOD, '')
const noSigner: algosdk.TransactionSigner = async () => []
// A sealed origin is always this long (fund-note.test.ts pins it); what the
// ledger judges is the size, not the bytes.
const NOTE = crypto.getRandomValues(new Uint8Array(574))

async function readonlyUint(name: string): Promise<bigint> {
  const atc = new algosdk.AtomicTransactionComposer()
  const params = await algod.getTransactionParams().do()
  atc.addMethodCall({
    appID: ESCROW,
    method: new algosdk.ABIMethod(
      APP_SPEC.methods.find((m) => m.name === name) as algosdk.ABIMethodParams,
    ),
    methodArgs: [],
    sender: APP_ADDRESS,
    signer: algosdk.makeEmptyTransactionSigner(),
    suggestedParams: params,
    boxes: withReadBudget(),
  })
  const result = await atc.simulate(
    algod,
    new algosdk.modelsv2.SimulateRequest({ txnGroups: [], allowEmptySignatures: true }),
  )
  return result.methodResults[0].returnValue as bigint
}

async function simulate(plan: CardFundingPlan, main: string, card: string) {
  const ctx: FundGroupContext = {
    main,
    card,
    usdcAssetId: USDC,
    escrowAppId: ESCROW,
    params: await algod.getTransactionParams().do(),
    mainSigner: noSigner,
    cardSigner: noSigner,
    note: NOTE,
  }
  const txns = buildFundGroup(plan, ctx)
    .buildGroup()
    .map((t) => t.txn)
  return simulateTxns(txns)
}

/**
 * `rekeyed` names an account whose key is another's: with empty signatures
 * algod still checks that the authorizer named is the account's auth address.
 */
async function simulateTxns(
  txns: algosdk.Transaction[],
  rekeyed?: { account: string; authAddr: algosdk.Address },
): Promise<string | undefined> {
  const signer = (txn: algosdk.Transaction) =>
    rekeyed && txn.sender.toString() === rekeyed.account ? rekeyed.authAddr : undefined
  const response = await algod
    .simulateTransactions(
      new algosdk.modelsv2.SimulateRequest({
        txnGroups: [
          new algosdk.modelsv2.SimulateRequestTransactionGroup({
            txns: txns.map((txn) => new algosdk.SignedTransaction({ txn, sgnr: signer(txn) })),
          }),
        ],
        allowEmptySignatures: true,
      }),
    )
    .do()
  return response.txnGroups[0].failureMessage
}

describe.skipIf(!GATE)('card fund group, simulated on mainnet', () => {
  const main = process.env.SIM_MAIN_ADDRESS ?? APP_ADDRESS
  const card = algosdk.generateAccount().addr.toString()

  async function newCardPlan(targetUsdc: bigint): Promise<CardFundingPlan> {
    const [ticketMbr, quotaDue, info] = await Promise.all([
      readonlyUint('mbrForTicket'),
      readonlyUint('mbrForFreeQuota'),
      algod.accountInformation(card).do(),
    ])
    expect(info.amount).toBe(0n)
    return planCardFunding({
      card: { balance: info.amount, minBalance: info.minBalance, usdc: null, escrowOptedIn: false },
      deposit: { algoBalance: 0n, openTickets: 0n },
      ticketMbr,
      quotaDue,
      minFee: 1_000n,
      targetUsdc,
    })
  }

  async function affordableUsdc(): Promise<bigint> {
    const info = await algod.accountInformation(main).do()
    const held = info.assets?.find((a) => a.assetId === USDC)?.amount ?? 0n
    return held < 250_000n ? held : 250_000n
  }

  it('the contract’s figures are the ones the planner’s tests assume', async () => {
    expect(await readonlyUint('mbrForTicket')).toBe(115_300n)
    expect(await readonlyUint('mbrForFreeQuota')).toBe(22_500n)
    expect(escrowMethod('depositMbr').getSignature()).toBe('depositMbr(pay)void')
    // What planCardFunding asks the SDK for, for a card with no pool.
    expect(
      planMbrDeposit({
        slots: 4n,
        ticketMbr: 115_300n,
        quotaDue: 22_500n,
        deposit: { algoBalance: 0n, openTickets: 0n },
        optedIn: false,
        spendable: 1n << 62n,
        minFee: 1_000n,
      }).amount,
    ).toBe(483_700n)
  }, 30_000)

  it('accepts the whole group for a card that does not exist yet', async () => {
    const plan = await newCardPlan(await affordableUsdc())
    expect(plan.legs.map((l) => l.kind).slice(0, 3)).toEqual([
      'pay-card',
      'usdc-opt-in',
      'pool-deposit',
    ])
    expect(await simulate(plan, main, card)).toBeUndefined()
  }, 30_000)

  // The other leg the note rides: main's USDC transfer, when the card needs no
  // ALGO. The planner reads a top-up only from a card that is set up, which a
  // simulation cannot make, so the plan is the top-up's shape built by hand,
  // and USDC's creator stands in for a card that exists and holds USDC.
  it('accepts a top-up group, its note on the USDC transfer', async () => {
    const standInCard = (await algod.getAssetByID(USDC).do()).params!.creator
    const standIn = await algod.accountInformation(standInCard).do()
    const amount = await affordableUsdc()
    const plan: CardFundingPlan = {
      legs: [{ kind: 'send-usdc', amount }, { kind: 'card-proof' }],
      transactions: 2,
      fee: 2_000n,
      algoFromMain: 2_000n,
      usdcFromMain: amount,
    }
    const txns = buildFundGroup(plan, {
      main,
      card: standInCard,
      usdcAssetId: USDC,
      escrowAppId: ESCROW,
      params: await algod.getTransactionParams().do(),
      mainSigner: noSigner,
      cardSigner: noSigner,
      note: NOTE,
    })
      .buildGroup()
      .map((t) => t.txn)
    expect(txns.map((t) => t.type)).toEqual(['axfer', 'pay'])
    expect(txns[0].note).toEqual(NOTE)
    expect(txns[0].lease).toBeDefined()
    const rekeyed = standIn.authAddr
      ? { account: standInCard, authAddr: standIn.authAddr }
      : undefined
    expect(await simulateTxns(txns, rekeyed)).toBeUndefined()
  }, 30_000)

  // If these passed too, the run above would prove nothing.
  it('rejects the same group when the card would end one microalgo under its minimum', async () => {
    const plan = await newCardPlan(0n)
    const short: CardFundingPlan = {
      ...plan,
      legs: plan.legs.map((leg) =>
        // The fee float is slack above the minimum; one more is not.
        leg.kind === 'pay-card'
          ? { ...leg, amount: leg.amount - CARD_FEE_FLOAT_MICROALGOS - 1n }
          : leg,
      ),
    }
    expect(await simulate(short, main, card)).toMatch(/balance 470999 below min 471000/)
  }, 30_000)

  it('rejects a pool deposit the card did not send itself', async () => {
    const plan = await newCardPlan(0n)
    const params = await algod.getTransactionParams().do()
    const txns = buildFundGroup(plan, {
      main,
      card,
      usdcAssetId: USDC,
      escrowAppId: ESCROW,
      params,
      mainSigner: noSigner,
      cardSigner: noSigner,
      note: NOTE,
    })
      .buildGroup()
      .map((t) => t.txn)
    // The same group with the pool payment sent by the user's account.
    const forged = txns.map((txn) => {
      const isPoolPayment = txn.type === 'pay' && txn.payment?.receiver.toString() === APP_ADDRESS
      const raw = { ...txn, group: undefined } as unknown as algosdk.Transaction
      if (!isPoolPayment) return Object.assign(Object.create(Object.getPrototypeOf(txn)), raw)
      return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: main,
        receiver: APP_ADDRESS,
        amount: txn.payment!.amount,
        suggestedParams: { ...params, flatFee: true, fee: 0n, lastValid: txn.lastValid },
      })
    })
    // The contract's `payment.sender === Txn.sender`.
    expect(await simulateTxns(algosdk.assignGroupID(forged))).toMatch(
      /assert failed.*txn Sender; ==; assert/,
    )
  }, 30_000)
})
