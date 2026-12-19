/**
 * Spendable-balance derivation for the tiered low-balance gate.
 *
 * `spendable = usdcBalance − emergencyReserve`, where the emergency reserve is
 * swap fuel guaranteeing the existing reverse refill (ALGO < AUTOSWAP_LOW_TRIGGER
 * → USDC→ALGO, in use-autoswap.ts) can always fire. Without the carve-out,
 * spending USDC to zero strands an account below fee-level ALGO (its MBR locked
 * up, no fee headroom) — frozen until externally topped up.
 *
 * The guarantee is an *unfreeze*, nothing more: the reserve is priced off
 * UNFREEZE_DEFICIT_MICROALGOS, not off the refill's AUTOSWAP_TARGET. The refill
 * still tops the float back up to the target whenever USDC allows — that is
 * float policy, and it is unaffected by how the carve-out is sized.
 *
 * Pure module: no I/O. The last-seen ALGO/USD rate is supplied by the caller
 * (persisted in algo-price.ts from each reserve response); `null` means cold
 * start, where the fixed floor is the whole reserve.
 */

import type { Rail } from '../rail/rail.ts'
import {
  EMERGENCY_RESERVE_MARGIN_BPS,
  FIXED_MIN_USDC_RESERVE_MICROUSDC,
  UNFREEZE_DEFICIT_MICROALGOS,
} from './convert'

/**
 * What a payer on `rail` can spend of `usdcBaseUnits`. Only Algorand holds a
 * reserve back: it is the ALGO auto-swap's fuel, and the Solana rail has no
 * auto-swap, so a Solana payer can spend all of its USDC.
 */
export function railSpendableMicroUsdc(
  rail: Rail,
  usdcBaseUnits: bigint,
  lastSeenAlgoUSDPrice: number | null,
): bigint {
  return rail === 'solana'
    ? usdcBaseUnits
    : deriveSpendableMicroUsdc(usdcBaseUnits, lastSeenAlgoUSDPrice)
}

const BPS_DENOMINATOR = 10_000n
// Both ALGO and USDC use 6 decimals, so microALGO × (USD/ALGO) lands directly
// in microUSDC once we divide out the shared 1e6 scale.
const MICRO_UNIT_SCALE = 1_000_000n

/**
 * `max(FIXED_MIN, UNFREEZE_DEFICIT × algoUSDPrice × MARGIN)`, in microUSDC.
 *
 * The deficit is the ALGO an unfreeze has to buy back, not a full refill to the
 * autoswap target — see the constant's doc comment for the validated
 * arithmetic. The two terms cross over at $0.40/ALGO; below that `FIXED_MIN`
 * dominates, as it does at cold start. A `null`/absent rate collapses to the
 * floor.
 */
export function deriveEmergencyReserveMicroUsdc(lastSeenAlgoUSDPrice: number | null): bigint {
  if (
    lastSeenAlgoUSDPrice === null ||
    !Number.isFinite(lastSeenAlgoUSDPrice) ||
    lastSeenAlgoUSDPrice <= 0
  ) {
    return FIXED_MIN_USDC_RESERVE_MICROUSDC
  }
  // Convert the ALGO/USD rate (a float, e.g. 0.18) into an integer microUSDC/ALGO
  // scale so the whole derivation stays in bigint. Round up to bias the reserve
  // slightly high (protects the refill fuel guarantee).
  const microUsdcPerAlgo = BigInt(Math.ceil(lastSeenAlgoUSDPrice * Number(MICRO_UNIT_SCALE)))
  // deficitMicroAlgos × microUsdcPerAlgo / 1e6 = deficit priced in microUSDC.
  const peggedDeficit = (UNFREEZE_DEFICIT_MICROALGOS * microUsdcPerAlgo) / MICRO_UNIT_SCALE
  const withMargin = (peggedDeficit * EMERGENCY_RESERVE_MARGIN_BPS) / BPS_DENOMINATOR
  return withMargin > FIXED_MIN_USDC_RESERVE_MICROUSDC
    ? withMargin
    : FIXED_MIN_USDC_RESERVE_MICROUSDC
}

/**
 * `usdcBaseUnits − emergencyReserve`, floored at 0. This is the number both
 * gate tiers compare against the model-relative max-spend estimate.
 */
export function deriveSpendableMicroUsdc(
  usdcBaseUnits: bigint,
  lastSeenAlgoUSDPrice: number | null,
): bigint {
  const reserve = deriveEmergencyReserveMicroUsdc(lastSeenAlgoUSDPrice)
  return usdcBaseUnits > reserve ? usdcBaseUnits - reserve : 0n
}

/**
 * `min(usdcBaseUnits, emergencyReserve)` — how much of THIS balance is actually
 * being held back. Display only: the gates read spendable, never this.
 *
 * The `min` is what keeps a disclosed breakdown honest. An account holding
 * $0.07 has $0.07 reserved, not $0.10 — quoting the constant would claim more
 * is held back than exists and leave the three displayed figures failing to
 * reconcile against the balance above them. Complement of
 * {@link deriveSpendableMicroUsdc} by construction, in every band:
 * `raw − reserved === spendable`.
 */
export function deriveReservedMicroUsdc(
  usdcBaseUnits: bigint,
  lastSeenAlgoUSDPrice: number | null,
): bigint {
  const reserve = deriveEmergencyReserveMicroUsdc(lastSeenAlgoUSDPrice)
  return usdcBaseUnits < reserve ? usdcBaseUnits : reserve
}

/** {@link deriveBalanceSplit}'s result — one balance, read four ways. */
export interface BalanceSplit {
  /** The carve-out this balance is measured against. */
  reserve: bigint
  /** What the account can actually spend. Every gate and displayed balance. */
  spendable: bigint
  /** `min(raw, reserve)` — what is held back OUT OF THIS BALANCE. */
  reserved: bigint
  /** `max(0, reserve − raw)` — what still has to arrive before `spendable`
   *  leaves zero. Zero once the balance clears the reserve. */
  shortfall: bigint
}

/**
 * Every figure a surface needs to describe one landed balance, derived together.
 *
 * Three surfaces ask the same four questions of a balance — the deposit modal's
 * reserve breakdown, and each of the two onboarding celebration variants — and
 * each of them used to (or would have) re-derived the set inline. Composing the
 * three derivations above once means the celebration's "$X to spend" and the
 * modal's "Spendable" row cannot disagree, and it gives the celebration's
 * variant boundary (`spendable > 0`) a directly testable seam.
 *
 * `shortfall` is the only figure not available above, and it is a clamp rather
 * than new arithmetic: unclamped it goes negative the moment the balance clears
 * the reserve, which is only safe while a caller reads it behind a
 * `spendable === 0n` check. Clamping here means it is safe to read anywhere.
 */
export function deriveBalanceSplit(
  usdcBaseUnits: bigint,
  lastSeenAlgoUSDPrice: number | null,
): BalanceSplit {
  const reserve = deriveEmergencyReserveMicroUsdc(lastSeenAlgoUSDPrice)
  return {
    reserve,
    spendable: usdcBaseUnits > reserve ? usdcBaseUnits - reserve : 0n,
    reserved: usdcBaseUnits < reserve ? usdcBaseUnits : reserve,
    shortfall: usdcBaseUnits < reserve ? reserve - usdcBaseUnits : 0n,
  }
}
