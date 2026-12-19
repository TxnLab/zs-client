/**
 * Reclaim stranded ticket-MBR deposits from *retired* escrow contracts.
 *
 * When the deployment migrates `VITE_ZS_ESCROW_APP_ID` to a new escrow app,
 * an existing account is left opted into the OLD app with its prepaid
 * ticket-MBR pool ALGO custodied there. That ALGO belongs to the user, but the
 * new-contract deposit (`ensureMbrDeposit`) can't see it — it reads a zero pool
 * for the new app and tries to move a fresh ~1.15 ALGO in, overspending an
 * account whose ALGO is stranded in the old contract.
 *
 * The pool ALGO can only leave the old app account via that contract's own
 * inner-payment, so we trigger it with a payer-signed `closeDeposit` (or
 * `withdrawMbr` for the available slice if a ticket is still live) against the
 * OLD app id. `closeDeposit` also opts the account out, freeing the old app's
 * local-schema MBR locked in the account itself.
 *
 * Discovery needs no registry: a deposit requires an app opt-in, so the
 * account's own `appsLocalState` is the complete record of every escrow it
 * could have a stranded deposit in. We filter to the ZeroSignalEscrow local
 * schema fingerprint (ints:6, bytes:0), exclude the current app, and confirm
 * identity with the readonly `payerDeposit` ABI probe (a throw = "not a real
 * escrow, skip"). Runs once per session from the unlock funding pass; see
 * `ensureRetiredDepositsReclaimed` in `../auth/sign-submit`.
 */

import type { Signer } from '../auth/sign-submit'

import { getAlgodClient } from './algod'
import {
  composeCloseDeposit,
  composeWithdrawMbr,
  resolvePayerDeposit,
  resolveTicketMbrForApp,
} from './escrow'
import { resolveEscrowAppId } from './escrow-app-id'
import { makeAccountTransactionSigner } from './signer'

// ZeroSignalEscrow's per-payer local state is exactly 6 uints / 0 byte-slices
// (algoBalance, openTickets, mbrResv1..4 — see the generated client's ARC-56
// local schema). A cheap first-pass filter over the account's opted-in apps
// before the more expensive per-app `payerDeposit` simulate.
const ESCROW_LOCAL_NUM_UINT = 6
const ESCROW_LOCAL_NUM_BYTE_SLICE = 0

/** The shape this module needs off algod's `appsLocalState[]` entries. Declared
 *  structurally so callers can pass the algod response through unchanged and
 *  tests can pass a literal. */
export interface AppsLocalStateEntryLike {
  id: bigint | number
  schema?: { numUint?: number | bigint; numByteSlice?: number | bigint }
}

export interface AppsLocalStateClassification {
  /** Apps carrying the escrow local-schema fingerprint, current app FIRST when
   *  present (so a close-out pass drains the live pool before the retired ones). */
  escrowCandidateAppIds: bigint[]
  /** Opted-in apps whose local schema is NOT the escrow fingerprint. The
   *  clawback ignores these; the dev close-out must abort on them, since any
   *  app local state blocks a `closeRemainderTo`. */
  foreignAppIds: bigint[]
  currentAppOptedIn: boolean
}

/**
 * Partition an account's opted-in apps by the ZeroSignalEscrow local-schema
 * fingerprint (6 uints / 0 byte-slices — see the generated client's ARC-56
 * local schema). A cheap pure first pass before the more expensive per-app
 * `payerDeposit` simulate that confirms identity.
 *
 * Shared so the fingerprint lives in exactly one place: the reclaim path below
 * and the local-dev close-out pre-flight (`./dev-closeout-preflight`) must not
 * drift apart if the contract's local schema ever changes.
 */
export function classifyAppsLocalState(
  entries: readonly AppsLocalStateEntryLike[],
  currentAppId: bigint,
): AppsLocalStateClassification {
  const escrowCandidateAppIds: bigint[] = []
  const foreignAppIds: bigint[] = []
  let currentAppOptedIn = false

  for (const ls of entries) {
    const appId = BigInt(ls.id)
    const isEscrowShape =
      Number(ls.schema?.numUint) === ESCROW_LOCAL_NUM_UINT &&
      Number(ls.schema?.numByteSlice) === ESCROW_LOCAL_NUM_BYTE_SLICE
    if (!isEscrowShape) {
      foreignAppIds.push(appId)
      continue
    }
    if (appId === currentAppId) {
      currentAppOptedIn = true
      // Unshifted below rather than pushed here, so the current app leads
      // regardless of where algod happened to order it.
      continue
    }
    escrowCandidateAppIds.push(appId)
  }

  if (currentAppOptedIn) escrowCandidateAppIds.unshift(currentAppId)
  return { escrowCandidateAppIds, foreignAppIds, currentAppOptedIn }
}

/**
 * Discover every retired escrow app the account is still opted into and
 * reclaim its stranded deposit. Best-effort and self-contained: a failure on
 * any one candidate is logged and skipped so it never blocks the others (or
 * the caller's subsequent new-contract deposit). Returns the total µALGO
 * reclaimed via inner-payment (pool balances), for logging.
 *
 * Awaits each reclaim to confirmation, so on return the recovered ALGO is on
 * the account and available to fund the current-contract deposit.
 */
export async function reclaimRetiredEscrowDeposits(
  signer: Signer,
  address: string,
): Promise<bigint> {
  const currentAppId = resolveEscrowAppId()
  const algod = getAlgodClient()
  const info = await algod.accountInformation(address).do()

  // Retired-escrow candidates: opted-in apps that carry the escrow local
  // schema fingerprint and aren't the app we're currently on.
  const candidateAppIds = classifyAppsLocalState(
    info.appsLocalState ?? [],
    currentAppId,
  ).escrowCandidateAppIds.filter((appId) => appId !== currentAppId)

  if (candidateAppIds.length === 0) return 0n

  const txSigner = makeAccountTransactionSigner(signer, address)
  let totalReclaimed = 0n

  for (const appId of candidateAppIds) {
    try {
      totalReclaimed += await reclaimOne(txSigner, address, appId)
    } catch (err) {
      // One bad candidate (a look-alike app whose `payerDeposit` probe or
      // reclaim reverted) must not abort the sweep. Interpolate the cause —
      // the dev-log forwarder renders a second Error arg as `{}`.
      console.warn(
        `[zs/clawback] reclaim from app ${appId} failed: ${
          err instanceof Error ? (err.stack ?? err.message) : String(err)
        }`,
      )
    }
  }

  return totalReclaimed
}

/**
 * Reclaim a single retired app. Throws on a non-escrow app (the `payerDeposit`
 * probe fails) or a reverted reclaim — the caller catches per-candidate.
 * Returns the pool balance reclaimed via inner-payment (0 when the pool was
 * already drained but we still close to free the local-schema MBR).
 */
async function reclaimOne(
  txSigner: ReturnType<typeof makeAccountTransactionSigner>,
  address: string,
  appId: bigint,
): Promise<bigint> {
  // Identity + state probe. A clean tuple confirms this is a real escrow the
  // account has a pool in; a throw means the app lacks the payerDeposit
  // selector (not our contract) and propagates to the caller's skip.
  const dep = await resolvePayerDeposit(address, appId)

  if (dep.openTickets === 0n) {
    // No live ticket boxes → close the pool outright. This inner-pays the full
    // balance back AND opts the account out, freeing the old app's
    // local-schema MBR. Worth doing even at a zero balance to release that
    // lock and clear the stale opt-in.
    await composeCloseDeposit(address, txSigner, appId)
    console.info(
      `[zs/clawback] closed retired escrow pool app=${appId} reclaimed=${dep.algoBalance}µALGO (opted out)`,
    )
    return dep.algoBalance
  }

  // A ticket is still live on the retired app (rare) — closeDeposit would
  // revert, so reclaim only the unreserved slice and leave the account opted
  // in until those boxes settle/refund.
  const ticketMbr = await resolveTicketMbrForApp(appId)
  const reserved = dep.openTickets * ticketMbr
  const available = dep.algoBalance > reserved ? dep.algoBalance - reserved : 0n
  if (available === 0n) {
    console.info(
      `[zs/clawback] retired escrow app=${appId} fully reserved (openTickets=${dep.openTickets}); nothing to withdraw`,
    )
    return 0n
  }
  await composeWithdrawMbr(address, available, txSigner, appId)
  console.info(
    `[zs/clawback] withdrew ${available}µALGO from retired escrow app=${appId} (openTickets=${dep.openTickets}, still opted in)`,
  )
  return available
}
