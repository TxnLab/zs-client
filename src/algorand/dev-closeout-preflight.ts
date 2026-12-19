/**
 * Pre-flight for the LOCAL-DEV-ONLY test-account close-out.
 *
 * Onboarding testing burns through fresh passkey accounts, each accumulating
 * real MainNet value (ALGO, USDC, and the ~1.15 ALGO prepaid ticket-MBR deposit
 * custodied in the escrow contract). This module answers "can this account be
 * closed out, and exactly what would move?" so the dialog can preview it and
 * refuse the cases that would revert on chain.
 *
 * DEV-ONLY. Reachable only from `src/chat/dev/close-test-account-dialog.tsx`,
 * which is rendered behind a literal `import.meta.env.DEV` gate — Rollup folds
 * that to `false` and tree-shakes this whole module out of production builds.
 * Nothing else may import it, or the DCE guarantee is lost. See
 * `pnpm run verify:dce`.
 *
 * Everything here is READ-ONLY. It is run twice: once when the dialog opens (to
 * build the preview) and again at confirm time against the possibly-edited
 * target, so a stale preview can never be what gets executed.
 *
 * Why each abort exists — the account close (`closeRemainderTo`) is refused by
 * consensus unless the account holds no app local state, no non-zero asset
 * position, and created nothing. So the blockers are not defensive politeness;
 * each one is a group that would certainly reject.
 */

import algosdk from 'algosdk'

import { getAlgodClient, getAlgorandClient } from './algod'
import { resolvePayerDeposit } from './escrow'
import { resolveEscrowAppId } from './escrow-app-id'
import { classifyAppsLocalState } from './escrow-clawback'

/**
 * Max ASAs a close-out group can carry: `n` asset legs + 1 closing payment
 * against Algorand's 16-txn group cap.
 *
 * Deliberately NOT `MAX_FULL_SWEEP_ASSETS` from ../auth/account-sweep: that
 * constant is 7 because that group also emits a destination opt-in per asset
 * (`2n + 2`). Here every leg is source-signed and there are no opt-ins, so the
 * ceiling is higher.
 */
export const CLOSEOUT_MAX_ASSETS = 15

/**
 * Default refund target, from `VITE_ZS_DEV_CLOSEOUT_TARGET` in `.env.local`.
 * Empty string when unset — the dialog's field is editable either way, so an
 * unset var costs a paste rather than blocking the tool.
 */
export function resolveCloseoutTarget(): string {
  const raw = import.meta.env.VITE_ZS_DEV_CLOSEOUT_TARGET as string | undefined
  return raw && raw.length > 0 ? raw : ''
}

export interface CloseoutAssetLeg {
  assetId: bigint
  /** Units to move. `0n` marks an opt-out leg. */
  amount: bigint
  /** The close-to address: the target, or the asset creator for an opt-out. */
  destination: string
  kind: 'transfer' | 'opt-out'
  unitName: string | null
}

export interface CloseoutEscrowLeg {
  appId: bigint
  isCurrent: boolean
  /**
   * Pool µALGO the CloseOut inner-pays back. May be `0n` — the leg is still
   * required, because it is the app OPT-IN (its local state) that blocks the
   * account close, not the balance.
   */
  poolMicroalgos: bigint
}

export interface CloseoutSnapshot {
  sourceAddress: string
  targetAddress: string
  /** Total balance, including the MBR-locked portion (released by the close). */
  algoMicroalgos: bigint
  minBalance: bigint
  assetLegs: CloseoutAssetLeg[]
  escrows: CloseoutEscrowLeg[]
  createdAssetIds: bigint[]
  createdAppIds: bigint[]
}

export interface CloseoutPlan {
  targetAddress: string
  /** Current app first, then retired escrows. */
  escrows: CloseoutEscrowLeg[]
  assetLegs: CloseoutAssetLeg[]
  minFeeMicroalgos: bigint
  /** `minFee×2×escrows` (1 outer + 1 inner each) + `minFee×(n+1)` for the group. */
  estimatedFeeMicroalgos: bigint
  /** `algo + Σpool − estimatedFee`. Floored at 0. */
  estimatedAlgoToTargetMicroalgos: bigint
}

/**
 * Tagged rather than pre-rendered strings so the dialog owns all user-facing
 * copy and the tests assert on `code` instead of prose.
 */
export type CloseoutBlocker =
  | { code: 'invalid-target'; address: string }
  | { code: 'target-not-found'; address: string }
  | { code: 'target-is-source' }
  | { code: 'foreign-app-local-state'; appIds: bigint[] }
  | { code: 'live-tickets'; appId: bigint; openTickets: bigint }
  | { code: 'target-not-opted-in'; assetId: bigint; unitName: string | null }
  | { code: 'frozen-holding'; assetId: bigint }
  | { code: 'asset-unreadable'; assetId: bigint; message: string }
  | { code: 'created-assets'; assetIds: bigint[] }
  | { code: 'created-apps'; appIds: bigint[] }
  | { code: 'too-many-assets'; count: number; max: number }
  | { code: 'insufficient-algo-for-fees'; shortfallMicroalgos: bigint }

export type CloseoutPreflight =
  | { kind: 'blocked'; reasons: CloseoutBlocker[]; snapshot: CloseoutSnapshot }
  /** Nothing on chain worth a transaction — offer the local wipe only. */
  | { kind: 'local-only'; snapshot: CloseoutSnapshot }
  | { kind: 'ready'; plan: CloseoutPlan; snapshot: CloseoutSnapshot }

function emptySnapshot(sourceAddress: string, targetAddress: string): CloseoutSnapshot {
  return {
    sourceAddress,
    targetAddress,
    algoMicroalgos: 0n,
    minBalance: 0n,
    assetLegs: [],
    escrows: [],
    createdAssetIds: [],
    createdAppIds: [],
  }
}

/** Asset metadata for one holding, or the read failure that stopped us. */
type AssetInfo = { creator: string; unitName: string | null } | { error: string }

async function readAssetInfo(assetId: bigint): Promise<AssetInfo> {
  try {
    const asset = await getAlgodClient().getAssetByID(assetId).do()
    const params = asset.params
    if (!params) return { error: 'algod returned no asset params' }
    return { creator: params.creator, unitName: params.unitName ?? null }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Decide whether `sourceAddress` can be closed out to `targetAddress`, and what
 * would move. Never mutates anything and never throws for an expected refusal —
 * those come back as `blocked` with every applicable reason collected, since
 * discovering them one algod round-trip at a time is a worse experience than
 * seeing the whole list at once.
 */
export async function preflightCloseout(
  sourceAddress: string,
  targetAddress: string,
): Promise<CloseoutPreflight> {
  const reasons: CloseoutBlocker[] = []
  const target = targetAddress.trim()

  // ── Target validation ──────────────────────────────────────────────────────
  // Bail before any algod call on a malformed address: accountInformation on one
  // throws rather than reporting "not found", which would surface as a raw error
  // instead of a blocker.
  if (!algosdk.isValidAddress(target)) {
    return {
      kind: 'blocked',
      reasons: [{ code: 'invalid-target', address: target }],
      snapshot: emptySnapshot(sourceAddress, target),
    }
  }
  if (target === sourceAddress) {
    return {
      kind: 'blocked',
      reasons: [{ code: 'target-is-source' }],
      snapshot: emptySnapshot(sourceAddress, target),
    }
  }

  const algod = getAlgodClient()
  const [targetInfo, sourceInfo] = await Promise.all([
    algod.accountInformation(target).do(),
    algod.accountInformation(sourceAddress).do(),
  ])

  // A valid-but-nonexistent address reads back as a zero-balance account rather
  // than a 404, so "unfunded" is the only signal that the target isn't real —
  // and closing into one would strand everything.
  if (BigInt(targetInfo.amount) === 0n) {
    reasons.push({ code: 'target-not-found', address: target })
  }
  const targetOptedIn = new Set((targetInfo.assets ?? []).map((h) => BigInt(h.assetId).toString()))

  const algoMicroalgos = BigInt(sourceInfo.amount)
  const minBalance = BigInt(sourceInfo.minBalance)
  const holdings = (sourceInfo.assets ?? []).map((h) => ({
    assetId: BigInt(h.assetId),
    amount: BigInt(h.amount),
    isFrozen: h.isFrozen,
  }))

  // ── Created apps / assets ──────────────────────────────────────────────────
  // Hard stops with no in-tool remedy: consensus refuses to close an account
  // that created an app, and an asset creator cannot close out of its own
  // holding (that needs a destroy). Read the arrays when present and fall back
  // to the counts, which algod always returns.
  const createdAppIds = (sourceInfo.createdApps ?? []).map((a) => BigInt(a.id))
  const createdAssetIds = (sourceInfo.createdAssets ?? []).map((a) => BigInt(a.index))
  if (createdAppIds.length > 0 || Number(sourceInfo.totalCreatedApps) > 0) {
    reasons.push({ code: 'created-apps', appIds: createdAppIds })
  }
  if (createdAssetIds.length > 0 || Number(sourceInfo.totalCreatedAssets) > 0) {
    reasons.push({ code: 'created-assets', assetIds: createdAssetIds })
  }

  // ── App local state ────────────────────────────────────────────────────────
  // ANY opted-in app blocks the close. The escrow opt-ins we can free ourselves
  // via closeDeposit's CloseOut; anything else is out of scope and must abort.
  const currentAppId = resolveEscrowAppId()
  const { escrowCandidateAppIds, foreignAppIds } = classifyAppsLocalState(
    sourceInfo.appsLocalState ?? [],
    currentAppId,
  )
  const blockingAppIds = [...foreignAppIds]

  const escrows: CloseoutEscrowLeg[] = []
  for (const appId of escrowCandidateAppIds) {
    let deposit: { algoBalance: bigint; openTickets: bigint }
    try {
      deposit = await resolvePayerDeposit(sourceAddress, appId)
    } catch {
      // The fingerprint matched but the `payerDeposit` selector is absent, so
      // this is a look-alike app, not an escrow. `reclaimRetiredEscrowDeposits`
      // SKIPS these — it only wants reclaimable pools. We cannot: the opt-in
      // still blocks the close and we have no way to free it, so it aborts.
      blockingAppIds.push(appId)
      continue
    }
    if (deposit.openTickets !== 0n) {
      // closeDeposit reverts on chain while any ticket (incl. frozen) is live.
      // Deliberately no partial-withdraw path — the account can't close anyway
      // until the opt-in is freed, so draining the unreserved slice would just
      // leave a half-done account.
      reasons.push({ code: 'live-tickets', appId, openTickets: deposit.openTickets })
      continue
    }
    // Planned even at a zero pool balance: the CloseOut is what releases the
    // local-schema MBR and clears the opt-in. Same reasoning as `reclaimOne`
    // in ./escrow-clawback.
    escrows.push({
      appId,
      isCurrent: appId === currentAppId,
      poolMicroalgos: deposit.algoBalance,
    })
  }
  if (blockingAppIds.length > 0) {
    reasons.push({ code: 'foreign-app-local-state', appIds: blockingAppIds })
  }

  // ── Asset legs ─────────────────────────────────────────────────────────────
  const assetLegs: CloseoutAssetLeg[] = []
  if (holdings.length > CLOSEOUT_MAX_ASSETS) {
    // Reported before the per-asset reads — there is no plan to build, and
    // fetching 20+ assets to describe a group that can't be composed is waste.
    reasons.push({
      code: 'too-many-assets',
      count: holdings.length,
      max: CLOSEOUT_MAX_ASSETS,
    })
  } else {
    for (const holding of holdings) {
      if (holding.isFrozen) {
        // A frozen position can neither transfer nor close, so neither the
        // axfer nor the account close would go through.
        reasons.push({ code: 'frozen-holding', assetId: holding.assetId })
        continue
      }
      const info = await readAssetInfo(holding.assetId)

      if (holding.amount > 0n) {
        if (!targetOptedIn.has(holding.assetId.toString())) {
          // We can't opt the target in — it's an external wallet we hold no key
          // for — so the tester must do it before retrying.
          reasons.push({
            code: 'target-not-opted-in',
            assetId: holding.assetId,
            unitName: 'error' in info ? null : info.unitName,
          })
          continue
        }
        // A failed metadata read is not fatal here: the target is opted in and
        // the destination is the target, so only the preview's label is lost. A
        // held non-zero position also can't belong to a destroyed asset.
        assetLegs.push({
          assetId: holding.assetId,
          amount: holding.amount,
          destination: target,
          kind: 'transfer',
          unitName: 'error' in info ? null : info.unitName,
        })
        continue
      }

      // Zero balance: opt out to the creator (always opted into its own asset)
      // rather than closing to the target. Keeps junk holdings from forcing the
      // tester to opt the target into assets it will never hold.
      if ('error' in info) {
        // No creator to opt out to — a destroyed asset. Needs manual handling.
        reasons.push({
          code: 'asset-unreadable',
          assetId: holding.assetId,
          message: info.error,
        })
        continue
      }
      assetLegs.push({
        assetId: holding.assetId,
        amount: 0n,
        destination: info.creator,
        kind: 'opt-out',
        unitName: info.unitName,
      })
    }
  }

  const snapshot: CloseoutSnapshot = {
    sourceAddress,
    targetAddress: target,
    algoMicroalgos,
    minBalance,
    assetLegs,
    escrows,
    createdAssetIds,
    createdAppIds,
  }

  // ── Fees ───────────────────────────────────────────────────────────────────
  // Read from suggested params rather than hardcoding 1000 — a min-fee change
  // would otherwise silently under-fund every group this tool builds.
  const suggested = await getAlgorandClient().getSuggestedParams()
  const minFee = BigInt(suggested.minFee)
  const poolTotal = escrows.reduce((sum, e) => sum + e.poolMicroalgos, 0n)
  const escrowFees = minFee * 2n * BigInt(escrows.length)
  const groupFee = minFee * BigInt(assetLegs.length + 1)
  const estimatedFeeMicroalgos = escrowFees + groupFee

  if (reasons.length === 0) {
    if (
      escrows.length === 0 &&
      assetLegs.length === 0 &&
      holdings.length === 0 &&
      algoMicroalgos < minFee * 2n
    ) {
      // Dust with nothing to move: a closing payment would cost more than it
      // recovers. Skip both on-chain phases and offer the local wipe.
      return { kind: 'local-only', snapshot }
    }

    // Phase A's refunds land (and confirm) before Phase B spends, so the pool
    // counts toward fee coverage. Without this check a dust account holding one
    // non-zero ASA composes a group that rejects on chain — recoverable, but the
    // preview would have promised a close that never happens.
    const available = algoMicroalgos + poolTotal
    if (available < estimatedFeeMicroalgos) {
      reasons.push({
        code: 'insufficient-algo-for-fees',
        shortfallMicroalgos: estimatedFeeMicroalgos - available,
      })
    }
  }

  if (reasons.length > 0) return { kind: 'blocked', reasons, snapshot }

  const remainder = algoMicroalgos + poolTotal - estimatedFeeMicroalgos
  return {
    kind: 'ready',
    snapshot,
    plan: {
      targetAddress: target,
      escrows,
      assetLegs,
      minFeeMicroalgos: minFee,
      estimatedFeeMicroalgos,
      estimatedAlgoToTargetMicroalgos: remainder > 0n ? remainder : 0n,
    },
  }
}
