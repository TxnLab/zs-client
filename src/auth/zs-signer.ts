/**
 * The session worker as the SDK's Signer. The root key never leaves the
 * worker, so the SDK's own xhdSigner, which holds it, can't run here; this
 * forwards each signature to the worker instead and signs the same bytes the
 * same way.
 */

import { type Signer as ZsSigner, SignerAddressError } from '@txnlab/zerosignal'

import { makeAccountTransactionSigner } from '../algorand/signer'
import type { Signer } from './sign-submit'

export function zsSigner(address: string, signer: Required<Signer>): ZsSigner {
  return {
    address,
    // The SDK names the account it wants; a worker signs as one account
    // only, so any other is refused, as xhdSigner refuses it.
    async signBytes(addr, msg) {
      if (addr !== address) throw new SignerAddressError(address, addr)
      return signer.signBytes(msg)
    },
    signTransactions: makeAccountTransactionSigner(signer, address),
  }
}
