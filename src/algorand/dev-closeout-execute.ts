/**
 * On-chain execution for the LOCAL-DEV-ONLY test-account close-out. Two phases,
 * both driven from `src/chat/dev/close-test-account-dialog.tsx`:
 *
 *   Phase A — refund + free every escrow pool the account is opted into.
 *   Phase B — one atomic group: close every asset position out, then close the
 *             account itself with `closeRemainderTo`.
 *
 * DEV-ONLY. Reachable only through the dialog, which renders behind a literal
 * `import.meta.env.DEV` gate so Rollup tree-shakes this module out of
 * production builds. Nothing else may import it (see `pnpm run verify:dce`).
 *
 * Why two phases rather than one group: `composeCloseDeposit` submits AND awaits
 * confirmation itself (algokit `send.*` semantics) — it is not a composable
 * transaction — and the account cannot close while any app local state remains,
 * so the CloseOuts must confirm strictly before the closing payment is even
 * built. A failure between the phases leaves the account un-escrowed but funded;
 * re-running the tool is the recovery, since pre-flight will then see no escrow
 * deposit and go straight to Phase B.
 */

import { AlgoAmount } from '@algorandfoundation/algokit-utils/types/amount'

import type { Signer } from '../auth/sign-submit'

import { getAlgodClient, getAlgorandClient } from './algod'
import { CLOSEOUT_MAX_ASSETS } from './dev-closeout-preflight'
import type { CloseoutAssetLeg, CloseoutEscrowLeg } from './dev-closeout-preflight'
import { composeCloseDeposit } from './escrow'
import { makeAccountTransactionSigner } from './signer'

/**
 * Grep anchor for the production-bundle DCE check (`pnpm run verify:dce`). Also
 * logged on completion, so the string cannot be tree-shaken independently of
 * the module that would leak.
 */
export const DEV_CLOSEOUT_SENTINEL = 'zs-dev-closeout'

export interface EscrowCloseoutOutcome {
  appId: bigint
  txId: string
  reclaimedMicroalgos: bigint
}

/**
 * Phase A. CloseOut of each escrow app in `escrows` order (pre-flight puts the
 * current app first), sequentially, awaiting each confirmation.
 *
 * Unlike `reclaimRetiredEscrowDeposits` this does NOT swallow per-app failures:
 * there the point is best-effort recovery of stranded ALGO, here an app left
 * opted in makes the whole close impossible, so the first failure throws and no
 * later app is attempted.
 */
export async function runEscrowCloseouts(
  signer: Signer,
  sourceAddress: string,
  escrows: readonly CloseoutEscrowLeg[],
  onProgress?: (appId: bigint, index: number, total: number) => void,
): Promise<EscrowCloseoutOutcome[]> {
  const txSigner = makeAccountTransactionSigner(signer, sourceAddress)
  const outcomes: EscrowCloseoutOutcome[] = []
  for (let i = 0; i < escrows.length; i++) {
    const leg = escrows[i]
    onProgress?.(leg.appId, i, escrows.length)
    const txId = await composeCloseDeposit(sourceAddress, txSigner, leg.appId)
    outcomes.push({
      appId: leg.appId,
      txId,
      reclaimedMicroalgos: leg.poolMicroalgos,
    })
  }
  return outcomes
}

/**
 * Between-phase guard. The closing payment is rejected outright if any app local
 * state survives, and the most likely cause is a background watcher tick that
 * was already past the autoswap suspend gate when Phase A ran and re-invoked
 * `ensureMbrDeposit`. Cheaper to catch here with a named error than to read it
 * out of a consensus rejection.
 */
export async function assertNoAppLocalState(sourceAddress: string): Promise<void> {
  const info = await getAlgodClient().accountInformation(sourceAddress).do()
  const remaining = (info.appsLocalState ?? []).map((ls) => BigInt(ls.id))
  if (remaining.length > 0) {
    throw new Error(
      `dev-closeout: account is still opted into app(s) ${remaining.join(', ')} — ` +
        'the close would be rejected. Re-run the close-out to reclaim them.',
    )
  }
}

export interface CloseSweepOutcome {
  groupTxId: string
  confirmedRound: bigint
  assetLegCount: number
  pooledFeeMicroalgos: bigint
}

/**
 * Phase B. One atomic group, every leg signed by the session account:
 *
 *   [0..n-1]  asset legs — `closeAssetTo` the leg's destination (the target for
 *             a held balance, the asset creator for a zero-balance opt-out).
 *             Closing the position is what releases the source's per-asset MBR
 *             and lets the account close.
 *   [n]       payment of 0 with `closeRemainderTo` → target, which sweeps the
 *             remaining ALGO and closes the account.
 *
 * Deliberately NOT `sweepAccount` (../auth/account-sweep): that composer needs a
 * `destinationSigner` for the opt-in legs it emits, and here the target is an
 * external wallet we hold no key for. It also sets no `staticFee`, so the fee
 * pooling below would be net-new either way. It remains the reference for group
 * composition.
 *
 * Fee pooling: zero on every asset leg, the whole `minFee × (n+1)` on the
 * closing payment. Consensus only requires the group TOTAL to cover the sum of
 * min fees, so one number is the entire story and a single assertable value in
 * tests. The closing payment is the only leg present in every composition (`n`
 * can be 0), so the fee payer always exists — putting it on leg 0 would break
 * the zero-asset case. And `closeRemainderTo` is evaluated as `balance − fee` at
 * execution, so over-pooling on that leg can never strand ALGO or underflow.
 */
export async function submitSourceSignedCloseSweep(args: {
  sourceAddress: string
  signer: Signer
  targetAddress: string
  assetLegs: readonly CloseoutAssetLeg[]
}): Promise<CloseSweepOutcome> {
  const { sourceAddress, signer, targetAddress, assetLegs } = args
  if (sourceAddress === targetAddress) {
    throw new Error('dev-closeout: source and target must differ')
  }
  // Defense in depth behind pre-flight's `too-many-assets` blocker — this
  // module is also reachable from tests and a future caller.
  if (assetLegs.length > CLOSEOUT_MAX_ASSETS) {
    throw new Error(
      `dev-closeout: ${assetLegs.length} asset legs exceeds the ${CLOSEOUT_MAX_ASSETS} that fit ` +
        'a closing group (n legs + 1 closing payment ≤ 16)',
    )
  }

  const algorand = getAlgorandClient()
  const suggested = await algorand.getSuggestedParams()
  const minFee = BigInt(suggested.minFee)
  const pooledFeeMicroalgos = minFee * BigInt(assetLegs.length + 1)

  // One signer instance for every leg: single-account group, no mixed routing.
  const srcSigner = makeAccountTransactionSigner(signer, sourceAddress)
  const group = algorand.newGroup()

  for (const leg of assetLegs) {
    group.addAssetTransfer({
      sender: sourceAddress,
      receiver: leg.destination,
      assetId: leg.assetId,
      amount: leg.amount,
      closeAssetTo: leg.destination,
      signer: srcSigner,
      staticFee: AlgoAmount.MicroAlgo(0n),
      note: `${DEV_CLOSEOUT_SENTINEL} ${leg.kind}`,
    })
  }

  group.addPayment({
    sender: sourceAddress,
    receiver: targetAddress,
    amount: AlgoAmount.MicroAlgo(0n),
    closeRemainderTo: targetAddress,
    signer: srcSigner,
    staticFee: AlgoAmount.MicroAlgo(pooledFeeMicroalgos),
    note: `${DEV_CLOSEOUT_SENTINEL} close`,
  })

  const result = await group.send()
  return {
    groupTxId: result.txIds[0],
    confirmedRound: result.confirmations[0]!.confirmedRound!,
    assetLegCount: assetLegs.length,
    pooledFeeMicroalgos,
  }
}
