/**
 * Per-turn settlement fee math for the payer-net cost meter. Under the
 * additive-fee model the receipt's `amount_charged` is the operator's net take
 * and the payer additionally pays `netFee = amountCharged × feeBps / 10000`.
 * The HAY fee discount is retired, so `netFee == grossFee` — there is no
 * discount term.
 *
 * The rate `feeBps` is the contract's `protocolFeeBps` global, read
 * address-independently via `useProtocolFeeBps` (the effective discount is 0
 * for every account, so there is no per-payer rate to resolve). A specific
 * ticket is charged the rate snapshotted onto its box at `open()`, and the two
 * agree while the contract's fee is stable.
 */

/** Protocol fee basis-points denominator. */
const BPS_DENOMINATOR = 10_000n

export interface NetFee {
  /** `amountCharged × feeBps / 10000` — the protocol fee. */
  grossFeeMicroUsdc: number
  /** Fee actually paid by the payer to the treasury. Equal to
   *  `grossFeeMicroUsdc` (the HAY fee discount is retired). */
  netFeeMicroUsdc: number
  /** Payer's total out-of-pocket = `amountCharged + netFee`. */
  payerTotalMicroUsdc: number
}

/**
 * Pure fee math matching the contract's `finalizeSettlement` integer
 * arithmetic. Inputs are non-negative microUSDC integers and basis-point
 * values; outputs use the same floor-division semantics as TEAL so the client
 * number matches what the chain settled.
 */
export function computeNetFee(input: { amountChargedMicroUsdc: number; feeBps: number }): NetFee {
  const { amountChargedMicroUsdc, feeBps } = input
  if (!Number.isFinite(amountChargedMicroUsdc) || amountChargedMicroUsdc < 0) {
    return { grossFeeMicroUsdc: 0, netFeeMicroUsdc: 0, payerTotalMicroUsdc: 0 }
  }
  const amount = BigInt(Math.trunc(amountChargedMicroUsdc))
  const grossFee = (amount * BigInt(feeBps)) / BPS_DENOMINATOR
  // No discount: netFee == grossFee.
  const netFee = grossFee
  return {
    grossFeeMicroUsdc: Number(grossFee),
    netFeeMicroUsdc: Number(netFee),
    payerTotalMicroUsdc: Number(amount + netFee),
  }
}
