/**
 * The session worker as the SDK's SolanaSigner, the Solana twin of
 * zs-signer.ts. The SDK's own solanaSigner holds the seed, so it can't run
 * here; both of its methods are one raw Ed25519 sign, which the worker does.
 */

import { type SolanaSigner, SignerAddressError } from '@txnlab/zerosignal'

/** Raw Ed25519 with the session's Solana key, over exactly the bytes given. */
export type SolanaSign = (message: Uint8Array) => Promise<Uint8Array>

export function zsSolanaSigner(address: string, sign: SolanaSign): SolanaSigner {
  // The SDK names the account it wants; the worker signs as one account only.
  const forAddress = async (addr: string, bytes: Uint8Array) => {
    if (addr !== address) throw new SignerAddressError(address, addr)
    return sign(bytes)
  }
  return {
    address,
    signBytes: forAddress,
    signTransactionMessage: forAddress,
  }
}
