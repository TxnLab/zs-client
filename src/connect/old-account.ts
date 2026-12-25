/**
 * Whether the site asking still has an account an earlier version gave it.
 * Connecting again makes a grant and leaves that account as it is, so the
 * popup says there is money in it to get back.
 */
import type { Network } from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { listConnected } from './app-store'
import { readAccount } from './chain'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'

/**
 * USDC in the accounts this device recorded for `origin`; 0n when there is
 * none or it can't be read, since this is only ever a mention.
 */
export async function readOldAccountUsdc(args: {
  client: ConnectCodecClient
  credentialId: string | null
  mainAddress: string
  network: Network
  origin: string
}): Promise<bigint> {
  if (args.credentialId === null) return 0n
  try {
    const { store } = await connectCodecs(args.client, args.mainAddress)
    const { cards } = await listConnected(args.credentialId, store)
    const ids = { usdcAssetId: await resolveUsdcAssetId(), escrowAppId: resolveEscrowAppId() }
    const held = await Promise.all(
      cards
        .filter((card) => card.origin === args.origin && card.network === args.network)
        .map((card) => readAccount(card.cardAddress, ids).then((a) => a.usdc ?? 0n)),
    )
    return held.reduce((sum, usdc) => sum + usdc, 0n)
  } catch {
    return 0n
  }
}
