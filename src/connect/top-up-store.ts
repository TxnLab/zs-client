/**
 * The progress of Settings top-ups (./top-up), for Settings → App accounts.
 *
 * Module state, as ./revoke-store keeps the switch-off's: Settings can be
 * closed and opened again while a run is under way, and a remounted section
 * must show that run, not offer its button again. One Connect run at a time
 * per user account, a switch-off included, and the account's Connect lock
 * (./op-lock) is held for the whole funding run.
 *
 * A run's result is shown until the section is gone, and a run that settles
 * with no section mounted keeps none: a reopened Settings shows the chain.
 */
import type { Network } from '../algorand/algod'
import type { Rail } from '../rail/rail'
import { requestBalanceRefresh } from '../state/balance-refresh'
import type { FundCeiling, FundDeps, FundStage } from './fund'
import { fundChainDeps, type FundChainArgs } from './fund-chain'
import { withConnectLock } from './op-lock'
import { connectOriginPolicy } from './origin-policy'
import { getRevokeState, revokeRunning, UNDECIDED_REREAD_MS } from './revoke-store'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'
import { convertedBeforeThrow, runTopUp } from './top-up'
import { topUpFailureCopy, topUpRefusalCopy } from './top-up-copy'

export type TopUpProgress =
  | { kind: 'idle' }
  | { kind: 'working'; stage: FundStage }
  /** `retryable`: Top up can be offered again beside it. */
  | { kind: 'failed'; message: string; retryable: boolean }
  /** `added`: the USDC the group sent to the card. */
  | { kind: 'finished'; added: bigint }

export interface TopUpStoreState {
  /** By card address; a card with no entry is idle. */
  rows: Readonly<Record<string, TopUpProgress>>
  /** The card each user account is topping up. */
  running: Readonly<Record<string, string>>
  /**
   * When each card's last run settled (epoch ms). A row read before then
   * shows the card's balance from before the run.
   */
  settledAt: Readonly<Record<string, number>>
}

const IDLE: TopUpProgress = { kind: 'idle' }
const EMPTY: TopUpStoreState = { rows: {}, running: {}, settledAt: {} }

let state: TopUpStoreState = EMPTY
let holders = 0
const listeners = new Set<() => void>()

function setState(next: TopUpStoreState) {
  state = next
  for (const l of listeners) l()
}

function setRow(card: string, progress: TopUpProgress, running = state.running) {
  setState({ rows: { ...state.rows, [card]: progress }, running, settledAt: state.settledAt })
}

export function getTopUpState(): TopUpStoreState {
  return state
}

export function subscribeTopUp(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function topUpProgress(s: TopUpStoreState, cardAddress: string): TopUpProgress {
  return s.rows[cardAddress] ?? IDLE
}

/** When the card's last run settled, or 0 when none has in this page's life. */
export function topUpSettledAt(s: TopUpStoreState, cardAddress: string): number {
  return s.settledAt[cardAddress] ?? 0
}

export function topUpRunning(s: TopUpStoreState, mainAddress: string): boolean {
  return s.running[mainAddress] !== undefined
}

/**
 * Called by the section when it mounts; the returned function when it
 * unmounts. The last one out drops every result, keeping the runs under way.
 */
export function holdTopUpResults(): () => void {
  holders++
  let released = false
  return () => {
    if (released) return
    released = true
    holders--
    if (holders > 0) return
    const rows: Record<string, TopUpProgress> = {}
    for (const [card, progress] of Object.entries(state.rows)) {
      if (progress.kind === 'working') rows[card] = progress
    }
    setState({ rows, running: state.running, settledAt: state.settledAt })
  }
}

export function resetTopUpStoreForTests(): void {
  state = EMPTY
  holders = 0
}

/** The worker's calls a top-up uses: none of them hands a card's key out. */
export type TopUpClient = FundChainArgs['client']

export interface TopUpFundArgs {
  origin: string
  generation: number
  /** The row's card, as the device's list recorded it. */
  cardAddress: string
  /** The user's account: the session's, when the row was read. */
  mainAddress: string
  credentialId: string | null
  /** The row's network. */
  network: Network
  client: TopUpClient
  /** Signs as the user's account. */
  sign: (message: Uint8Array) => Promise<Uint8Array>
}

/**
 * The funding deps for the row's card and no other. The dialog reads its
 * offer through them as well, so what it prices is what the run will check.
 */
export function topUpFundDeps(args: TopUpFundArgs): Omit<FundDeps, 'onStage'> {
  return fundChainDeps({
    origin: args.origin,
    mainAddress: args.mainAddress,
    credentialId: args.credentialId,
    client: args.client,
    sign: args.sign,
    pin: { network: args.network, generation: args.generation, cardAddress: args.cardAddress },
  })
}

export interface StartTopUpArgs extends TopUpFundArgs {
  rail: Rail
  /** USDC (base units) to add. */
  addUsdc: bigint
  /** What the dialog showed this would cost. */
  ceiling: FundCeiling
  /** After the run settles, whatever it did: the section reads its rows again. */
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

/**
 * Starts a top-up of the row's card. Returns at once. Does nothing while a
 * top-up or a switch-off is under way for the same user account, so a double
 * click, a remount or the other button cannot start a second.
 */
export function startTopUp(args: StartTopUpArgs): void {
  const { mainAddress, cardAddress } = args
  if (topUpRunning(state, mainAddress) || revokeRunning(getRevokeState(), mainAddress)) return
  setRow(
    cardAddress,
    { kind: 'working', stage: 'checking' },
    {
      ...state.running,
      [mainAddress]: cardAddress,
    },
  )
  void (async () => {
    // Cast, not inferred: both are assigned in a callback, which narrowing
    // cannot see.
    let stage = 'checking' as FundStage
    let swapStarted = false as boolean
    let result: TopUpProgress
    let rereadLater = false
    try {
      const outcome = await runTopUp({
        origin: args.origin,
        network: args.network,
        rail: args.rail,
        credentialId: args.credentialId,
        addUsdc: args.addUsdc,
        ceiling: args.ceiling,
        policy: connectOriginPolicy(),
        withLock: (fn) => withConnectLock(mainAddress, fn),
        fund: topUpFundDeps(args),
        onStage: (next) => {
          stage = next
          if (next === 'swapping') swapStarted = true
          setRow(cardAddress, { kind: 'working', stage: next })
        },
      })
      result =
        outcome.kind === 'added'
          ? { kind: 'finished', added: outcome.usdc }
          : {
              kind: 'failed',
              ...topUpRefusalCopy(outcome.reason, { converted: outcome.converted }),
            }
    } catch (err) {
      result = {
        kind: 'failed',
        ...topUpFailureCopy(err, stage, { converted: convertedBeforeThrow(swapStarted, err) }),
      }
      rereadLater = sendUndecided(stage, err)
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
