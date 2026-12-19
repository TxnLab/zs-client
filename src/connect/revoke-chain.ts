/**
 * A revoke's reads and sends in the app (./revoke): the session worker signs as
 * the user's account, the card and the tombstone key, and the app's algod
 * setting and escrow config name the chain.
 *
 * It works on the row's own origin, generation and card, never on a
 * generation walk: a revoke finishes the generation the row names, and the
 * keys must derive that very card.
 */
import algosdk from 'algosdk'

import {
  getAlgodClient,
  getAlgodClientNoRetry,
  resolveAlgodConfig,
  type Network,
} from '../algorand/algod'
import { resolveUsdcAssetId } from '../algorand/escrow'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import type { ConnectSignKey } from '../auth/worker-protocol'
import type { Signer } from '../auth/sign-submit'
import { cardSigner, type CardSignClient } from './card-signer'
import type { GenerationKeys } from './generation'
import { RevokeReadRefusedError, type RevokeDeps } from './revoke'
import { revokeDeps } from './revoke-deps'
import type { FloorStorage } from './revoke-floor'

export interface RevokeChainArgs {
  origin: string
  generation: number
  /** The row's card, as the device's list recorded it. */
  cardAddress: string
  /** The user's account: the session's, when the row was read. */
  mainAddress: string
  /** The row's network; the app's algod setting must serve it. */
  network?: Network
  client: CardSignClient & {
    connectSign(
      origin: string,
      generation: number,
      message: Uint8Array,
      key?: ConnectSignKey,
    ): Promise<Uint8Array>
    connectKeys(origin: string, generation: number): Promise<GenerationKeys>
    status(): Promise<{ publicKey: Uint8Array | null }>
  }
  /** Signs as the user's account. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
  storage?: FloorStorage | null
}

export function revokeChainDeps(args: RevokeChainArgs): Omit<RevokeDeps, 'onStage'> {
  const { origin, generation, client, mainAddress } = args
  const network = args.network ?? resolveAlgodConfig().network
  // The worker signs as this key only under its rule (./tombstone-rule).
  const tombstone: Signer = {
    sign: (message) => client.connectSign(origin, generation, message, 'tombstone'),
  }
  return revokeDeps({
    network,
    mainAddress,
    cardAddress: args.cardAddress,
    algod: () => getAlgodClient(),
    sendAlgod: () => getAlgodClientNoRetry(),
    ids: async () => ({
      usdcAssetId: await resolveUsdcAssetId(),
      escrowAppId: resolveEscrowAppId(),
    }),
    checkAccount: async () => {
      const { publicKey } = await client.status()
      if (publicKey === null || algosdk.encodeAddress(publicKey) !== mainAddress) {
        throw new RevokeReadRefusedError('account-changed')
      }
    },
    keys: () => client.connectKeys(origin, generation),
    signers: {
      main: { sign: args.sign },
      card: cardSigner(client, origin, generation),
      tombstone,
    },
    storage: args.storage,
  })
}
