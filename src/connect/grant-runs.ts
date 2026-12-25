/**
 * The runs Settings → App accounts starts on a spending grant: a top-up, a
 * switch-off, a change of operators, and ending requests no node answered.
 *
 * Module state, as ./revoke-store keeps the old accounts' switch-off:
 * Settings can be closed and opened again while a run is under way, and a
 * remounted section must show that run, not offer its button again. One
 * Connect run at a time per user account, an old account's switch-off
 * included, and the account's Connect lock (./op-lock) is held for all of it.
 *
 * A run's result is shown until the section is gone, and a run that settles
 * with no section mounted keeps none: a reopened Settings shows the chain.
 */
import type { Rail } from '../rail/rail'
import { requestBalanceRefresh } from '../state/balance-refresh'
import { STAGE_LABEL } from './app-row-copy'
import type { FundCeiling, FundDeps, FundStage } from './fund'
import { fundChainDeps, type FundChainArgs } from './fund-chain'
import { runGrantOff } from './grant-off'
import { changeOperators, grantOffDeps, releaseTickets, type GrantOwnerArgs } from './grant-owner'
import {
  closedLine,
  grantOffResult,
  operatorsResult,
  releaseResult,
  type RunResult,
} from './grant-row-copy'
import { withConnectLock } from './op-lock'
import { connectOriginPolicy } from './origin-policy'
import type { RevokeStage } from './revoke'
import {
  getRevokeState,
  revokeFailureCopy,
  revokeRunning,
  undecidedRun,
  UNDECIDED_REREAD_MS,
} from './revoke-store'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'
import { convertedBeforeThrow, runTopUp } from './top-up'
import { topUpDone, topUpFailureCopy, topUpRefusalCopy, TOP_UP_STAGE_LABEL } from './top-up-copy'

export type GrantProgress =
  | { kind: 'idle' }
  | { kind: 'working'; label: string }
  /** `retryable`: the controls can be offered again beside it. */
  | RunResult

export interface GrantRunsState {
  /** By grant id; a grant with no entry is idle. */
  rows: Readonly<Record<string, GrantProgress>>
  /** The grant each user account has a run on. */
  running: Readonly<Record<string, string>>
  /**
   * When each grant's last run settled (epoch ms). A row read before then
   * shows the grant from before the run, so what it offers is not to be
   * offered.
   */
  settledAt: Readonly<Record<string, number>>
  /** One line for each grant a run closed, whose row is gone. */
  closed: readonly string[]
}

const IDLE: GrantProgress = { kind: 'idle' }
const EMPTY: GrantRunsState = { rows: {}, running: {}, settledAt: {}, closed: [] }

let state: GrantRunsState = EMPTY
let holders = 0
const listeners = new Set<() => void>()

function setState(next: Partial<GrantRunsState>) {
  state = { ...state, ...next }
  for (const l of listeners) l()
}

export function getGrantRuns(): GrantRunsState {
  return state
}

export function subscribeGrantRuns(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function grantProgress(s: GrantRunsState, grantId: string): GrantProgress {
  return s.rows[grantId] ?? IDLE
}

/** When the grant's last run settled, or 0 when none has in this page's life. */
export function grantSettledAt(s: GrantRunsState, grantId: string): number {
  return s.settledAt[grantId] ?? 0
}

export function grantRunning(s: GrantRunsState, mainAddress: string): boolean {
  return s.running[mainAddress] !== undefined
}

/**
 * Called by the section when it mounts; the returned function when it
 * unmounts. The last one out drops every result, keeping the runs under way.
 */
export function holdGrantResults(): () => void {
  holders++
  let released = false
  return () => {
    if (released) return
    released = true
    holders--
    if (holders > 0) return
    setState({
      rows: Object.fromEntries(
        Object.entries(state.rows).filter(([, progress]) => progress.kind === 'working'),
      ),
      closed: [],
    })
  }
}

export function resetGrantRunsForTests(): void {
  state = EMPTY
  holders = 0
}

interface RunArgs extends GrantOwnerArgs {
  /** After the run settles, whatever it did: the section reads its rows again. */
  onSettled?(): void
}

interface Settled {
  result: RunResult
  /** A line for a grant the run closed. */
  closed?: string
  /** A group's fate is not known: the rows are read once more when it must be. */
  rereadLater?: boolean
}

/**
 * Starts a run. Returns at once, and does nothing while any Connect run is
 * under way for the same user account, so a double click, a remount or
 * another button cannot start a second. `work` must not throw.
 */
function start(args: RunArgs, work: (show: (label: string) => void) => Promise<Settled>): void {
  const { mainAddress, grantId } = args
  if (grantRunning(state, mainAddress) || revokeRunning(getRevokeState(), mainAddress)) return
  const show = (label: string) =>
    setState({ rows: { ...state.rows, [grantId]: { kind: 'working', label } } })
  setState({ running: { ...state.running, [mainAddress]: grantId } })
  show(STAGE_LABEL.checking)
  void work(show).then(({ result, closed, rereadLater }) => {
    const running = { ...state.running }
    delete running[mainAddress]
    const shown = holders > 0
    setState({
      rows: { ...state.rows, [grantId]: shown ? result : IDLE },
      running,
      settledAt: { ...state.settledAt, [grantId]: Date.now() },
      ...(shown && closed !== undefined && { closed: [...state.closed, closed] }),
    })
    requestBalanceRefresh()
    args.onSettled?.()
    if (rereadLater) {
      setTimeout(() => {
        requestBalanceRefresh()
        args.onSettled?.()
      }, UNDECIDED_REREAD_MS)
    }
  })
}

const failed = (err: unknown): Settled => ({
  result: { kind: 'failed', ...revokeFailureCopy(err) },
  rereadLater: undecidedRun(err),
})

/**
 * Switches the grant off, or finishes what an earlier switch-off left; the
 * same call for both buttons, since a run does only what the chain lacks.
 * `name` is the row's, for the line that stays once the row is gone.
 */
export function startGrantOff(args: RunArgs & { name: string }): void {
  start(args, async (show) => {
    try {
      const outcome = await withConnectLock(args.mainAddress, () =>
        runGrantOff({
          ...grantOffDeps(args),
          onStage: (stage: RevokeStage) => show(STAGE_LABEL[stage]),
        }),
      )
      return {
        result: grantOffResult(outcome),
        ...(outcome.kind === 'done' && { closed: closedLine(args.name, outcome.returned) }),
      }
    } catch (err) {
      return failed(err)
    }
  })
}

export function startOperatorsChange(args: RunArgs & { operators: readonly bigint[] }): void {
  start(args, async (show) => {
    try {
      const outcome = await withConnectLock(args.mainAddress, () =>
        changeOperators(args, args.operators, (stage) =>
          show(TOP_UP_STAGE_LABEL[stage === 'sending' ? 'funding' : 'confirming']),
        ),
      )
      return { result: operatorsResult(outcome) }
    } catch (err) {
      return failed(err)
    }
  })
}

export function startRelease(args: RunArgs): void {
  start(args, async (show) => {
    try {
      const ended = await withConnectLock(args.mainAddress, () => {
        show('Freeing up…')
        return releaseTickets(args)
      })
      return { result: releaseResult(ended) }
    } catch (err) {
      return failed(err)
    }
  })
}

export interface TopUpFundArgs extends Omit<GrantOwnerArgs, 'client'> {
  /** The row's site. */
  origin: string
  credentialId: string | null
  client: FundChainArgs['client']
}

/**
 * The funding deps for the row's grant and no other. The dialog reads its
 * offer through them as well, so what it prices is what the run will check.
 */
export function topUpFundDeps(args: TopUpFundArgs): Omit<FundDeps, 'onStage'> {
  return fundChainDeps({
    origin: args.origin,
    mainAddress: args.mainAddress,
    credentialId: args.credentialId,
    client: args.client,
    sign: args.sign,
    pin: { network: args.network, grantId: args.grantId },
  })
}

export interface StartTopUpArgs extends TopUpFundArgs {
  rail: Rail
  /** USDC (base units) to add. */
  addUsdc: bigint
  /** What the dialog showed this would cost. */
  ceiling: FundCeiling
  onSettled?(): void
}

// A throw once the run has reached send(), and not one proving the group
// cannot land. Not every such throw was sent: reading the params or building
// the group can fail before anything is signed. Those cannot be told apart
// here from a send whose fate is unknown, so all are taken as possibly sent,
// the safe way to err, as ./approve does: the row is read again a little
// later, when one that landed shows.
function sendUndecided(stage: FundStage, err: unknown): boolean {
  return (
    stage === 'funding' &&
    !(
      err instanceof GroupNotSentError ||
      err instanceof GroupRejectedError ||
      err instanceof GroupExpiredError
    )
  )
}

export function startTopUp(args: StartTopUpArgs): void {
  start(args, async (show) => {
    // Cast, not inferred: both are assigned in a callback, which narrowing
    // cannot see.
    let stage = 'checking' as FundStage
    let swapStarted = false as boolean
    try {
      const outcome = await runTopUp({
        origin: args.origin,
        network: args.network,
        rail: args.rail,
        credentialId: args.credentialId,
        addUsdc: args.addUsdc,
        ceiling: args.ceiling,
        policy: connectOriginPolicy(),
        withLock: (fn) => withConnectLock(args.mainAddress, fn),
        fund: topUpFundDeps(args),
        onStage: (next) => {
          stage = next
          if (next === 'swapping') swapStarted = true
          show(TOP_UP_STAGE_LABEL[next])
        },
      })
      return {
        result:
          outcome.kind === 'added'
            ? { kind: 'finished', message: topUpDone(outcome.usdc) }
            : {
                kind: 'failed',
                ...topUpRefusalCopy(outcome.reason, { converted: outcome.converted }),
              },
      }
    } catch (err) {
      return {
        result: {
          kind: 'failed',
          ...topUpFailureCopy(err, stage, { converted: convertedBeforeThrow(swapStarted, err) }),
        },
        rereadLater: sendUndecided(stage, err),
      }
    }
  })
}
