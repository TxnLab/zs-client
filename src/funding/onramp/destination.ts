import { resolveUsdcAssetId } from '../../algorand/escrow'
import type { OnrampAsset, OnrampDestination } from './types'

/** Unifold addresses a chain's native asset as the literal string `native`. */
const NATIVE_TOKEN_ADDRESS = 'native'

/**
 * Map an {@link OnrampAsset} to the `destinationToken*` pair `beginDeposit`
 * wants.
 *
 * The USDC asset id comes from the escrow contract's global state rather than
 * a constant, so the on-ramp always funds the exact asset the escrow locks and
 * disburses. `resolveUsdcAssetId` is async but memoised per process
 * (`resolveEscrowGlobals`), so calling this from a click handler is cheap
 * after the first hit.
 */
export async function resolveOnrampDestination(asset: OnrampAsset): Promise<OnrampDestination> {
  if (asset === 'ALGO') {
    return { destinationTokenAddress: NATIVE_TOKEN_ADDRESS, destinationTokenSymbol: 'ALGO' }
  }
  const assetId = await resolveUsdcAssetId()
  return { destinationTokenAddress: assetId.toString(), destinationTokenSymbol: 'USDC' }
}

/**
 * Which asset the on-ramp should deliver, given what the account can receive.
 *
 * An account that has not opted into USDC *cannot* be sent USDC — Algorand
 * rejects the asset transfer — and it cannot opt in without ALGO to pay the
 * fee and the per-asset minimum balance. So an un-opted-in account must buy
 * ALGO and let `use-autoswap` bootstrap from there. Once opted in, USDC lands
 * directly and skips the swap entirely.
 */
export function assetForAccount(usdcOptedIn: boolean | undefined): OnrampAsset {
  return usdcOptedIn ? 'USDC' : 'ALGO'
}
