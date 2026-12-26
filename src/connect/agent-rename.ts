/** Giving one of the user's own grants another name, on this device and through sync. */
import type { Network } from '../algorand/network'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { grantNamesChanged, saveGrantName } from './agent-names'
import { connectCodecs, type ConnectCodecClient } from './connect-codecs'

export async function renameGrant(
  args: {
    client: ConnectCodecClient
    mainAddress: string
    credentialId: string
    network: Network
    grantId: string
  },
  name: string,
): Promise<void> {
  const { store } = await connectCodecs(args.client, args.mainAddress)
  const ref = {
    network: args.network,
    escrowAppId: resolveEscrowAppId().toString(),
    grantId: args.grantId,
  }
  await saveGrantName(args.credentialId, ref, { name }, store)
  grantNamesChanged()
}
