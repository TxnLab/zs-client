import { formatAlgo } from '../../funding/balances'
import { DEFAULT_SLIPPAGE_PCT } from '../../funding/convert'
import { formatAlgoCeil, formatUsdCeil, formatUsdExact } from '../amount'
import { swapCeilingUsdc, type FundingPrice } from '../fund'

// The headline of the approval sheet's cost card: the most an approval may
// take from the account, and one line on what it is made of.

export interface CostSummary {
  total: string
  note: string | null
}

// What a swap group's own fees may take from the account's ALGO. Measured at
// ~0.004 ALGO whatever the route (../../funding/convert's reserve notes);
// nothing caps them, so this is headroom over that, not a bound the router
// promises.
export const SWAP_FEE_ALLOWANCE_MICROALGOS = 10_000n

/**
 * `algoUsdPrice` is dollars per ALGO, null when unknown. A user who reads "at
 * most" must never lose more than it says, so with a swap neither side is the
 * estimate:
 * - USDC: what goes to the card plus the dearest swap swapWithinCeiling still
 *   accepts.
 * - ALGO: the group's, less the least the swap may deliver (its quote is held
 *   to `swapAlgo`, and the trade may then slip by the router's tolerance), plus
 *   the swap's own fees. Shown only when that can come out above nothing.
 */
export function costSummary(price: FundingPrice, algoUsdPrice: number | null): CostSummary {
  if (price.swapUsdc > 0n) {
    const usdc = `$${formatUsdCeil(price.plan.usdcFromMain + swapCeilingUsdc(price.swapUsdc))}`
    const algo =
      price.plan.algoFromMain + SWAP_FEE_ALLOWANCE_MICROALGOS - leastAlgoBought(price.swapAlgo)
    return {
      total: algo > 0n ? `${usdc} and ${formatAlgoCeil(algo)} ALGO` : usdc,
      note: `Includes about $${formatUsdCeil(price.swapUsdc)} converted to ALGO`,
    }
  }
  const usdc = `$${formatUsdExact(price.plan.usdcFromMain)}`
  if (price.plan.algoFromMain === 0n) return { total: usdc, note: null }
  const algo = `${formatAlgoCeil(price.plan.algoFromMain)} ALGO`
  const total = price.plan.usdcFromMain > 0n ? `${usdc} and ${algo}` : algo
  const dollars =
    algoUsdPrice === null ? null : algoInDollars(price.plan.algoFromMain, algoUsdPrice)
  if (!setsUp(price)) {
    return {
      total,
      note:
        dollars === null
          ? `${algo} in network fees`
          : `${algo} in network fees, ${dollars < 0.01 ? 'under $0.01' : `about $${dollars.toFixed(2)}`}`,
    }
  }
  return { total, note: dollars === null ? null : `${algo} is about $${dollars.toFixed(2)}` }
}

/** The least ALGO a swap for `swapAlgo` can deliver and still confirm. Rounded down. */
function leastAlgoBought(swapAlgo: bigint): bigint {
  const keptBps = BigInt(Math.round((100 - DEFAULT_SLIPPAGE_PCT) * 100))
  return (swapAlgo * keptBps) / 10_000n
}

function algoInDollars(microalgos: bigint, algoUsdPrice: number): number {
  return (Number(microalgos) / 1_000_000) * algoUsdPrice
}

/** Whether the group pays for any of the card's setup, or only its own fees. */
export function setsUp(price: FundingPrice): boolean {
  return price.plan.legs.some((leg) => leg.kind === 'pay-card' && leg.amount > 0n)
}

/**
 * The ALGO a swap buys beyond what the group takes: the swap refills the
 * account as the autoswap would, so it can buy well past the deposit.
 */
export function keptAfterSwap(price: FundingPrice): string | null {
  return price.swapUsdc > 0n && price.algoChange > 0n
    ? `about ${formatAlgo(price.algoChange, 3)} ALGO of what is converted stays in your account`
    : null
}
