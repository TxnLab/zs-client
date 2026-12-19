/**
 * Dollar amounts as the approval card's field takes and shows them. USDC has
 * six decimals, and an app may ask for any number of base units, so nothing
 * here rounds an amount that is going to be sent.
 */

const USDC_DECIMALS = 6
const UNIT = 10n ** BigInt(USDC_DECIMALS)

// Under ten million dollars, up to six decimals; a bare "." is not an amount.
const AMOUNT_RE = /^(?:\d{1,7}(?:\.\d{0,6})?|\.\d{1,6})$/

/** Base units of USDC for what the user typed, or null when it is not an amount. */
export function parseUsdAmount(input: string): bigint | null {
  const text = input.trim().replace(/^\$/, '')
  if (!AMOUNT_RE.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  return BigInt(whole || '0') * UNIT + BigInt(fraction.padEnd(USDC_DECIMALS, '0') || '0')
}

/** `baseUnits` as dollars with at least two decimals and no digit dropped: "0.25", "5.00", "0.123456". */
export function formatUsdExact(baseUnits: bigint): string {
  const whole = baseUnits / UNIT
  const fraction = (baseUnits % UNIT)
    .toString()
    .padStart(USDC_DECIMALS, '0')
    .replace(/0{1,4}$/, '')
  return `${whole}.${fraction}`
}

/**
 * `baseUnits` as chat writes a dollar figure (cents from a dollar up, three
 * significant figures below, never fewer than two decimals), but rounded
 * DOWN: for a limit or a balance, which must not be quoted high. A maximum
 * rounded up would offer an amount Approve then refuses. "3.21", "0.123",
 * "0.00456", "0.000001", "0.50".
 */
export function formatUsdDown(baseUnits: bigint): string {
  if (baseUnits <= 0n) return '0.00'
  if (baseUnits >= UNIT) {
    const cents = baseUnits / 10_000n
    return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
  }
  const fraction = baseUnits.toString().padStart(USDC_DECIMALS, '0')
  const first = fraction.search(/[1-9]/)
  const kept = fraction.slice(0, Math.min(first + 3, USDC_DECIMALS)).replace(/0+$/, '')
  return `0.${kept.padEnd(2, '0')}`
}

/** `baseUnits` rounded UP to the cent, for a cost that is an estimate: never quoted low. */
export function formatUsdCeil(baseUnits: bigint): string {
  const cents = (baseUnits + 9_999n) / 10_000n
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
}

/**
 * µALGO as ALGO to three decimals, rounded UP: for ALGO that leaves the
 * account, which must not be quoted lower than it is.
 */
export function formatAlgoCeil(microalgos: bigint): string {
  const thousandths = (microalgos + 999n) / 1_000n
  return `${thousandths / 1_000n}.${(thousandths % 1_000n).toString().padStart(3, '0')}`
}
