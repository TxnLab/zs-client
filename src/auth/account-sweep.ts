/**
 * Atomic-group account sweep — move every held position from one account
 * (`source`) to another (`destination`) in a single signed group, mixing two
 * signers. Shared core for two consumers:
 *
 *  - Moving to a new account (`src/migration/use-account-move.ts`).
 *  - Logged-out recovery from a pasted phrase into a fresh passkey-bound
 *    account.
 *
 * The implementation considerations: every held ASA must be transferred with
 * `closeAssetTo` (so
 * source releases its per-asset MBR), the destination's MBR must be funded
 * from the source's own ALGO before its opt-ins, the HAY transfer/opt-in
 * path is net-new to this client, and the atomic-group txn cap is 16.
 *
 * Composition (source holds `n` ASAs):
 *
 *   [0]          source → dest payment of (base MBR + n × per-asset MBR
 *                + n × min fee) — funds destination's pre-opt-in MBR and the
 *                fees its opt-ins will incur. Signed by SOURCE.
 *   [1..n]       destination opt-in to each held ASA, signed by DESTINATION.
 *   [n+1..2n]    source → dest asset transfers for each held ASA with
 *                `closeAssetTo = destination` (empties + opts source out).
 *                Signed by SOURCE.
 *   [2n+1]       source → dest payment of 0 with `closeRemainderTo =
 *                destination` (sweeps remaining ALGO and closes source).
 *                Signed by SOURCE.
 *
 * For n = 0 the layout collapses to a single `closeRemainderTo` payment,
 * since the destination's base MBR is satisfied directly by the closing
 * balance.
 *
 * Group cap: 2n + 2 ≤ 16 → n ≤ 7. When n > 7, the fallback path sweeps a
 * caller-provided list of "known" asset IDs (ALGO + the project's USDC/HAY
 * ASAs by default), and leaves the source account OPEN with the
 * remaining ASAs intact — the caller is responsible for surfacing the
 * partial outcome via `SweepResult.status`. The returned status discriminates
 * full-sweep-closed vs partial-known-assets so callers can decide whether to
 * iterate.
 *
 * Signer routing: every source-side leg is delivered to `sourceSigner`
 * (worker `signWith: 'auxiliary'` in the production wire-up); every
 * destination-side leg is delivered to `destinationSigner` (worker default
 * `'primary'`). Both signers are wrapped via the existing
 * `makeAccountTransactionSigner` adapter, so neither raw key material nor
 * the dual-rootKey worker window is observable to this module — it sees
 * only opaque byte signers.
 */

import { AlgoAmount } from '@algorandfoundation/algokit-utils/types/amount'

import { getAlgodClient, getAlgorandClient } from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'
import { makeAccountTransactionSigner } from '../algorand/signer'

import type { Signer } from './sign-submit'

const BASE_MBR_MICROALGOS = 100_000n
const PER_ASSET_MBR_MICROALGOS = 100_000n
const MIN_TXN_FEE_MICROALGOS = 1_000n
/** Per-group transaction cap on Algorand. */
export const GROUP_TXN_CAP = 16
/**
 * Max number of ASAs that can be swept in a single full-sweep group. The
 * composition is `2n + 2` (MBR pre-fund + n opt-ins + n axfers + closing
 * payment), so `2·7 + 2 = 16` is the ceiling.
 */
export const MAX_FULL_SWEEP_ASSETS = (GROUP_TXN_CAP - 2) / 2

/**
 * Reserve left on the source account during the fallback path, on top of
 * its post-sweep MBR. The fallback does not close the source, so the
 * source needs to keep an MBR-plus-headroom balance — this constant sets
 * the headroom. 1 ALGO is enough to cover a handful of follow-up fees if
 * the caller wants to iterate without re-topping-up.
 */
const FALLBACK_ALGO_RESERVE_MICROALGOS = 1_000_000n

export type SweepStatus =
  /** Source closed; every held ASA transferred. */
  | 'full-sweep-closed'
  /** Source left open with residual ASAs; only the caller-known set was swept. */
  | 'partial-known-assets'

export interface SweepResult {
  status: SweepStatus
  /** The first txid in the submitted atomic group. */
  groupTxId: string
  confirmedRound: bigint
  sourceAddress: string
  destinationAddress: string
  /** ASA ids transferred (does NOT include ALGO). */
  assetIdsSwept: bigint[]
  /** True when the source was closed via `closeRemainderTo`. */
  sourceClosed: boolean
  /** Holdings observed on the source at composition time; recorded for diagnostics. */
  sourceHoldingsObserved: number
}

export interface SweepAccountArgs {
  sourceAddress: string
  /** Signs every source-side leg (MBR pre-fund, axfers, closing payment). */
  sourceSigner: Signer
  destinationAddress: string
  /** Signs every destination-side leg (the opt-ins). */
  destinationSigner: Signer
  /**
   * Asset IDs to prioritize on the fallback path when source holdings
   * exceed `MAX_FULL_SWEEP_ASSETS`. Defaults to the project-known set
   * (USDC + HAY — USDC resolved from the escrow contract's `usdcAssetId`
   * global, HAY from VITE_ZS_HAY_ASA_ID). Unrelated to the happy path.
   */
  knownAssetIds?: bigint[]
  /**
   * Pre-read snapshot of the destination account. Both consumers pass
   * this so the sweep can accommodate a destination that the cold-start
   * faucet (`ensureSessionFunded`, `src/auth/sign-submit.ts`) has already
   * touched: when the destination already holds BASE_MBR-worth of ALGO,
   * the MBR pre-fund leg is dropped (no redundant source → dest payment),
   * and opt-in legs are emitted only for assets the destination is not
   * already opted into. Recovery passes this because the fresh
   * passkey-derived account goes through `coldStart` → `ensureSessionFunded`
   * (ALGO seed + vUSDC opt-in + vUSDC fund) BEFORE the sweep submits;
   * emitting a redundant vUSDC opt-in would fail at consensus.
   *
   * "MBR-from-source, never from the faucet" constraint can't be
   * retroactively enforced once cold-start has fired — this is the in-flow
   * suppression: the sweep does no faucet calls and skips the MBR leg
   * when destination is already funded, rather than coupling
   * migration-detection into the hot cold-start path.
   */
  destinationState?: DestinationSweepState
}

export interface DestinationSweepState {
  /** Spendable ALGO on the destination at composition time, in microalgos. */
  algoMicroalgos: bigint
  /** ASA ids the destination is already opted into. */
  optedInAssetIds: bigint[]
}

interface Holding {
  assetId: bigint
  amount: bigint
}

async function resolveKnownAssetIds(): Promise<bigint[]> {
  const ids: bigint[] = [await resolveUsdcAssetId()]
  const hay = import.meta.env.VITE_ZS_HAY_ASA_ID
  if (hay) ids.push(BigInt(hay))
  return ids
}

async function readSourceState(sourceAddress: string): Promise<{
  algoMicroalgos: bigint
  minBalance: bigint
  holdings: Holding[]
}> {
  const algod = getAlgodClient()
  const info = await algod.accountInformation(sourceAddress).do()
  const holdings: Holding[] = (info.assets ?? []).map((h) => ({
    assetId: BigInt(h.assetId),
    amount: BigInt(h.amount),
  }))
  return {
    algoMicroalgos: BigInt(info.amount),
    minBalance: BigInt(info.minBalance),
    holdings,
  }
}

/**
 * Build and submit the happy-path full sweep. Preconditions:
 *  - holdings.length ≤ MAX_FULL_SWEEP_ASSETS
 *  - source has enough ALGO to cover MBR pre-fund + group fees + its own
 *    pre-close min-balance.
 *
 * The composer attaches `sourceTxnSigner` / `destTxnSigner` per-leg, so the
 * mixed-signer routing is enforced at group construction time, not at
 * submission. `closeRemainderTo` on the final payment closes the source
 * atomically with the asset transfers — algod refuses the close if any
 * non-zero asset position remains, which is why the axfers carry
 * `closeAssetTo`.
 */
async function runFullSweep(
  sourceAddress: string,
  destinationAddress: string,
  sourceTxnSigner: import('algosdk').TransactionSigner,
  destTxnSigner: import('algosdk').TransactionSigner,
  holdings: Holding[],
  destinationState: DestinationSweepState | undefined,
): Promise<SweepResult> {
  const algorand = getAlgorandClient()
  const group = algorand.newGroup()
  const n = holdings.length

  // Filter dest opt-ins by what dest already holds. The cold-start faucet
  // (`ensureSessionFunded`) usually leaves the destination opted into
  // vUSDC and with a 2 ALGO seed already; emitting a redundant opt-in
  // for an already-opted-in asset would fail at consensus, and emitting
  // a redundant MBR pre-fund would just inflate the close balance for
  // no reason (and contradicts the "MBR from source's own balance" intent).
  const destOptedIn = new Set((destinationState?.optedInAssetIds ?? []).map((id) => id.toString()))
  const assetsNeedingOptIn = holdings.filter((h) => !destOptedIn.has(h.assetId.toString()))
  const k = assetsNeedingOptIn.length
  const destAlreadyFunded =
    destinationState !== undefined && destinationState.algoMicroalgos >= BASE_MBR_MICROALGOS

  if (n === 0 && k === 0) {
    // No ASAs to move and no opt-ins needed — a single `closeRemainderTo`
    // payment from source to dest is sufficient. Amount=0 means: send no
    // ALGO upfront beyond what the close itself sweeps. When dest is not
    // pre-funded, the closing balance satisfies its base MBR.
    group.addPayment({
      sender: sourceAddress,
      receiver: destinationAddress,
      amount: AlgoAmount.MicroAlgo(0n),
      closeRemainderTo: destinationAddress,
      signer: sourceTxnSigner,
      note: 'account-sweep close',
    })
  } else {
    if (!destAlreadyFunded) {
      // [0] Pre-fund destination's MBR + the fees its k opt-ins will
      // incur. Skipped entirely when destination is already MBR-funded
      // (migration after cold-start faucet); the destination's own
      // balance covers base MBR + new per-asset MBR + opt-in fees, so
      // source contributes nothing here beyond the closing payment.
      const mbrPrefund =
        BASE_MBR_MICROALGOS +
        PER_ASSET_MBR_MICROALGOS * BigInt(k) +
        MIN_TXN_FEE_MICROALGOS * BigInt(k)
      group.addPayment({
        sender: sourceAddress,
        receiver: destinationAddress,
        amount: AlgoAmount.MicroAlgo(mbrPrefund),
        signer: sourceTxnSigner,
        note: 'account-sweep mbr',
      })
    }

    // [..] destination opt-ins for the k assets dest is not already
    // opted into.
    for (const holding of assetsNeedingOptIn) {
      group.addAssetOptIn({
        sender: destinationAddress,
        assetId: holding.assetId,
        signer: destTxnSigner,
        note: 'account-sweep optin',
      })
    }

    // [..] source axfers with closeAssetTo (empties source's holding and
    // opts source out so the closing payment can close the account).
    // Emitted for every source holding regardless of whether dest was
    // pre-opted in — the closeAssetTo lands the balance on dest's
    // existing position.
    for (const holding of holdings) {
      group.addAssetTransfer({
        sender: sourceAddress,
        receiver: destinationAddress,
        assetId: holding.assetId,
        amount: holding.amount,
        closeAssetTo: destinationAddress,
        signer: sourceTxnSigner,
        note: 'account-sweep axfer',
      })
    }

    // [last] closing payment — amount=0, closeRemainderTo sweeps the
    // remainder of source's ALGO into destination and closes the account.
    group.addPayment({
      sender: sourceAddress,
      receiver: destinationAddress,
      amount: AlgoAmount.MicroAlgo(0n),
      closeRemainderTo: destinationAddress,
      signer: sourceTxnSigner,
      note: 'account-sweep close',
    })
  }

  const result = await group.send()
  return {
    status: 'full-sweep-closed',
    groupTxId: result.txIds[0],
    confirmedRound: result.confirmations[0]!.confirmedRound!,
    sourceAddress,
    destinationAddress,
    assetIdsSwept: holdings.map((h) => h.assetId),
    sourceClosed: true,
    sourceHoldingsObserved: holdings.length,
  }
}

/**
 * Fallback path — too many holdings to fit a closing group. Sweeps only the
 * `knownAssetIds` subset (intersected with what source actually holds),
 * plus most of source's ALGO via a non-closing payment. Source stays open
 * with its residual ASAs intact. The caller receives `status:
 * 'partial-known-assets'` and the swept-asset list, and can decide whether
 * to surface a manual cleanup path for the residual junk.
 */
async function runKnownAssetSweep(
  sourceAddress: string,
  destinationAddress: string,
  sourceTxnSigner: import('algosdk').TransactionSigner,
  destTxnSigner: import('algosdk').TransactionSigner,
  sourceAlgo: bigint,
  sourceMinBalance: bigint,
  holdings: Holding[],
  knownAssetIds: bigint[],
): Promise<SweepResult> {
  const algorand = getAlgorandClient()
  const knownSet = new Set(knownAssetIds.map((id) => id.toString()))
  const targeted = holdings.filter((h) => knownSet.has(h.assetId.toString()))
  const k = targeted.length

  // Group size: 1 (MBR pre-fund) + k opt-ins + k axfers + 1 ALGO payment
  // (non-closing). Must fit within the cap. With k ≤ 2 in practice
  // (USDC + HAY) this is well within the 16-cap.
  const groupSize = 2 + 2 * k
  if (groupSize > GROUP_TXN_CAP) {
    throw new Error(
      `account-sweep fallback group size ${groupSize} exceeds cap ${GROUP_TXN_CAP}; reduce knownAssetIds`,
    )
  }

  const group = algorand.newGroup()

  // [0] Pre-fund destination's MBR for the k known opt-ins.
  const mbrPrefund =
    BASE_MBR_MICROALGOS + PER_ASSET_MBR_MICROALGOS * BigInt(k) + MIN_TXN_FEE_MICROALGOS * BigInt(k)
  group.addPayment({
    sender: sourceAddress,
    receiver: destinationAddress,
    amount: AlgoAmount.MicroAlgo(mbrPrefund),
    signer: sourceTxnSigner,
    note: 'account-sweep mbr (partial)',
  })

  // destination opt-ins for known assets only.
  for (const holding of targeted) {
    group.addAssetOptIn({
      sender: destinationAddress,
      assetId: holding.assetId,
      signer: destTxnSigner,
      note: 'account-sweep optin (partial)',
    })
  }

  // source axfers (closeAssetTo to release source's MBR for each
  // swept asset).
  for (const holding of targeted) {
    group.addAssetTransfer({
      sender: sourceAddress,
      receiver: destinationAddress,
      assetId: holding.assetId,
      amount: holding.amount,
      closeAssetTo: destinationAddress,
      signer: sourceTxnSigner,
      note: 'account-sweep axfer (partial)',
    })
  }

  // Send most of source's ALGO without closing the account. After the
  // partial sweep source still holds (n − k) residual ASAs, so its MBR is
  // (base + (n − k)·per-asset). Keep MBR + a 1 ALGO headroom on source.
  const residualAssetCount = BigInt(holdings.length - k)
  const sourceMbrAfter = BASE_MBR_MICROALGOS + PER_ASSET_MBR_MICROALGOS * residualAssetCount
  // Fees source pays in this group: mbr-pre payment + k axfers + the
  // closing-but-not-closing ALGO payment = (k + 2) source-side txns.
  const sourceFees = MIN_TXN_FEE_MICROALGOS * BigInt(k + 2)
  // Conservative: don't underflow if source is near-empty.
  let algoToSend =
    sourceAlgo - mbrPrefund - sourceFees - sourceMbrAfter - FALLBACK_ALGO_RESERVE_MICROALGOS
  if (algoToSend < 0n) algoToSend = 0n
  // sourceMinBalance read pre-group covers the same assets we're about to
  // strip; we don't trust it for the post-state calculation. Sanity check
  // that we're not dipping below it though — if we are, send 0 ALGO and
  // let the close-asset-MBR releases be the only inflow.
  if (sourceAlgo - mbrPrefund - sourceFees - algoToSend < sourceMinBalance) {
    algoToSend = 0n
  }

  group.addPayment({
    sender: sourceAddress,
    receiver: destinationAddress,
    amount: AlgoAmount.MicroAlgo(algoToSend),
    signer: sourceTxnSigner,
    note: 'account-sweep algo (partial)',
  })

  const result = await group.send()
  return {
    status: 'partial-known-assets',
    groupTxId: result.txIds[0],
    confirmedRound: result.confirmations[0]!.confirmedRound!,
    sourceAddress,
    destinationAddress,
    assetIdsSwept: targeted.map((h) => h.assetId),
    sourceClosed: false,
    sourceHoldingsObserved: holdings.length,
  }
}

/**
 * Move every spendable position from `sourceAddress` to `destinationAddress`
 * in a single atomic group. Returns when the group has been confirmed.
 *
 * Throws when source and destination are the same address, when the source
 * has no spendable ALGO to fund destination's MBR, or when algod rejects
 * the group (mempool / consensus). All other failure modes surface via the
 * underlying composer.
 */
export async function sweepAccount(args: SweepAccountArgs): Promise<SweepResult> {
  const { sourceAddress, sourceSigner, destinationAddress, destinationSigner } = args
  if (!sourceAddress || !destinationAddress) {
    throw new Error('sweepAccount: source and destination addresses are required')
  }
  if (sourceAddress === destinationAddress) {
    throw new Error('sweepAccount: source and destination must differ')
  }

  const { algoMicroalgos, minBalance, holdings } = await readSourceState(sourceAddress)
  const n = holdings.length

  const sourceTxnSigner = makeAccountTransactionSigner(sourceSigner, sourceAddress)
  const destTxnSigner = makeAccountTransactionSigner(destinationSigner, destinationAddress)

  if (n <= MAX_FULL_SWEEP_ASSETS) {
    return runFullSweep(
      sourceAddress,
      destinationAddress,
      sourceTxnSigner,
      destTxnSigner,
      holdings,
      args.destinationState,
    )
  }

  const knownAssetIds = args.knownAssetIds ?? (await resolveKnownAssetIds())
  return runKnownAssetSweep(
    sourceAddress,
    destinationAddress,
    sourceTxnSigner,
    destTxnSigner,
    algoMicroalgos,
    minBalance,
    holdings,
    knownAssetIds,
  )
}
