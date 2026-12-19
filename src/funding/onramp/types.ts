/**
 * Shared vocabulary for the card ("buy with fiat") on-ramp lane.
 *
 * The card lane currently opens Unifold directly. The provider id remains for
 * the disconnected Coinbase-selection helper, which is retained in case that
 * fallback is restored later.
 */

export type OnrampProviderId = 'unifold' | 'coinbase'

/**
 * What the on-ramp delivers to the user's Algorand address.
 *
 * `ALGO` is mandatory for a *fresh* account: it holds no ALGO and is not
 * opted into USDC, and Algorand rejects an asset transfer to a non-opted-in
 * account. The purchased ALGO pays for the opt-in, after which `use-autoswap`
 * sweeps the surplus into USDC.
 *
 * `USDC` is only valid once `balances.usdcOptedIn` is true, and is preferred
 * there because it lands the settlement asset directly — no router swap, no
 * slippage, no "Converting…" state.
 */
export type OnrampAsset = 'ALGO' | 'USDC'

/** The `beginDeposit` destination pair for a given {@link OnrampAsset}. */
export interface OnrampDestination {
  /** `'native'` for ALGO; the USDC ASA id as a decimal string otherwise. */
  destinationTokenAddress: string
  destinationTokenSymbol: OnrampAsset
}
