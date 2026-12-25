/**
 * Sends a grant owner's calls as one atomic group from the user's account, and
 * raises the account's floor (./revoke-floor) past it, whatever became of it.
 */
import { type GrantCall, addGrantCalls } from '@txnlab/zerosignal'
import algosdk from 'algosdk'

import { type Network, getAlgodClientNoRetry } from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { makeAccountTransactionSigner } from '../algorand/signer'
import { readCheckedParams } from './chain'
import { raiseRevokeFloor } from './revoke-floor'
import {
  GroupExpiredError,
  GroupUndecidedError,
  type SendStage,
  groupSendDeps,
  sendAndConfirm,
} from './send-group'

/**
 * Rounds a group stays valid for. Short on purpose: once they have passed, a
 * group that did not confirm never will, so a failure can be reported as one
 * and a retry cannot meet the first attempt landing late.
 */
export const GRANT_GROUP_ROUNDS = 10n

export interface SendGrantCallsArgs {
  network: Network
  /** The grant's owner: the user's account. */
  owner: string
  /** Signs as the owner. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
  /** The minimum fee the calls were priced at, so the group pays what was shown. */
  minFee: bigint
  note?: Uint8Array
  lease?: Uint8Array
  onSend?: (stage: SendStage) => void
}

/** Every outcome that is not a confirmed group is one of ./send-group's errors. */
export async function sendGrantCalls(
  calls: readonly GrantCall[],
  args: SendGrantCallsArgs,
): Promise<{ confirmedRound: bigint }> {
  // One client for the check and the send, since the node is a setting another
  // tab can change, and one that sends once (./send-group).
  const algod = getAlgodClientNoRetry()
  const params = await readCheckedParams(args.network, undefined, algod)
  const firstValid = BigInt(params.firstValid)
  const group = new algosdk.AtomicTransactionComposer()
  addGrantCalls(group, calls, {
    appId: resolveEscrowAppId(),
    usdcAssetId: await resolveUsdcAssetId(),
    owner: args.owner,
    signer: makeAccountTransactionSigner({ sign: args.sign }, args.owner),
    suggestedParams: {
      ...params,
      firstValid,
      lastValid: firstValid + GRANT_GROUP_ROUNDS,
      minFee: args.minFee,
    },
    ...(args.note !== undefined && { note: args.note }),
    ...(args.lease !== undefined && { lease: args.lease }),
  })
  try {
    const { confirmedRound } = await sendAndConfirm(
      group,
      groupSendDeps(args.network, algod, args.onSend),
    )
    raiseRevokeFloor(args.network, args.owner, confirmedRound)
    return { confirmedRound }
  } catch (err) {
    if (err instanceof GroupUndecidedError || err instanceof GroupExpiredError) {
      raiseRevokeFloor(args.network, args.owner, err.lastValid)
    }
    throw err
  }
}
