import { mbrPoolState, type MbrPoolState } from '@txnlab/zerosignal'

import { getAlgodClient, getAlgorandClient } from '../algorand/algod'
import {
  composeCloseDeposit,
  composeWithdrawMbr,
  resolvePayerDeposit,
  resolveTicketMbr,
  resolveUsdcAssetId,
} from '../algorand/escrow'
import { makeAccountTransactionSigner } from '../algorand/signer'
import type { Signer } from '../auth/sign-submit'

export interface AccountBalances {
  algoMicroalgos: bigint
  usdcOptedIn: boolean
  usdcBaseUnits: bigint
}

export async function readAccountBalances(address: string): Promise<AccountBalances> {
  const usdcAssetId = await resolveUsdcAssetId()
  const algod = getAlgodClient()
  const info = await algod.accountInformation(address).do()
  const holding = info.assets?.find((a) => BigInt(a.assetId) === usdcAssetId)
  return {
    algoMicroalgos: BigInt(info.amount),
    usdcOptedIn: holding !== undefined,
    usdcBaseUnits: holding ? BigInt(holding.amount) : 0n,
  }
}

export async function submitUsdcOptIn(
  signer: Signer,
  address: string,
): Promise<{ txid: string; confirmedRound: bigint }> {
  const usdcAssetId = await resolveUsdcAssetId()
  const algorand = getAlgorandClient()
  const userSigner = makeAccountTransactionSigner(signer, address)

  const result = await algorand
    .newGroup()
    .addAssetOptIn({
      sender: address,
      assetId: usdcAssetId,
      signer: userSigner,
      note: 'usdc opt-in',
    })
    .send()

  return {
    txid: result.txIds[0],
    confirmedRound: result.confirmations[0].confirmedRound!,
  }
}

export async function sendUsdcTo(
  signer: Signer,
  fromAddress: string,
  toAddress: string,
  baseUnits: bigint,
): Promise<{ txid: string; confirmedRound: bigint }> {
  const usdcAssetId = await resolveUsdcAssetId()
  const algorand = getAlgorandClient()
  const userSigner = makeAccountTransactionSigner(signer, fromAddress)

  const result = await algorand
    .newGroup()
    .addAssetTransfer({
      sender: fromAddress,
      receiver: toAddress,
      assetId: usdcAssetId,
      amount: baseUnits,
      signer: userSigner,
    })
    .send()

  return {
    txid: result.txIds[0],
    confirmedRound: result.confirmations[0].confirmedRound!,
  }
}

export type { MbrPoolState }

/** Reads the payer's prepaid-MBR-pool state (deposit + reserved/available). */
export async function readMbrPool(address: string): Promise<MbrPoolState> {
  const [dep, ticketMbr] = await Promise.all([resolvePayerDeposit(address), resolveTicketMbr()])
  return mbrPoolState(ticketMbr, dep)
}

/** Reclaims `microalgos` of unreserved pool headroom back to the payer. */
export async function withdrawMbrDeposit(
  signer: Signer,
  address: string,
  microalgos: bigint,
): Promise<string> {
  const txSigner = makeAccountTransactionSigner(signer, address)
  return composeWithdrawMbr(address, microalgos, txSigner)
}

/** Closes the pool + opts out, refunding the balance + local-schema MBR.
 *  The contract reverts while any ticket (incl. frozen) is still live. */
export async function closeMbrDeposit(signer: Signer, address: string): Promise<string> {
  const txSigner = makeAccountTransactionSigner(signer, address)
  return composeCloseDeposit(address, txSigner)
}

const ALGO_DECIMALS = 6
const USDC_DECIMALS = 6

export function formatAlgo(microalgos: bigint, fractionDigits = 4): string {
  return formatBaseUnits(microalgos, ALGO_DECIMALS, fractionDigits)
}

/**
 * Format ALGO showing at least `minFractionDigits` decimals (default 1), but
 * extending precision for amounts too small to register at that width so a
 * non-zero value never renders as "0.0". "Force one decimal, then for values
 * below it show as many leading zeros as it takes to reach the first non-zero
 * digit": 2 → "2.0", 2.5 → "2.5", 0.05 → "0.05", 0.004 → "0.004". General
 * enough to reuse anywhere a tiny ALGO amount would otherwise vanish.
 */
export function formatAlgoSignificant(microalgos: bigint, minFractionDigits = 1): string {
  const digits = significantFractionDigits(microalgos, ALGO_DECIMALS, minFractionDigits)
  return formatBaseUnits(microalgos, ALGO_DECIMALS, digits, false)
}

/**
 * Display strings for a sub-minimum deposit — what was received, what's still
 * needed, and the floor — with three guarantees the naive `formatAlgo` can't give:
 *
 *   • **remaining rounds UP**, so following "send X more" always clears the
 *     floor — a truncated remainder could leave the user short by dust;
 *   • **received is the complement** (`min − remaining`), so received + remaining
 *     always read as exactly the minimum — e.g. "2.0" + "1.0" = "3", never a
 *     total that visibly disagrees; and
 *   • **both share one precision** — one decimal, widened just enough to reveal
 *     the first significant digit of whichever side is small (a 0.05-ALGO
 *     shortfall shows "0.05" / "2.95", not "0.1" / "2.9"). See
 *     {@link formatAlgoSignificant}.
 *
 * The minimum is passed in (the displayed guidance number, not the enforced
 * floor — see DEPOSIT_LANE_MIN_MICROALGOS) and is a whole number of ALGO,
 * so `minimum` stays clean: "5".
 */
export function formatDepositShortfall(
  receivedMicroalgos: bigint,
  minMicroalgos: bigint,
  minFractionDigits = 1,
): { received: string; remaining: string; minimum: string } {
  const shortfall = minMicroalgos - receivedMicroalgos
  const digits = Math.max(
    significantFractionDigits(receivedMicroalgos, ALGO_DECIMALS, minFractionDigits),
    significantFractionDigits(shortfall, ALGO_DECIMALS, minFractionDigits),
  )
  const step = 10n ** BigInt(ALGO_DECIMALS - digits)
  const remainingMicro = ((shortfall + step - 1n) / step) * step
  const receivedMicro = minMicroalgos - remainingMicro
  return {
    received: formatBaseUnits(receivedMicro, ALGO_DECIMALS, digits, false),
    remaining: formatBaseUnits(remainingMicro, ALGO_DECIMALS, digits, false),
    minimum: formatAlgo(minMicroalgos),
  }
}

export function formatUsdc(baseUnits: bigint, fractionDigits = 2): string {
  return formatBaseUnits(baseUnits, USDC_DECIMALS, fractionDigits)
}

/**
 * `formatUsdc` strips trailing zeros ("9,999.7", "0"), which is right for a
 * one-off figure and wrong for a money column: the cents jitter as the balance
 * changes, and a stack of amounts stops reading as a sum. Pads back to exactly
 * two fractional digits.
 *
 * Shared by every surface that shows a USDC amount in a fixed cents column —
 * the sidebar account row, the profile-menu header, and the balance breakdown —
 * so the three cannot drift apart in how they round.
 */
export function padCents(s: string): string {
  const dot = s.indexOf('.')
  if (dot === -1) return `${s}.00`
  const have = s.length - dot - 1
  return have >= 2 ? s : s + '0'.repeat(2 - have)
}

/** `$` + {@link formatUsdc} at a fixed two-decimal width. The money-column form. */
export function formatUsdcAmount(baseUnits: bigint): string {
  return `$${padCents(formatUsdc(baseUnits, 2))}`
}

/**
 * A SHORTFALL in the money-column form: rounded UP to the cent, and never below
 * one cent. The same guarantee {@link formatDepositShortfall} gives the ALGO
 * side, for the same reason — an amount the user is told to send has to clear
 * the bar when they send it.
 *
 * {@link formatUsdcAmount} truncates (see {@link formatBaseUnits}), so a
 * $0.034999 gap renders "$0.03" and following it leaves the balance a hair
 * short with nothing spendable — and since a sub-reserve balance is whatever an
 * ALGO swap happened to yield, that is the common case, not a hairline. The
 * one-cent floor covers the exact-reserve boundary, where the true gap is zero
 * but nothing is spendable yet: "add $0.00" is not an instruction.
 */
export function formatUsdcShortfall(baseUnits: bigint): string {
  const cents = baseUnits > 0n ? (baseUnits + 9_999n) / 10_000n : 0n
  return formatUsdcAmount((cents > 0n ? cents : 1n) * 10_000n)
}

/**
 * How many fractional digits to display so a non-zero value is never hidden:
 * `minFractionDigits` when the value is large enough to show at that width,
 * otherwise the position of its first non-zero fractional digit. Zero (or a
 * whole number) → `minFractionDigits`; only amounts below the min-width
 * threshold widen, so 2.000001 stays 1 digit while 0.000001 widens to 6.
 */
function significantFractionDigits(
  baseUnits: bigint,
  decimals: number,
  minFractionDigits: number,
): number {
  const abs = baseUnits < 0n ? -baseUnits : baseUnits
  // Smallest amount representable at the minimum width (0.1 when min = 1).
  const minWidthStep = 10n ** BigInt(decimals - minFractionDigits)
  if (abs === 0n || abs >= minWidthStep) return minFractionDigits
  const frac = (abs % 10n ** BigInt(decimals)).toString().padStart(decimals, '0')
  return Math.max(minFractionDigits, frac.search(/[^0]/) + 1)
}

function formatBaseUnits(
  baseUnits: bigint,
  decimals: number,
  fractionDigits: number,
  stripTrailingZeros = true,
): string {
  const divisor = 10n ** BigInt(decimals)
  const whole = baseUnits / divisor
  const remainder = baseUnits % divisor
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (fractionDigits <= 0) return wholeStr
  const remainderStr = remainder.toString().padStart(decimals, '0')
  const sliced = remainderStr.slice(0, fractionDigits)
  const frac = stripTrailingZeros ? sliced.replace(/0+$/, '') : sliced
  return frac.length === 0 ? wholeStr : `${wholeStr}.${frac}`
}
