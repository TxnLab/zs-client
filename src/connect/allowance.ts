/**
 * How much USDC a card may be given. Whatever leaves the user's account for a
 * card (the allowance, and the USDC a setup swap spends) comes out of what the
 * account can spend, never out of its emergency reserve: that reserve is what
 * buys the account ALGO when it runs out (../funding/spendable).
 *
 * Pure.
 */
import { deriveSpendableMicroUsdc } from '../funding/spendable'

export interface UsdcOutInputs {
  /** The user's account's USDC; null when it has not opted in. */
  mainUsdc: bigint | null
  /** USDC the fund group sends to the card. */
  usdcToCard: bigint
  /** USDC a setup swap spends; 0 when there is none. */
  swapUsdc: bigint
  algoUsdPrice: number | null
}

export type UsdcOutVerdict =
  | 'ok'
  /** The account has nothing it can put on a card. */
  | 'no-usdc'
  /** It has something, and this asks for more than that. */
  | 'over-max'

export function checkUsdcOut(i: UsdcOutInputs): UsdcOutVerdict {
  const out = i.usdcToCard + i.swapUsdc
  if (out === 0n) return 'ok'
  const spendable = deriveSpendableMicroUsdc(i.mainUsdc ?? 0n, i.algoUsdPrice)
  if (out <= spendable) return 'ok'
  return spendable > i.swapUsdc ? 'over-max' : 'no-usdc'
}

/**
 * The most USDC the card can hold after an approval: what it holds now plus
 * what the account can spend once any setup swap is paid for.
 */
export function maxTargetUsdc(i: {
  mainUsdc: bigint | null
  cardUsdc: bigint
  swapUsdc: bigint
  algoUsdPrice: number | null
}): bigint {
  const spendable = deriveSpendableMicroUsdc(i.mainUsdc ?? 0n, i.algoUsdPrice)
  return i.cardUsdc + (spendable > i.swapUsdc ? spendable - i.swapUsdc : 0n)
}
