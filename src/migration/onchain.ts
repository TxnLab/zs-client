/**
 * On-chain read + display helpers shared by the account-move journey
 * (`/recover` and `/migrate`). Factored out of the old single-route
 * `recover.tsx` so both routes — and the shared `useAccountMove` hook —
 * read source/destination account state the same way.
 */
import { getAlgodClient } from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'

export interface OnChainState {
  algoMicroalgos: bigint
  holdings: { assetId: bigint; amount: bigint }[]
  /**
   * The USDC ASA id resolved at read time, carried alongside the balances so
   * the synchronous render path can label holdings. `null` when the escrow
   * read failed — labelling then degrades to the raw id/amount rather than
   * blocking the move.
   */
  usdcAssetId: bigint | null
}

export async function readAccount(address: string): Promise<OnChainState> {
  const algod = getAlgodClient()
  // The escrow read is cached process-wide, so only the first call costs a
  // round-trip; run it with the account read either way.
  const [info, usdcAssetId] = await Promise.all([
    algod.accountInformation(address).do(),
    resolveUsdcAssetId().catch(() => null),
  ])
  return {
    algoMicroalgos: BigInt(info.amount),
    holdings: (info.assets ?? []).map((h) => ({
      assetId: BigInt(h.assetId),
      amount: BigInt(h.amount),
    })),
    usdcAssetId,
  }
}

export function formatAlgo(microalgos: bigint): string {
  const algo = Number(microalgos) / 1_000_000
  return `${algo.toLocaleString(undefined, { maximumFractionDigits: 6 })} ALGO`
}

/**
 * USDC is 6 decimals. `usdcAssetId` comes from {@link readAccount}, which
 * resolves it from the escrow contract's global state rather than a build-time
 * env var — an unset var used to leave this branch unreachable on builds that
 * don't pass one (the IPFS static build), rendering the raw id and base units
 * on the screen where the user consents to moving their whole account.
 */
export function formatHolding(
  holding: { assetId: bigint; amount: bigint },
  usdcAssetId: bigint | null,
): string {
  if (usdcAssetId !== null && holding.assetId === usdcAssetId) {
    const usdc = Number(holding.amount) / 1_000_000
    return `${usdc.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    })} USDC`
  }
  return `${holding.assetId.toString()} (${holding.amount.toString()})`
}
