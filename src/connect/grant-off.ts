/**
 * Switching a grant off: which group comes next for what the chain shows, and
 * the order a run's reads and groups go in, to the money back.
 *
 * With no ticket open it is one group: every key deleted, and the grant
 * closed. With one open the grant can't close yet, so it is revoked, what no
 * ticket holds is taken out, and the rest comes back in a later run.
 *
 * The site must not be able to stop its key being stopped. It can make any
 * group that holds a close or a withdrawal fail, every time, by opening or
 * ending a ticket just before. So a revoke always goes alone, which nothing
 * the site does can fail, and a close of an active grant that is refused is
 * followed by one.
 *
 * Idempotent: every run plans only what the chain still lacks, so the same
 * call starts a switch-off, retries one, and brings back what a ticket held.
 *
 * No I/O here: the reads and sends arrive as `GrantOffDeps` (./grant-runs).
 */
import {
  type GrantCall,
  GRANT_CLOSE_KEYS,
  GRANT_KEY_MBR,
  GRANT_MBR,
  grantCalls,
  grantCallsFee,
} from '@txnlab/zerosignal'
import { GRANT_STATUS_REVOKED } from '@txnlab/zs-proto/escrow'

import type { AccountSnapshot } from './chain'
import { type OwnedGrant, freeDeposit, isActive } from './grant-read'
import {
  type Returned,
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeReadRefusedError,
  RevokeSendBudgetError,
  type RevokeStage,
} from './revoke'
import {
  GroupExpiredError,
  GroupRejectedError,
  GroupUndecidedError,
  type SendStage,
} from './send-group'

export interface GrantOffSnapshot {
  main: Pick<AccountSnapshot, 'balance' | 'minBalance' | 'usdc'>
  /** Null once it is closed. */
  grant: OwnedGrant | null
  ticketMbr: bigint
  minFee: bigint
}

export type GrantOffStep =
  /** One group to send, and what it brings back. */
  | {
      kind: 'revoke' | 'delete-keys' | 'withdraw' | 'close'
      calls: readonly GrantCall[]
      returned: Returned
    }
  /** Nothing to send until an open ticket ends. */
  | { kind: 'wait' }
  /** It holds USDC the user's account can't receive. */
  | { kind: 'usdc-stuck' }
  | { kind: 'gone' }

const NOTHING: Returned = { usdc: 0n, algo: 0n }

/**
 * The next group for a grant being switched off. `revokeFirst`: a close of it
 * while active has been refused, so it is revoked by itself.
 */
export function grantOffStep(s: GrantOffSnapshot, revokeFirst = false): GrantOffStep {
  const { grant } = s
  if (grant === null) return { kind: 'gone' }
  const id = grant.grantId
  const tooManyKeys = grant.keys.length > GRANT_CLOSE_KEYS
  const usdcStuck = grant.usdcBalance > 0n && s.main.usdc === null
  if (isActive(grant) && (revokeFirst || grant.openTickets > 0n || tooManyKeys || usdcStuck)) {
    return { kind: 'revoke', calls: [grantCalls.revoke(id)], returned: NOTHING }
  }
  if (usdcStuck) return { kind: 'usdc-stuck' }
  if (grant.openTickets > 0n) {
    const free = { usdc: grant.usdcBalance, deposit: freeDeposit(grant, s.ticketMbr) }
    const calls = [grantCalls.withdraw(id, free)]
    // ALGO alone is left for the close when taking it out now costs more.
    if (free.usdc === 0n && free.deposit <= grantCallsFee(calls, s.minFee)) return { kind: 'wait' }
    return { kind: 'withdraw', calls, returned: { usdc: free.usdc, algo: free.deposit } }
  }
  const agents = grant.keys.map((k) => k.agentAddr)
  if (tooManyKeys) {
    const some = agents.slice(0, GRANT_CLOSE_KEYS)
    return {
      kind: 'delete-keys',
      calls: some.map((agent) => grantCalls.deleteKey(id, agent)),
      returned: { usdc: 0n, algo: BigInt(some.length) * GRANT_KEY_MBR },
    }
  }
  return {
    kind: 'close',
    calls: [...agents.map((agent) => grantCalls.deleteKey(id, agent)), grantCalls.close(id)],
    returned: {
      usdc: grant.usdcBalance,
      algo: grant.algoBalance + GRANT_MBR + BigInt(agents.length) * GRANT_KEY_MBR,
    },
  }
}

/** µALGO the account is short of for `calls`' fee and `deposit`; 0n when it can pay. */
export function grantCallsShortfall(
  s: Pick<GrantOffSnapshot, 'main' | 'minFee'>,
  calls: readonly GrantCall[],
  deposit = 0n,
): bigint {
  const needed = s.main.minBalance + deposit + grantCallsFee(calls, s.minFee)
  return s.main.balance < needed ? needed - s.main.balance : 0n
}

/** What a switch-off brings back now, and the µALGO that waits for open tickets. */
export function grantOffReturns(s: GrantOffSnapshot): { now: Returned; later: bigint } {
  const { grant } = s
  if (grant === null) return { now: NOTHING, later: 0n }
  const all = grant.algoBalance + GRANT_MBR + BigInt(grant.keys.length) * GRANT_KEY_MBR
  const usdc = s.main.usdc === null ? 0n : grant.usdcBalance
  if (usdc < grant.usdcBalance) return { now: NOTHING, later: 0n }
  if (grant.openTickets === 0n) return { now: { usdc, algo: all }, later: 0n }
  // Revoked, as the run will have it: what it can take out beside the ticket.
  const step = grantOffStep({ ...s, grant: { ...grant, status: GRANT_STATUS_REVOKED } })
  const now = step.kind === 'withdraw' ? step.returned : NOTHING
  return { now, later: all - now.algo }
}

export interface GrantOffDeps {
  /** One read of the account and the grant, at a round at or past `minRound`. */
  readSnapshot(minRound: bigint): Promise<GrantOffSnapshot>
  /** Build, sign, send and confirm one group (./send-group's outcomes and errors). */
  send(
    calls: readonly GrantCall[],
    s: GrantOffSnapshot,
    onSend: (stage: SendStage) => void,
  ): Promise<{ confirmedRound: bigint }>
  /**
   * Refund the grant's tickets that are past their deadline. Resolves to how
   * many ended; never throws, since a ticket left only keeps the grant open.
   */
  endStuck(): Promise<number>
  onStage?(stage: RevokeStage): void
}

export type GrantOffOutcome =
  /** The grant is gone, and all it held is back. */
  | { kind: 'done'; returned: Returned }
  /** It stopped working; the rest comes back once its open tickets end. */
  | { kind: 'finishing'; returned: Returned }
  | { kind: 'nothing-to-do' }
  | { kind: 'refused'; reason: 'needs-algo'; shortfall: bigint }
  | { kind: 'refused'; reason: 'main-usdc-not-opted-in' | 'account-changed' }

/** More than any switch-off needs, but for the groups that only delete keys. */
const MAX_SENDS = 4

interface RunRecord {
  confirmed: number
  returned: Returned
}

/**
 * Runs the switch-off. A read's refusal and what the account can't do are
 * outcomes; anything else throws, as a RevokeInterruptedError once a group of
 * this run has confirmed.
 */
export async function runGrantOff(deps: GrantOffDeps): Promise<GrantOffOutcome> {
  const run: RunRecord = { confirmed: 0, returned: { usdc: 0n, algo: 0n } }
  try {
    return await switchOff(deps, run)
  } catch (err) {
    if (run.confirmed > 0) {
      throw new RevokeInterruptedError(err, { ...run.returned }, run.confirmed)
    }
    if (err instanceof RevokeReadRefusedError && err.reason === 'account-changed') {
      return { kind: 'refused', reason: 'account-changed' }
    }
    throw err
  }
}

async function switchOff(deps: GrantOffDeps, run: RunRecord): Promise<GrantOffOutcome> {
  let seen = 0n
  const read = () => {
    deps.onStage?.('checking')
    return deps.readSnapshot(seen)
  }
  let sends = 0
  let revokeFirst = false
  let endedStuck = false
  let s = await read()
  for (;;) {
    const step = grantOffStep(s, revokeFirst)
    switch (step.kind) {
      case 'gone':
        return run.confirmed === 0
          ? { kind: 'nothing-to-do' }
          : { kind: 'done', returned: run.returned }
      case 'usdc-stuck':
        return { kind: 'refused', reason: 'main-usdc-not-opted-in' }
      case 'wait':
      case 'withdraw':
        // First, since one that ends may let the grant close now.
        if (!endedStuck) {
          endedStuck = true
          deps.onStage?.('returning')
          if ((await deps.endStuck()) > 0) {
            s = await read()
            continue
          }
        }
        if (step.kind === 'wait') {
          return run.confirmed === 0
            ? { kind: 'nothing-to-do' }
            : { kind: 'finishing', returned: run.returned }
        }
    }

    const shortfall = grantCallsShortfall(s, step.calls)
    if (shortfall > 0n) return { kind: 'refused', reason: 'needs-algo', shortfall }
    if (step.kind !== 'delete-keys' && ++sends > MAX_SENDS) throw new RevokeSendBudgetError()

    deps.onStage?.(step.kind === 'withdraw' ? 'returning' : 'switching-off')
    const before = s.grant
    try {
      const { confirmedRound } = await deps.send(step.calls, s, (stage) => {
        if (stage === 'confirming') deps.onStage?.('confirming')
      })
      if (confirmedRound > seen) seen = confirmedRound
      run.confirmed++
      run.returned.usdc += step.returned.usdc
      run.returned.algo += step.returned.algo
    } catch (err) {
      if (err instanceof GroupUndecidedError || err instanceof GroupExpiredError) {
        if (err.lastValid > seen) seen = err.lastValid
      }
      const didNotLand = err instanceof GroupRejectedError || err instanceof GroupExpiredError
      if (!didNotLand || step.kind !== 'close' || !isActive(s.grant!)) throw err
      s = await read()
      revokeFirst = true
      continue
    }
    if (step.kind === 'withdraw') return { kind: 'finishing', returned: run.returned }
    s = await read()
    if (s.grant !== null && !moved(step.kind, before!, s.grant)) throw new RevokeNotShownError()
  }
}

/** Whether a read after a confirmed step shows it. */
function moved(kind: 'revoke' | 'delete-keys' | 'close', before: OwnedGrant, now: OwnedGrant) {
  switch (kind) {
    case 'revoke':
      return !isActive(now)
    case 'delete-keys':
      return now.keys.length < before.keys.length
    case 'close':
      return false
  }
}
