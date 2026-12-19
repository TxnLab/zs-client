/**
 * Bridge from the auth-side Signer (session worker; ed25519 raw-signature
 * primitive) to algosdk's TransactionSigner (msgpack-encoded signed-txn
 * bytes), so the passkey-derived account can sign the payer's own escrow and
 * funding transactions.
 *
 * The adapter is single-account: every requested index is signed as the
 * provided address. That is the account whose key signs, which need not be the
 * transaction's sender: for a sender rekeyed to it, algosdk's attachSignature
 * records it as the signed transaction's `sgnr`, which is what algod checks
 * against the sender's auth-addr.
 */

import type { TransactionSigner } from 'algosdk'

import type { Signer } from '../auth/sign-submit'

/**
 * Produce a TransactionSigner that signs each requested transaction by
 *
 *   1. asking `signer` for an Ed25519 signature over `txn.bytesToSign()`,
 *   2. attaching that signature via `txn.attachSignature(address, sig)`.
 *
 * The msgpack-encoded signed-txn bytes returned by attachSignature are
 * what algosdk's submission and decode paths expect — that's the
 * TransactionSigner contract per algosdk types.
 *
 * Throws synchronously if `address` is empty (cheap precondition; the worker
 * call would otherwise produce a signed-but-unattachable result). All other
 * errors propagate from the underlying signer.
 */
export function makeAccountTransactionSigner(signer: Signer, address: string): TransactionSigner {
  if (!address) {
    throw new Error('makeAccountTransactionSigner: address is required')
  }
  return async (txnGroup, indexes) => {
    const out: Uint8Array[] = new Array(indexes.length)
    for (let j = 0; j < indexes.length; j++) {
      const txn = txnGroup[indexes[j]]
      const bytesToSign = txn.bytesToSign()
      const sig = await signer.sign(bytesToSign)
      out[j] = txn.attachSignature(address, sig)
    }
    return out
  }
}
