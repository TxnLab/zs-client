/**
 * The progress of switching apps off, for Settings → App accounts.
 *
 * Module state, not component state, as ./approve keeps the popup's: Settings
 * can be closed and opened again while a run is under way, and a remounted
 * section must show that run, not offer its button again. One run at a time
 * per user account, which also holds the account's Connect lock
 * (./op-lock) for the whole run.
 *
 * A run's result (finished or failed) is shown until the section is gone: it
 * is dropped when the last mounted section unmounts, and a run that settles
 * with none mounted keeps none. A reopened Settings shows the chain, read
 * again, and nothing remembered.
 */
import { GrantCallSentError } from '@txnlab/zerosignal'

import type { Network } from '../algorand/algod'
import { requestBalanceRefresh } from '../state/balance-refresh'
import { formatAlgoCeil } from './amount'
import { cameBack } from './app-row-copy'
import { ConnectChainReadError, ConnectWrongNetworkError } from './chain'
import { ConnectLockError, withConnectLock } from './op-lock'
import {
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeSendBudgetError,
  runRevoke,
  type RevokeOutcome,
  type RevokeStage,
} from './revoke'
import { revokeChainDeps, type RevokeChainArgs } from './revoke-chain'
import { ReadBehindError } from './revoke-floor'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

export type RevokeProgress =
  | { kind: 'idle' }
  | { kind: 'working'; stage: RevokeStage }
  /** `retryable`: the same button can be expected to do better next time. */
  | { kind: 'failed'; message: string; retryable: boolean }
  | { kind: 'finished'; outcome: Exclude<RevokeOutcome, { kind: 'refused' }> }

export interface RevokeStoreState {
  /** By card address; a card with no entry is idle. */
  rows: Readonly<Record<string, RevokeProgress>>
  /** The card each user account is running a revoke for. */
  running: Readonly<Record<string, string>>
  /**
   * When each card's last run settled (epoch ms). A row read before then
   * shows the card as it was before the run, so what it offers is not to be
   * offered: the run's result would sit beside a button for the old state.
   */
  settledAt: Readonly<Record<string, number>>
}

const IDLE: RevokeProgress = { kind: 'idle' }
const EMPTY: RevokeStoreState = { rows: {}, running: {}, settledAt: {} }

let state: RevokeStoreState = EMPTY
let holders = 0
const listeners = new Set<() => void>()

function setState(next: RevokeStoreState) {
  state = next
  for (const l of listeners) l()
}

function setRow(card: string, progress: RevokeProgress, running = state.running) {
  setState({ rows: { ...state.rows, [card]: progress }, running, settledAt: state.settledAt })
}

export function getRevokeState(): RevokeStoreState {
  return state
}

export function subscribeRevoke(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function revokeProgress(s: RevokeStoreState, cardAddress: string): RevokeProgress {
  return s.rows[cardAddress] ?? IDLE
}

/** When the card's last run settled, or 0 when none has in this page's life. */
export function revokeSettledAt(s: RevokeStoreState, cardAddress: string): number {
  return s.settledAt[cardAddress] ?? 0
}

export function revokeRunning(s: RevokeStoreState, mainAddress: string): boolean {
  return s.running[mainAddress] !== undefined
}

/**
 * Called by the section when it mounts; the returned function when it
 * unmounts. The last one out drops every result, keeping the runs under way.
 */
export function holdRevokeResults(): () => void {
  holders++
  let released = false
  return () => {
    if (released) return
    released = true
    holders--
    if (holders > 0) return
    const rows: Record<string, RevokeProgress> = {}
    for (const [card, progress] of Object.entries(state.rows)) {
      if (progress.kind === 'working') rows[card] = progress
    }
    setState({ rows, running: state.running, settledAt: state.settledAt })
  }
}

export function resetRevokeStoreForTests(): void {
  state = EMPTY
  holders = 0
}

const WRONG_NETWORK =
  'Your Algorand node setting points at another network. Change it in Settings, then try again.'

function refusalCopy(outcome: Extract<RevokeOutcome, { kind: 'refused' }>): {
  message: string
  retryable: boolean
} {
  switch (outcome.reason) {
    case 'needs-algo':
      return {
        message: `Your account needs ${formatAlgoCeil(outcome.shortfall ?? 0n)} more ALGO to do this. Add some, then try again.`,
        retryable: true,
      }
    case 'account-changed':
      return {
        message:
          'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
        retryable: false,
      }
    case 'card-mismatch':
      return { message: 'Couldn’t check this app’s account.', retryable: false }
    case 'main-usdc-not-opted-in':
      // Can come after the switch-off itself has landed, so it says nothing
      // about whether the app was switched off: the row, read again, does.
      return {
        message: 'Your account can’t hold USDC, so this app’s USDC can’t come back to it.',
        retryable: false,
      }
  }
}

const UNDECIDED =
  'Couldn’t confirm whether it went through. Wait a minute, and this list will show it.'

/** Whether it was sent and its fate not read: a group, or the SDK's ending of a request. */
const undecided = (err: unknown) =>
  err instanceof GroupUndecidedError || err instanceof GrantCallSentError

/** Whether the run ended on a group whose fate nobody could read. */
export function undecidedRun(err: unknown): boolean {
  return undecided(err) || (err instanceof RevokeInterruptedError && undecided(err.cause))
}

/**
 * How long after a run that ended undecided its row is read once more: the
 * group's window, ten rounds, is about 30 s, and the floor holds the read
 * past it. The undecided sentence promises that read.
 */
export const UNDECIDED_REREAD_MS = 30_000

/** What to tell the user for a run that threw. Exported for its tests. */
export function revokeFailureCopy(err: unknown): { message: string; retryable: boolean } {
  // Something confirmed before the error, whatever the error says: never
  // "nothing was sent", and what came back is said first.
  if (err instanceof RevokeInterruptedError) {
    const back = cameBack(err.returned)
    const stopped = 'The switch-off stopped part-way.'
    const rest = undecided(err.cause)
      ? 'Couldn’t confirm whether its last step went through. Wait a minute, and this list will show it.'
      : 'This row now shows where things stand. Try again.'
    return { message: `${back ? `${back} ` : ''}${stopped} ${rest}`, retryable: true }
  }
  if (err instanceof ConnectLockError) {
    return err.reason === 'busy'
      ? {
          message: 'ZeroSignal is busy with your account in another tab. Try again in a moment.',
          retryable: true,
        }
      : {
          message:
            'This browser can’t do this: it is missing a feature ZeroSignal needs to do it safely.',
          retryable: false,
        }
  }
  // Signing failed, so the group never left this tab, and it was the run's
  // first to confirm or not: after one confirmed, it arrives interrupted.
  if (err instanceof GroupNotSentError) {
    return { message: 'Nothing was sent. Try again.', retryable: true }
  }
  // The last group cannot land. Not "nothing happened": a kill can have
  // landed before a sweep that was then refused.
  if (err instanceof GroupRejectedError || err instanceof GroupExpiredError) {
    return {
      message: 'The last step didn’t go through. This row now shows where things stand. Try again.',
      retryable: true,
    }
  }
  if (undecided(err)) return { message: UNDECIDED, retryable: true }
  if (err instanceof RevokeNotShownError) {
    return {
      message:
        'The switch-off was confirmed, but the chain doesn’t show it yet. Wait a minute, then try again.',
      retryable: true,
    }
  }
  if (err instanceof ConnectWrongNetworkError) {
    return { message: WRONG_NETWORK, retryable: false }
  }
  if (err instanceof ReadBehindError || err instanceof ConnectChainReadError) {
    return { message: 'Couldn’t read the chain. Try again.', retryable: true }
  }
  if (err instanceof RevokeSendBudgetError) {
    return {
      message: 'This stopped early to be safe. Wait a minute, then try again.',
      retryable: true,
    }
  }
  return {
    message: 'This couldn’t finish. This row now shows where things stand. Try again.',
    retryable: true,
  }
}

export interface StartRevokeArgs extends Omit<RevokeChainArgs, 'storage'> {
  network: Network
  /** After the run settles, whatever it did: the section reads its rows again. */
  onSettled?(): void
}

/**
 * Starts switching the row's app off, or finishing what an earlier switch-off
 * left; the same call for every button, since a run does only what the chain
 * still lacks. Returns at once. Does nothing while a run for the same user
 * account is under way, so a double click or a remount cannot start two.
 */
export function startRevoke(args: StartRevokeArgs): void {
  const { mainAddress, cardAddress } = args
  if (revokeRunning(state, mainAddress)) return
  setRow(
    cardAddress,
    { kind: 'working', stage: 'checking' },
    {
      ...state.running,
      [mainAddress]: cardAddress,
    },
  )
  void (async () => {
    let result: RevokeProgress
    let rereadLater = false
    try {
      const deps = revokeChainDeps(args)
      const outcome = await withConnectLock(mainAddress, () =>
        runRevoke({
          ...deps,
          onStage: (stage) => setRow(cardAddress, { kind: 'working', stage }),
        }),
      )
      result =
        outcome.kind === 'refused'
          ? { kind: 'failed', ...refusalCopy(outcome) }
          : { kind: 'finished', outcome }
    } catch (err) {
      result = { kind: 'failed', ...revokeFailureCopy(err) }
      rereadLater = undecidedRun(err)
    }
    const running = { ...state.running }
    delete running[mainAddress]
    setState({
      rows: { ...state.rows, [cardAddress]: holders > 0 ? result : IDLE },
      running,
      settledAt: { ...state.settledAt, [cardAddress]: Date.now() },
    })
    requestBalanceRefresh()
    args.onSettled?.()
    if (rereadLater) {
      setTimeout(() => {
        requestBalanceRefresh()
        args.onSettled?.()
      }, UNDECIDED_REREAD_MS)
    }
  })()
}
