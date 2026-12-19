// The Client a paid request goes through, for the turns that pay from the
// unlocked session: text rounds (pipeline.ts) and image turns
// (image-client.ts). A turn takes the session once, then asks for the Client
// at each request, so a lock mid-turn ends the next request unpaid and a
// settings change reaches it.

import { ZsError, type Stream } from '@txnlab/zerosignal'

import { fromZsError, ZsServerError } from './error-catalog.ts'
import {
  getActiveZsSession,
  tabZsClientSlot,
  ZsSessionClosedError,
  type ZsClient,
  type ZsSession,
} from './zs-client.ts'

/** The refusal a turn ends with when no profile is unlocked to pay from. */
export function lockedError(): ZsServerError {
  return new ZsServerError({ code: 'chat_unauthenticated', message: 'no unlocked session' })
}

/** The session a turn pays from; throws the locked refusal when there is none. */
export function turnSession(): ZsSession {
  const session = getActiveZsSession()
  if (session === null) throw lockedError()
  return session
}

/**
 * Reports stream's escrow submit once it has returned, whatever its kind.
 * Call it once the stream's events loop has ended, thrown or not. A
 * single-body reply is settled after it is handed over, so no
 * settle.submitted event reports that submit; wait reports both kinds of reply.
 */
export function reportSettle(
  stream: Stream,
  report: (settle: { ticketId: string; txId: string }) => void,
): void {
  stream.wait().then(
    ({ settlement: s }) => {
      if (s.txId !== '') report({ ticketId: s.ticketId, txId: s.txId })
    },
    () => {},
  )
}

/**
 * The Client one request of session's turn pays through: the one the slot
 * holds, or its replacement after a settings change.
 */
export async function requestClient(session: ZsSession, signal: AbortSignal): Promise<ZsClient> {
  if (getActiveZsSession() !== session) throw lockedError()
  try {
    return await tabZsClientSlot().get(session, signal)
  } catch (err) {
    if (err instanceof ZsSessionClosedError) throw lockedError()
    if (err instanceof ZsError) throw fromZsError(err)
    if (signal.aborted) throw err
    // The Client couldn't read the escrow config from algod. Every
    // candidate would meet the same algod, so this ends the turn.
    throw new ZsServerError({
      code: 'algorand_payment_failed',
      message: err instanceof Error ? err.message : String(err),
    })
  }
}
