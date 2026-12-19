/**
 * Turns a card funding plan (./fund-plan) into the atomic group that carries
 * it out.
 */
import { addDepositMbr } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { MAX_ALGORAND_NOTE_BYTES } from './fund-note'
import { fundLease, legSender, type CardFundingPlan } from './fund-plan'
import { groupSendDeps, sendAndConfirm } from './send-group'

/**
 * Rounds the group stays valid for. Short on purpose: once they have passed,
 * a group that did not confirm never will, so a failure can be reported as one
 * and a retry cannot meet the first attempt landing late.
 */
export const FUND_VALIDITY_ROUNDS = 10n

export interface FundGroupContext {
  main: string
  card: string
  usdcAssetId: bigint
  escrowAppId: bigint
  /** algod's suggested params, for the first round and the genesis. */
  params: algosdk.SuggestedParams
  mainSigner: algosdk.TransactionSigner
  cardSigner: algosdk.TransactionSigner
  /** The sealed origin (./fund-note), for the leg that carries the lease. */
  note: Uint8Array
}

export function buildFundGroup(
  plan: CardFundingPlan,
  ctx: FundGroupContext,
): algosdk.AtomicTransactionComposer {
  if (plan.legs.length === 0) throw new Error('connect: nothing to fund')
  if (ctx.note.length === 0 || ctx.note.length > MAX_ALGORAND_NOTE_BYTES) {
    throw new Error(`connect: fund note is ${ctx.note.length} bytes`)
  }
  const firstValid = BigInt(ctx.params.firstValid)
  const base = { ...ctx.params, firstValid, lastValid: firstValid + FUND_VALIDITY_ROUNDS }
  const free: algosdk.SuggestedParams = { ...base, flatFee: true, fee: 0n }
  const paying: algosdk.SuggestedParams = { ...base, flatFee: true, fee: plan.fee }
  const lease = fundLease(algosdk.decodeAddress(ctx.card).publicKey)

  const atc = new algosdk.AtomicTransactionComposer()
  // Main pays the whole group's fee on its first leg, which also carries the
  // lease and the note; the planner puts a leg of main's in every group. That
  // leg is always main to the card, so the note sits on a transaction naming
  // both accounts its AAD and its key belong to.
  const feeLeg = plan.legs.findIndex((leg) => legSender(leg) === 'main')
  plan.legs.forEach((leg, index) => {
    const carrier = index === feeLeg
    const suggestedParams = carrier ? paying : free
    switch (leg.kind) {
      case 'pay-card':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.main,
            receiver: ctx.card,
            amount: leg.amount,
            suggestedParams,
            ...(carrier ? { lease, note: ctx.note } : {}),
          }),
          signer: ctx.mainSigner,
        })
        break
      case 'usdc-opt-in':
        atc.addTransaction({
          txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.card,
            assetIndex: ctx.usdcAssetId,
            amount: 0n,
            suggestedParams,
          }),
          signer: ctx.cardSigner,
        })
        break
      case 'pool-deposit':
        // The contract takes the pool's payment only from the card itself.
        addDepositMbr(atc, {
          appId: ctx.escrowAppId,
          sender: ctx.card,
          signer: ctx.cardSigner,
          suggestedParams,
          payment: {
            sender: ctx.card,
            signer: ctx.cardSigner,
            amount: leg.amount,
            suggestedParams,
          },
          optIn: leg.optIn,
        })
        break
      case 'send-usdc':
        atc.addTransaction({
          txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
            sender: ctx.main,
            receiver: ctx.card,
            assetIndex: ctx.usdcAssetId,
            amount: leg.amount,
            suggestedParams,
            ...(carrier ? { lease, note: ctx.note } : {}),
          }),
          signer: ctx.mainSigner,
        })
        break
      case 'card-proof':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.card,
            amount: 0n,
            suggestedParams,
          }),
          signer: ctx.cardSigner,
        })
        break
    }
  })
  return atc
}

/**
 * Signs and sends the group, then tells its three outcomes apart
 * (./send-group): it landed, it never can (GroupNotSentError,
 * GroupRejectedError, GroupExpiredError), or nothing read decides it
 * (GroupUndecidedError). Only the last can still have paid the card.
 * `algod` must send each request once (getAlgodClientNoRetry): a refusal is
 * then the answer to the only attempt.
 */
export async function executeFundGroup(
  group: algosdk.AtomicTransactionComposer,
  algod: algosdk.Algodv2,
  network: Network,
): Promise<{ confirmedRound: bigint; txIds: string[] }> {
  return sendAndConfirm(group, groupSendDeps(network, algod))
}
