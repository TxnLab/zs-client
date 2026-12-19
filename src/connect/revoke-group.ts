/**
 * Turns a revoke's kill and sweep plans (./revoke-plan) into the atomic
 * groups that carry them out.
 *
 * No receiver or close-to is a value a leg carries: each is `ctx.main`, the
 * user's account, or the sender itself on a zero payment that only rekeys or
 * carries the fee. The one exception is the record's payment, to the escrow's
 * application address, of exactly the tombstone's MBR, as `setTombstone`
 * requires. It never comes back by design: nothing in the contract deletes a
 * tombstone.
 */
import { addCloseDeposit, addSetTombstone } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import { GROUP_WATCH_MAX_WINDOW_ROUNDS } from './group-watch'
import { killLegSender, type KillPlan, type SweepPlan } from './revoke-plan'

/**
 * Rounds a revoke group stays valid for: as wide as the group watch waits out
 * (./group-watch), and no wider, so once they have passed one that did not
 * confirm never will, and the next attempt cannot meet it landing late.
 *
 * Not imported from ./fund-group, though equal to its window: that module
 * reaches the app's build-time config, and the dev script
 * (scripts/connect-revoke.ts) builds these groups under plain Node.
 */
export const REVOKE_VALIDITY_ROUNDS = GROUP_WATCH_MAX_WINDOW_ROUNDS

export interface KillGroupContext {
  main: string
  /** The tombstone key's address: the sender of `setTombstone`. */
  tombstone: string
  card: string
  escrowAppId: bigint
  /** algod's suggested params, for the first round and the genesis. */
  params: algosdk.SuggestedParams
  mainSigner: algosdk.TransactionSigner
  /** Signs as the tombstone key, in the worker, under its rule (./tombstone-rule). */
  tombstoneSigner: algosdk.TransactionSigner
  cardSigner: algosdk.TransactionSigner
}

export interface SweepGroupContext {
  main: string
  card: string
  usdcAssetId: bigint
  escrowAppId: bigint
  params: algosdk.SuggestedParams
  /**
   * Signs as the user's account, and so as the card, whose auth-addr it is:
   * `makeAccountTransactionSigner(main, mainAddress)` names main as each
   * card leg's signer (`sgnr`).
   */
  mainSigner: algosdk.TransactionSigner
}

function groupParams(params: algosdk.SuggestedParams, fee: bigint) {
  const firstValid = BigInt(params.firstValid)
  const base = { ...params, firstValid, lastValid: firstValid + REVOKE_VALIDITY_ROUNDS }
  const free: algosdk.SuggestedParams = { ...base, flatFee: true, fee: 0n }
  const paying: algosdk.SuggestedParams = { ...base, flatFee: true, fee }
  return { free, paying }
}

/**
 * The kill group. No lease: no two kill groups can both land anyway, since
 * each holds either a `setTombstone` (the contract refuses a second one:
 * `tombstone exists`) or the card's rekey, signed by a key that group takes
 * the authority from.
 *
 * The `setTombstone` call must be exactly the bytes the worker's rule
 * (./tombstone-rule) rebuilds and signs: no note, lease, rekey or foreign
 * references, and its box as `apbx`, never an access list. The SDK's
 * `addSetTombstone` builds it so, and the rule's test holds the two to the
 * same bytes.
 */
export function buildKillGroup(
  plan: KillPlan,
  ctx: KillGroupContext,
): algosdk.AtomicTransactionComposer {
  if (plan.legs.length === 0) throw new Error('connect: nothing to revoke')
  // The planner puts main's leg first; it carries the whole fee.
  if (killLegSender(plan.legs[0]) !== 'main') throw new Error('connect: no leg to carry the fee')
  const { free, paying } = groupParams(ctx.params, plan.fee)

  const atc = new algosdk.AtomicTransactionComposer()
  plan.legs.forEach((leg, index) => {
    const suggestedParams = index === 0 ? paying : free
    switch (leg.kind) {
      case 'pay-tombstone': {
        // The payment is the call's ABI transaction argument, so the
        // composer places it directly before the call; both go in here.
        if (plan.legs[index + 1]?.kind !== 'set-tombstone') {
          throw new Error('connect: the tombstone’s payment must precede its call')
        }
        addSetTombstone(atc, {
          appId: ctx.escrowAppId,
          sender: ctx.tombstone,
          signer: ctx.tombstoneSigner,
          suggestedParams: free,
          payment: {
            sender: ctx.main,
            signer: ctx.mainSigner,
            amount: leg.amount,
            suggestedParams,
          },
        })
        break
      }
      case 'set-tombstone':
        // Added with its payment, above.
        if (plan.legs[index - 1]?.kind !== 'pay-tombstone') {
          throw new Error('connect: the tombstone’s call has no payment before it')
        }
        break
      case 'main-fee':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.main,
            receiver: ctx.main,
            amount: 0n,
            suggestedParams,
          }),
          signer: ctx.mainSigner,
        })
        break
      case 'rekey-card':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.card,
            amount: 0n,
            rekeyTo: ctx.main,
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
 * The sweep group. Every card leg is signed by main, the card's auth-addr
 * once the kill has landed: the app's key can no longer sign for the card, so
 * a sweep planned after the kill cannot be raced.
 */
export function buildSweepGroup(
  plan: SweepPlan,
  ctx: SweepGroupContext,
): algosdk.AtomicTransactionComposer {
  if (plan.legs.length === 0) throw new Error('connect: nothing to sweep')
  if (plan.legs[0].kind !== 'main-fee') throw new Error('connect: no leg to carry the fee')
  const { free, paying } = groupParams(ctx.params, plan.fee)
  const signer = ctx.mainSigner

  const atc = new algosdk.AtomicTransactionComposer()
  plan.legs.forEach((leg, index) => {
    const suggestedParams = index === 0 ? paying : free
    switch (leg.kind) {
      case 'main-fee':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.main,
            receiver: ctx.main,
            amount: 0n,
            suggestedParams,
          }),
          signer,
        })
        break
      case 'close-deposit':
        // The contract pays the pool to the caller, the card, by an inner
        // payment whose fee the outer group covers.
        addCloseDeposit(atc, {
          appId: ctx.escrowAppId,
          sender: ctx.card,
          signer,
          suggestedParams,
        })
        break
      case 'close-usdc':
        atc.addTransaction({
          txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.main,
            closeRemainderTo: ctx.main,
            assetIndex: ctx.usdcAssetId,
            amount: 0n,
            suggestedParams,
          }),
          signer,
        })
        break
      case 'send-usdc':
        atc.addTransaction({
          txn: algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.main,
            assetIndex: ctx.usdcAssetId,
            amount: leg.amount,
            suggestedParams,
          }),
          signer,
        })
        break
      case 'close-algo':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.main,
            closeRemainderTo: ctx.main,
            amount: 0n,
            suggestedParams,
          }),
          signer,
        })
        break
      case 'send-algo':
        atc.addTransaction({
          txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
            sender: ctx.card,
            receiver: ctx.main,
            amount: leg.amount,
            suggestedParams,
          }),
          signer,
        })
        break
    }
  })
  return atc
}
