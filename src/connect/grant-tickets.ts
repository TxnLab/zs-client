/**
 * A grant's tickets that are past their deadline and still open. The site's
 * key holds no ALGO, so it can't end one whose node vanished, and until someone
 * does, it keeps its price and a slot. Anyone may send the call that ends one;
 * here the grant's owner does, and the money returns to the grant.
 */
import { type OwnedGrantTicket, algorandGrantOwner, retryingAlgod } from '@txnlab/zerosignal'
import type { TransactionSigner } from 'algosdk'

import { type Network, resolveAlgodConfig } from '../algorand/algod'
import { resolveEscrowAppId } from '../algorand/escrow-app-id'
import { makeAccountTransactionSigner } from '../algorand/signer'
import { ConnectChainReadError, withTimeout } from './chain'
import { raiseRevokeFloor } from './revoke-floor'

const READ_TIMEOUT_MS = 15_000

/**
 * How long the endings may take in all. The popup hands the app its token
 * after them, and a switch-off waits for them with the rest still to bring
 * back, so a node that stops answering must not hold either up for long. One
 * that answers confirms them in a round or two.
 */
export const END_TIMEOUT_MS = 20_000

/**
 * More minimum fees than any lapse pays. The dearest pays ten: for itself, its
 * payments, and the budget to bring the operator's and the node's revenue rings
 * up from weeks ago.
 */
export const MAX_LAPSE_FEES = 12n

// The SDK's own client: its calls set a deadline the app's usual client drops,
// and it says whether a refused call was sent more than once.
function sdkAlgod() {
  const { endpoint, token } = resolveAlgodConfig()
  return retryingAlgod({ endpoint, token })
}

/** The grant's tickets past their deadline, with the call that ends each. */
export async function readOverdueTickets(args: {
  owner: string
  grantId: string
}): Promise<OwnedGrantTicket[]> {
  const read = async () => {
    const grants = await algorandGrantOwner({
      algod: sdkAlgod(),
      appId: resolveEscrowAppId(),
      owner: args.owner,
    })
    return grants.tickets(args.grantId)
  }
  const tickets = await withTimeout(read(), READ_TIMEOUT_MS)
  return tickets.filter((t) => t.verdict === 'refundInactive' || t.verdict === 'settleLapsed')
}

/**
 * `signer`, but for a transaction whose fee is over `maxFee`. The SDK takes
 * the minimum fee from the node again for each ending, so the figure the caller
 * checked, and may have shown, is not the one that would be paid.
 */
function feeCapped(signer: TransactionSigner, maxFee: bigint): TransactionSigner {
  return (txns, indexes) => {
    for (const i of indexes) {
      const { fee } = txns[i]
      if (fee > maxFee) {
        throw new ConnectChainReadError(`ending a request would cost ${fee} µALGO in fees`)
      }
    }
    return signer(txns, indexes)
  }
}

/**
 * Ends each ticket in a transaction of its own, all at once, and raises the
 * account's floor past them. Resolves to how many ended; throws the first
 * failure only when none did. A refund pays `minFee` and no more.
 */
export async function endTickets(args: {
  network: Network
  owner: string
  sign: (message: Uint8Array) => Promise<Uint8Array>
  /** Checked (`checkedMinFee`), and what any cost shown was worked out from. */
  minFee: bigint
  tickets: readonly OwnedGrantTicket[]
}): Promise<number> {
  if (args.tickets.length === 0) return 0
  const algod = sdkAlgod()
  const lapses = args.tickets.some((t) => t.verdict === 'settleLapsed')
  const stop = new AbortController()
  const timer = setTimeout(
    () => stop.abort(new ConnectChainReadError('algod did not answer in time')),
    END_TIMEOUT_MS,
  )
  let ends: PromiseSettledResult<string>[]
  try {
    const grants = await algorandGrantOwner(
      {
        algod,
        appId: resolveEscrowAppId(),
        owner: args.owner,
        signer: {
          address: args.owner,
          signTransactions: feeCapped(
            makeAccountTransactionSigner({ sign: args.sign }, args.owner),
            lapses ? args.minFee * MAX_LAPSE_FEES : args.minFee,
          ),
        },
      },
      stop.signal,
    )
    ends = await Promise.allSettled(args.tickets.map((t) => grants.endTicket(t, stop.signal)))
  } finally {
    clearTimeout(timer)
  }
  const failure = ends.find((e) => e.status === 'rejected')
  const ended = ends.filter((e) => e.status === 'fulfilled').length
  if (ended === 0 && failure !== undefined) throw failure.reason
  // An ending reports no round. This one is at or past every ending, since the
  // SDK resolves once its client has seen each confirm.
  try {
    const { lastRound } = await withTimeout(algod.status().do(), READ_TIMEOUT_MS)
    raiseRevokeFloor(args.network, args.owner, lastRound)
  } catch {
    // The next read may then show a ticket that has just ended.
  }
  return ended
}
