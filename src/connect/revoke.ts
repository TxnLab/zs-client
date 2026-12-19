/**
 * Switching an app off: the order a revoke's reads and groups run in, from
 * one read of the user's account, the card and the generation's tombstone
 * (./revoke-plan) to the money back.
 *
 * Idempotent. Every run plans from the chain only what the chain still lacks,
 * so the same call starts a revoke, retries one, finishes one another tab or
 * device half-did, and brings back what a ticket held once it settles.
 *
 * The app must not be able to stop the record being written. It holds the
 * card's key until the card's rekey lands, so it can make any group holding
 * that leg fail, every time: spend from the card, rekey it, close it. So the
 * first kill holds the card's leg, and the second, after a first that was
 * refused or expired, is sent again as the tombstone's legs alone, whatever
 * the card then looks like. Once the tombstone is written one more group tries
 * the card alone; if that fails too the revoke still stands, and the row
 * offers the button again.
 *
 * A kill that loses a race with another's (the contract refuses a second
 * `setTombstone`: `tombstone exists`) arrives here as refused like any other.
 * A refusal raises no floor, so the read after it finds the record only from
 * a node that has it: after another tab's kill, whose floor this one shares,
 * it does. After another device's it may not, and the record-only kill is
 * then refused in turn and the run throws; the next run finishes the job.
 *
 * Nothing is planned from a read that could predate a group this run (or
 * another tab) sent: each group raises the floor (./revoke-floor), and the
 * next read waits for a node at or past it.
 *
 * No I/O here: the reads and sends arrive as `RevokeDeps` (./revoke-chain).
 */
import type { CardClass } from './card-state'
import {
  RevokeRefusedError,
  assertRevokeAffordable,
  planKill,
  planSweep,
  revokeRowState,
  type KillPlan,
  type RevokeRefusal,
  type RevokeRowState,
  type RevokeSnapshot,
  type SweepPlan,
} from './revoke-plan'
import {
  GroupExpiredError,
  GroupRejectedError,
  GroupUndecidedError,
  type SendStage,
} from './send-group'

export type RevokeStage = 'checking' | 'switching-off' | 'confirming' | 'returning'

/**
 * The read cannot be for this revoke: the session holds another account, or
 * the row's card is not the one this account derives for its origin and
 * generation. Thrown by `readSnapshot`; reading again cannot change it.
 */
export class RevokeReadRefusedError extends Error {
  constructor(readonly reason: 'account-changed' | 'card-mismatch') {
    super(
      reason === 'account-changed'
        ? 'the session account changed'
        : 'this account does not derive that card for the app',
    )
    this.name = 'RevokeReadRefusedError'
  }
}

/**
 * A run would have sent more groups than any revoke needs: a chain that keeps
 * answering as if nothing landed. Stops before signing again.
 */
export class RevokeSendBudgetError extends Error {
  constructor() {
    super('the revoke stopped: more groups than a revoke needs')
    this.name = 'RevokeSendBudgetError'
  }
}

/**
 * A group confirmed, but a read at or past its round does not show what it
 * wrote. Nothing more is planned from a chain that answers like this.
 */
export class RevokeNotShownError extends Error {
  constructor() {
    super('the revoke confirmed, but the chain does not show it')
    this.name = 'RevokeNotShownError'
  }
}

/**
 * The run stopped on an error after at least one of its groups confirmed: the
 * chain has changed, whatever `cause` says. `cause` is the error itself (one
 * that did not land, one never sent, a read that failed, …); `returned` is
 * what this run's sweeps brought back before it.
 */
export class RevokeInterruptedError extends Error {
  constructor(
    cause: unknown,
    readonly returned: Returned,
    /** Groups this run sent that confirmed: at least one. */
    readonly confirmed: number,
  ) {
    super('the revoke stopped after a group it sent had confirmed', { cause })
    this.name = 'RevokeInterruptedError'
  }
}

/**
 * The most groups one run sends: the full kill, the tombstone-only kill after
 * it, the card's rescue, and one sweep.
 */
export const MAX_REVOKE_SENDS = 4

export interface RevokeDeps {
  /** One consistent read, every account at a round at or past `minRound`. */
  readSnapshot(minRound: bigint): Promise<RevokeSnapshot>
  /** Build, sign, send and confirm the kill (./send-group's outcomes and errors). */
  sendKill(
    plan: KillPlan,
    s: RevokeSnapshot,
    onSend?: (stage: SendStage) => void,
  ): Promise<{ confirmedRound: bigint }>
  sendSweep(
    plan: SweepPlan,
    s: RevokeSnapshot,
    onSend?: (stage: SendStage) => void,
  ): Promise<{ confirmedRound: bigint }>
  /** The floor for this network and account, as stored now. */
  floor(): bigint
  raiseFloor(round: bigint): void
  onStage?(stage: RevokeStage): void
}

/** What this run's sweeps brought back to the user's account. */
export interface Returned {
  usdc: bigint
  /** µALGO, before the fees the user's account paid for the sweep. */
  algo: bigint
}

export type RevokeOutcome =
  /** Nothing left to do or to wait for. */
  | { kind: 'done'; state: RevokeRowState; returned: Returned }
  /** Switched off; something still to come back, now or once a ticket settles. */
  | { kind: 'finishing'; state: RevokeRowState; returned: Returned }
  /** The record is written, but the card still answers to its own key. */
  | { kind: 'exposed'; returned: Returned }
  /** The chain already had everything this run could send. */
  | { kind: 'nothing-to-do'; state: RevokeRowState }
  | {
      kind: 'refused'
      reason: RevokeRefusal | RevokeReadRefusedError['reason']
      /** For `needs-algo`: the µALGO the user's account is short by. */
      shortfall?: bigint
    }

/** The row's state for a snapshot, its sweep planned where it can be. */
export function rowStateOf(s: RevokeSnapshot): RevokeRowState {
  let sweep: SweepPlan | null
  try {
    sweep = planSweep(s)
  } catch (err) {
    if (!(err instanceof RevokeRefusedError)) throw err
    sweep = null
  }
  return revokeRowState(s.tombstone.revoked, s.cardClass, sweep)
}

function settledState(state: RevokeRowState): 'done' | 'finishing' {
  return state === 'finishing-ready' || state === 'finishing-waiting' ? 'finishing' : 'done'
}

const isLive = (cardClass: CardClass) => cardClass === 'live'

/**
 * Runs the revoke. A send that cannot be decided throws, after raising the
 * floor past every round it could land in; so does one never sent. Refusals
 * the plan or the read make are an outcome, not a throw. Once a group has
 * confirmed, any throw arrives as a RevokeInterruptedError, a read's refusal
 * included: the run moved something, and the error alone would not say so.
 * The plan's own refusal stays an outcome even then; the only one that can
 * follow a send (`main-usdc-not-opted-in`, after the kill) is true either way.
 */
export async function runRevoke(deps: RevokeDeps): Promise<RevokeOutcome> {
  const run: RunRecord = { confirmed: 0, returned: { usdc: 0n, algo: 0n } }
  try {
    try {
      return await revoke(deps, run)
    } catch (err) {
      if (run.confirmed === 0 || err instanceof RevokeRefusedError) throw err
      throw new RevokeInterruptedError(err, { ...run.returned }, run.confirmed)
    }
  } catch (err) {
    if (err instanceof RevokeRefusedError) {
      return err.reason === 'needs-algo'
        ? { kind: 'refused', reason: err.reason, shortfall: err.shortfall }
        : { kind: 'refused', reason: err.reason }
    }
    if (err instanceof RevokeReadRefusedError) return { kind: 'refused', reason: err.reason }
    throw err
  }
}

/** What a run has done so far, kept where an error can still report it. */
interface RunRecord {
  confirmed: number
  returned: Returned
}

async function revoke(deps: RevokeDeps, run: RunRecord): Promise<RevokeOutcome> {
  // Kept here too: the floor's own store can refuse a write, and this run
  // must still never plan below a round it has seen confirmed.
  let seen = 0n
  const raise = (round: bigint) => {
    if (round > seen) seen = round
    deps.raiseFloor(round)
  }
  const read = (): Promise<RevokeSnapshot> => {
    deps.onStage?.('checking')
    const floor = deps.floor()
    return deps.readSnapshot(floor > seen ? floor : seen)
  }

  let sends = 0
  const onSend = (stage: SendStage) => {
    if (stage === 'confirming') deps.onStage?.('confirming')
  }
  // Every send goes through here: the budget, and the rule that an undecided
  // group's window is never read below again.
  const send = async (work: () => Promise<{ confirmedRound: bigint }>): Promise<bigint> => {
    if (sends >= MAX_REVOKE_SENDS) throw new RevokeSendBudgetError()
    sends++
    try {
      const { confirmedRound } = await work()
      run.confirmed++
      raise(confirmedRound)
      return confirmedRound
    } catch (err) {
      if (err instanceof GroupUndecidedError || err instanceof GroupExpiredError) {
        raise(err.lastValid)
      }
      throw err
    }
  }
  const sendKill = (plan: KillPlan, s: RevokeSnapshot) => {
    deps.onStage?.('switching-off')
    return send(() => deps.sendKill(plan, s, onSend))
  }
  const didNotLand = (err: unknown) =>
    err instanceof GroupRejectedError || err instanceof GroupExpiredError

  let s = await read()
  const first = planKill(s, { cardLeg: true })

  // Before anything is signed: the kill and the largest sweep together.
  if (first.legs.length > 0) assertRevokeAffordable(s.main, first, s.minFee)

  let exposed = false
  if (!s.tombstone.revoked && first.legs.length > 0) {
    try {
      await sendKill(first, s)
      s = await read()
    } catch (err) {
      if (!didNotLand(err)) throw err
      s = await read()
      if (!s.tombstone.revoked) {
        // The record alone, whatever the card now looks like: the app's
        // answer to the first attempt must not decide the second.
        await sendKill(planKill(s, { cardLeg: false }), s)
        s = await read()
      }
    }
    if (!s.tombstone.revoked) throw new RevokeNotShownError()
  }

  if (s.tombstone.revoked && isLive(s.cardClass)) {
    const rescue = planKill(s, { cardLeg: true })
    try {
      await sendKill(rescue, s)
    } catch (err) {
      if (!didNotLand(err)) throw err
    }
    // Read again either way: the app can rekey its card to the user's account
    // itself, which fails the rescue and still leaves the card held. Only a
    // card that still answers to its own key is exposed.
    s = await read()
    exposed = isLive(s.cardClass)
  }

  const returned = run.returned
  if (!exposed) {
    // One sweep per run. One that could send only USDC (a ticket open) ends
    // the run as finishing: the rest waits on the ticket, which settles in
    // minutes at best, and the row offers the button for it.
    const sweep = planSweep(s)
    if (sweep.legs.length > 0) {
      if (sends === 0) {
        // Nothing was planned to kill, so the affordability check above did
        // not run: main need only pay this sweep's fee and keep its minimum.
        const needed = s.main.minBalance + sweep.fee
        if (s.main.balance < needed) {
          throw new RevokeRefusedError('needs-algo', needed - s.main.balance)
        }
      }
      deps.onStage?.('returning')
      await send(() => deps.sendSweep(sweep, s, onSend))
      returned.usdc += sweep.usdc
      returned.algo += sweep.algo
      s = await read()
    }
  }

  if (exposed) return { kind: 'exposed', returned }
  const state = rowStateOf(s)
  if (sends === 0) return { kind: 'nothing-to-do', state }
  return { kind: settledState(state), state, returned }
}
