/**
 * Sends a group Connect built and finds out whether it landed, telling the
 * three outcomes apart: it did, it never can, or this run cannot tell.
 *
 * `atc.execute` cannot tell them apart. It throws the same way for a group
 * algod refused, a send whose answer was lost, and a confirmation wait that
 * ran out, and only the first means nothing will move. Every group Connect
 * sends is valid for a few rounds only (./group-watch), so whatever the send
 * or the wait says, the group's own blocks settle it.
 *
 * A refusal counts as definite only when it answers the one attempt made: the
 * group must go through a client that sends it once (getAlgodClientNoRetry).
 * The app's usual client resends a POST on a 408, 413, 429 or 5xx, and the
 * resend can be refused for a reason of its own (a full pool, a fee
 * threshold) while the first attempt, whose answer a gateway lost, still
 * lands. A gateway or node between can resend by itself too, so a refusal no
 * earlier landing could have caused is still the second test (`refusal`).
 */
import type algosdk from 'algosdk'

import type { Network } from '../algorand/algod'
import { readBlockTxIds, readCheckedParams, withTimeout } from './chain'
import { watchGroup, type GroupRef, type GroupWatchDeps } from './group-watch'

export type SendStage = 'sending' | 'confirming'

export interface SendGroupDeps extends GroupWatchDeps {
  /**
   * The one algod the group is sent to, waited on and watched through. The
   * node is a setting another tab can change: blocks from a second node,
   * checked for its network or not, would prove nothing about the first. It
   * must send each request once (getAlgodClientNoRetry), or a refusal can be
   * a resend's answer.
   */
  algod: algosdk.Algodv2
  onStage?(stage: SendStage): void
}

/** Signing failed, so nothing was sent. The signer's error is the cause. */
export class GroupNotSentError extends Error {
  constructor(cause: unknown) {
    super('the group was not signed, so nothing was sent', { cause })
    this.name = 'GroupNotSentError'
  }
}

/** algod refused the group outright: it is in no pool, and nothing moved. */
export class GroupRejectedError extends Error {
  constructor(
    readonly status: number,
    /** algod's own words, for the log and for a test to pin. */
    readonly algodMessage: string,
    readonly txIds: string[],
  ) {
    super(`algod refused the group (${status}): ${algodMessage}`)
    this.name = 'GroupRejectedError'
  }
}

/** Every block the group could land in was read without it: it never can. */
export class GroupExpiredError extends Error {
  constructor(
    readonly txIds: string[],
    readonly lastValid: bigint,
  ) {
    super('the group did not land, and no longer can')
    this.name = 'GroupExpiredError'
  }
}

/**
 * Nothing this run read decides it. The group may have landed: a caller must
 * read nothing it would act on from a round before `lastValid`.
 */
export class GroupUndecidedError extends Error {
  constructor(
    readonly txIds: string[],
    readonly lastValid: bigint,
  ) {
    super('could not tell whether the group landed')
    this.name = 'GroupUndecidedError'
  }
}

// Long enough for a slow node; past it the send counts as lost, never as
// refused.
const SUBMIT_TIMEOUT_MS = 20_000
const WAIT_READ_TIMEOUT_MS = 8_000
// algod holds a wait for the next block open for up to a minute by itself.
const WAIT_BLOCK_TIMEOUT_MS = 15_000
// Shorter than a page read's: the watch reads up to a dozen times while the
// user waits, and a read that times out is only tried again a pause later.
const WATCH_READ_TIMEOUT_MS = 8_000

export async function sendAndConfirm(
  group: algosdk.AtomicTransactionComposer,
  deps: SendGroupDeps,
): Promise<{ confirmedRound: bigint; txIds: string[] }> {
  let signed: Uint8Array[]
  try {
    signed = await group.gatherSignatures()
  } catch (err) {
    throw new GroupNotSentError(err)
  }
  const txns = group.buildGroup().map((t) => t.txn)
  const ref: GroupRef = {
    txIds: txns.map((t) => t.txID()),
    firstValid: txns.reduce(
      (low, t) => (t.firstValid < low ? t.firstValid : low),
      txns[0].firstValid,
    ),
    lastValid: txns.reduce(
      (high, t) => (t.lastValid > high ? t.lastValid : high),
      txns[0].lastValid,
    ),
  }

  deps.onStage?.('sending')
  try {
    await withTimeout(deps.algod.sendRawTransaction(signed).do(), SUBMIT_TIMEOUT_MS)
  } catch (err) {
    const refused = refusal(err)
    if (refused) throw new GroupRejectedError(refused.status, refused.message, ref.txIds)
  }

  deps.onStage?.('confirming')
  const pending = await confirmedByPendingLookup(deps.algod, ref)
  if (pending !== null) return { confirmedRound: pending, txIds: ref.txIds }

  const verdict = await watchGroup(ref, deps)
  if (verdict.kind === 'confirmed') return { confirmedRound: verdict.round, txIds: ref.txIds }
  if (verdict.kind === 'expired') throw new GroupExpiredError(ref.txIds, ref.lastValid)
  throw new GroupUndecidedError(ref.txIds, ref.lastValid)
}

/**
 * The deps for `algod` on `network`: the watch checks each pass's node serves
 * the network the group was signed for, and reads blocks through that client.
 */
export function groupSendDeps(
  network: Network,
  algod: algosdk.Algodv2,
  onStage?: (stage: SendStage) => void,
): SendGroupDeps {
  return {
    algod,
    checkNetwork: async () => {
      await readCheckedParams(network, WATCH_READ_TIMEOUT_MS, algod)
    },
    blockTxIds: (round) => readBlockTxIds(round, WATCH_READ_TIMEOUT_MS, algod),
    pause: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now: () => performance.now(),
    onStage,
  }
}

/**
 * algod's refusal of the group, or null when the failure leaves open that the
 * group (or an earlier attempt at it) reached a pool.
 *
 * algosdk throws its URLTokenBaseHTTPError for any HTTP error, with `status`
 * and a `response` whose `text` is algod's JSON body; a network failure has
 * neither. Not definite, beside 5xx and no status at all:
 * - 408, 413, 429: what a gateway answers, which can follow a resend of its
 *   own after an earlier attempt landed;
 * - "already in ledger" / "already in pool": the group, or that earlier
 *   attempt, is in;
 * - "overlapping lease": a group holding the same lease is in, maybe this one;
 * - "txn dead": what a resend of a group that already landed can meet once the
 *   window has passed, and what a node behind the one that took the group
 *   answers for a window it has not reached.
 */
function refusal(err: unknown): { status: number; message: string } | null {
  if (typeof err !== 'object' || err === null) return null
  const e = err as {
    status?: unknown
    message?: unknown
    response?: { status?: unknown; text?: unknown }
  }
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.response?.status === 'number'
        ? e.response.status
        : null
  if (status === null || status < 400 || status > 499) return null
  if (status === 408 || status === 413 || status === 429) return null
  const message = algodMessage(e.response?.text) ?? (typeof e.message === 'string' ? e.message : '')
  const seen = `${typeof e.message === 'string' ? e.message : ''}\n${message}`.toLowerCase()
  for (const ambiguous of [
    'already in ledger',
    'already in pool',
    'overlapping lease',
    'txn dead',
  ]) {
    if (seen.includes(ambiguous)) return null
  }
  return { status, message }
}

function algodMessage(text: unknown): string | null {
  if (typeof text !== 'string') return null
  try {
    const body = JSON.parse(text) as unknown
    if (typeof body === 'object' && body !== null) {
      const message = (body as { message?: unknown }).message
      if (typeof message === 'string' && message !== '') return message
    }
  } catch {
    // Not JSON: a gateway's page. The error's own message stands.
  }
  return null
}

/**
 * The round algod's pending lookup says the group confirmed in, or null.
 * Trusted when it names a round, since a node only says so of a block it has;
 * never when it does not, since on a load-balanced endpoint the node asked may
 * not be the one that took the group. Gives up once the node it reads has
 * passed the group's window, and the watch decides from there.
 */
async function confirmedByPendingLookup(
  algod: algosdk.Algodv2,
  ref: GroupRef,
): Promise<bigint | null> {
  const txId = ref.txIds[0]
  try {
    let round = (await withTimeout(algod.status().do(), WAIT_READ_TIMEOUT_MS)).lastRound
    // Bounded, so a node that never moves on cannot hold the run.
    const steps = Number(ref.lastValid - ref.firstValid) + 3
    for (let step = 0; step < steps; step++) {
      try {
        const info = await withTimeout(
          algod.pendingTransactionInformation(txId).do(),
          WAIT_READ_TIMEOUT_MS,
        )
        const confirmed = info.confirmedRound
        if (
          typeof confirmed === 'bigint' &&
          confirmed >= ref.firstValid &&
          confirmed <= ref.lastValid
        ) {
          return confirmed
        }
        // Dropped from that node's pool; another node's may still hold it.
        if (info.poolError) return null
      } catch {
        // Absent from the node asked, which may not be the one that took it.
      }
      if (round > ref.lastValid) return null
      const after = (await withTimeout(algod.statusAfterBlock(round).do(), WAIT_BLOCK_TIMEOUT_MS))
        .lastRound
      if (after <= round) return null
      round = after
    }
    return null
  } catch {
    return null
  }
}
