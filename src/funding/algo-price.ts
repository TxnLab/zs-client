/**
 * Last-seen ALGO/USD price, persisted per device.
 *
 * The tiered low-balance gate sizes its USDC emergency reserve against the
 * USDC→ALGO unfreeze deficit, which needs an ALGO/USD rate to price.
 * Every `/reserve` response already carries `algoUSDPrice`
 * (`ReserveResult.algoUSDPrice`, 0 when the node omits it), so we snapshot it
 * here on each reserve — zero extra network calls — and read it back from both
 * the composer-side derivation and the imperative post-reserve check.
 *
 * A fixed localStorage key holds the last non-zero rate as a plain number
 * string. Cold start (nothing persisted yet) returns `null`; the reserve
 * derivation falls back to `FIXED_MIN_USDC_RESERVE_MICROUSDC` in that case, so
 * the persisted rate only ever tightens the peg above the floor.
 *
 * SSR-safe: every read/write guards `typeof window`. Write failures (private
 * mode, quota) degrade silently — the reserve just falls back to the floor.
 */

export const ALGO_USD_PRICE_STORAGE_KEY = 'hayai:algo-usd-price:v1'

function safeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/**
 * Persist the ALGO/USD rate from a reserve response. Ignores non-finite and
 * non-positive values (0 = node omitted the price; negatives are nonsense), so
 * the stored rate is always a usable positive number.
 */
export function recordAlgoUSDPrice(price: number): void {
  if (!Number.isFinite(price) || price <= 0) return
  const ls = safeLocalStorage()
  if (!ls) return
  try {
    ls.setItem(ALGO_USD_PRICE_STORAGE_KEY, String(price))
  } catch {
    // Ignore write failures — the derivation falls back to the floor.
  }
}

/**
 * The last-seen ALGO/USD rate, or `null` at cold start (nothing persisted or a
 * corrupt/invalid value). Callers treat `null` as "no peg, use the floor".
 */
export function getLastSeenAlgoUSDPrice(): number | null {
  const ls = safeLocalStorage()
  if (!ls) return null
  let raw: string | null
  try {
    raw = ls.getItem(ALGO_USD_PRICE_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}
