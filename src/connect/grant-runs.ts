/**
 * The runs Settings → App accounts starts on a spending grant: a top-up, a
 * switch-off, a change of operators, and ending requests no node answered. For
 * one of the user's own also making it, its limits and its secrets.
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
import { type AgentCreateArgs, agentCreateDeps, agentTopUpDeps, runAgentCreate } from './agent-fund'
import { type AgentKeysClient, type AgentSeedClient, agentToken } from './agent-keys'
import { grantNamesChanged } from './agent-names'
import {
  type LimitsChange,
  grantSlots,
  planLimits,
  planRevokeKey,
  planSpareDeposit,
} from './agent-plan'
import {
  DEPOSIT_KEPT,
  LIMITS_CHANGED,
  NOT_VERIFIED,
  SECRET_MADE,
  SECRET_STOPPED,
  SECRET_UNSHOWN,
  VERIFYING_LABEL,
  createFailure,
  createRefusal,
  madeLine,
} from './agent-row-copy'
import { type AddAgentKeyArgs, addAgentKey, type MadeKey, type SecretLimits } from './agent-secret'
import { STAGE_LABEL } from './app-row-copy'
import type { FundCeiling, FundDeps, FundStage } from './fund'
import { fundChainDeps, type FundChainArgs } from './fund-chain'
import { runGrantOff } from './grant-off'
import {
  changeGrant,
  changeOperators,
  grantOffDeps,
  releaseTickets,
  type GrantOwnerArgs,
} from './grant-owner'
import {
  changeResult,
  closedLine,
  grantOffResult,
  OPERATORS_CHANGED,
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
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  type SendStage,
} from './send-group'
import { convertedBeforeThrow, runTopUp } from './top-up'
import {
  type Subject,
  topUpDone,
  topUpFailureCopy,
  topUpRefusalCopy,
  TOP_UP_STAGE_LABEL,
} from './top-up-copy'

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
  /** What the run's sentences call the grant: a connected app's unless said. */
  subject?: Subject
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
function start(
  args: Pick<RunArgs, 'mainAddress' | 'grantId' | 'onSettled'>,
  work: (show: (label: string) => void) => Promise<Settled>,
): void {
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
        result: grantOffResult(outcome, args.subject),
        ...(outcome.kind === 'done' && { closed: closedLine(args.name, outcome.returned) }),
      }
    } catch (err) {
      return failed(err)
    }
  })
}

const sendLabel = (stage: SendStage) =>
  TOP_UP_STAGE_LABEL[stage === 'sending' ? 'funding' : 'confirming']

export function startOperatorsChange(args: RunArgs & { operators: readonly bigint[] }): void {
  start(args, async (show) => {
    try {
      const outcome = await withConnectLock(args.mainAddress, () =>
        changeOperators(args, args.operators, (stage) => show(sendLabel(stage))),
      )
      return { result: changeResult(outcome, OPERATORS_CHANGED, args.subject) }
    } catch (err) {
      return failed(err)
    }
  })
}

export interface StartLimitsArgs extends RunArgs {
  change: LimitsChange
  /** The dialog showed deposit coming back. */
  takeSpare: boolean
  /** µALGO the dialog showed going into the deposit. */
  maxDeposit: bigint
}

/**
 * Changes the limits, then takes out what deposit they leave spare. Two groups,
 * since an agent can have the second refused by opening a request just before
 * it, and must not be able to hold off a lower limit that way. With the
 * requests at once not changed, what is spare is judged by the number the chain
 * then has: another device can have raised it since the dialog opened.
 */
export function startLimitsChange(args: StartLimitsArgs): void {
  const { slots } = args.change
  start(args, async (show) => {
    const onSend = (stage: SendStage) => show(sendLabel(stage))
    try {
      return await withConnectLock(args.mainAddress, async (): Promise<Settled> => {
        const limits = await changeGrant(
          args,
          (grant, mbr) => planLimits(grant, args.change, mbr),
          onSend,
          args.maxDeposit,
        )
        const said = { result: changeResult(limits, LIMITS_CHANGED, 'grant') }
        if (limits.kind === 'refused' || !args.takeSpare) return said
        try {
          const spare = await changeGrant(
            args,
            (grant, mbr) => planSpareDeposit(grant, slots ?? grantSlots(grant, mbr), mbr),
            onSend,
          )
          if (limits.kind === 'nothing-to-do') {
            return { result: changeResult(spare, LIMITS_CHANGED, 'grant') }
          }
          return spare.kind === 'refused' ? { result: DEPOSIT_KEPT } : said
        } catch (err) {
          if (limits.kind === 'nothing-to-do') throw err
          return { result: DEPOSIT_KEPT, rereadLater: undecidedRun(err) }
        }
      })
    } catch (err) {
      return failed(err)
    }
  })
}

/** Stops one secret of the grant's; `agent` is its key's address. */
export function startSecretStop(args: RunArgs & { agent: string }): void {
  start(args, async (show) => {
    try {
      const outcome = await withConnectLock(args.mainAddress, () =>
        changeGrant(
          args,
          (grant) => planRevokeKey(grant, args.agent),
          (stage) => show(sendLabel(stage)),
        ),
      )
      return { result: changeResult(outcome, SECRET_STOPPED, 'grant') }
    } catch (err) {
      return failed(err)
    }
  })
}

/** For a run that ends with a secret on screen. */
interface SecretArgs {
  client: AgentSeedClient
  /**
   * A fresh passkey check. The run starts with it, so one press is one prompt,
   * and no path to a secret can leave it out.
   */
  verify(): Promise<void>
  /** Handed the secret once its key is on the grant. Nothing else is, and no state here keeps it. */
  onSecret(made: { grantId: string; token: string }): void
}

/** Whether the secret could be derived and handed over. */
async function handOver(args: SecretArgs, made: MadeKey): Promise<boolean> {
  try {
    const token = await agentToken(args.client, made.grantId, made.index, made.agent)
    args.onSecret({ grantId: made.grantId, token })
    return true
  } catch {
    // The key is on the grant either way, and Secrets can show it.
    return false
  }
}

export interface StartSecretAddArgs extends AddAgentKeyArgs, SecretArgs {
  client: AddAgentKeyArgs['client'] & AgentSeedClient
  limits: SecretLimits
  onSettled?(): void
}

export function startSecretAdd(args: StartSecretAddArgs): void {
  start(args, async (show) => {
    show(VERIFYING_LABEL)
    try {
      await args.verify()
    } catch {
      return { result: NOT_VERIFIED }
    }
    show(STAGE_LABEL.checking)
    try {
      const { outcome, made } = await withConnectLock(args.mainAddress, () =>
        addAgentKey(args, args.limits, (stage) => show(sendLabel(stage))),
      )
      if (made === null) return { result: changeResult(outcome, SECRET_MADE, 'grant') }
      grantNamesChanged()
      const shown = await handOver(args, made)
      return { result: { kind: 'finished', message: shown ? SECRET_MADE : SECRET_UNSHOWN } }
    } catch (err) {
      return failed(err)
    }
  })
}

/** Where the run that makes a grant shows: it has no number until it lands. */
export const NEW_GRANT = 'new'

export interface StartAgentCreateArgs extends AgentCreateArgs, SecretArgs {
  client: AgentCreateArgs['client'] & AgentSeedClient
  usdc: bigint
  operators: readonly bigint[]
  /** What the dialog showed this would cost. */
  ceiling: FundCeiling
  onSettled?(): void
}

export function startAgentCreate(args: StartAgentCreateArgs): void {
  start({ ...args, grantId: NEW_GRANT }, async (show) => {
    show(VERIFYING_LABEL)
    try {
      await args.verify()
    } catch {
      return { result: NOT_VERIFIED }
    }
    // Cast, not inferred: both are assigned in a callback, which narrowing
    // cannot see.
    let stage = 'checking' as FundStage
    let swapStarted = false as boolean
    const enter = (next: FundStage) => {
      stage = next
      if (next === 'swapping') swapStarted = true
      show(TOP_UP_STAGE_LABEL[next])
    }
    enter('checking')
    try {
      const outcome = await withConnectLock(args.mainAddress, () =>
        runAgentCreate(args.usdc, args.operators, args.ceiling, agentCreateDeps(args), enter),
      )
      if (outcome.kind === 'refused') return { result: createRefusal(outcome.reason, swapStarted) }
      grantNamesChanged()
      const { id, agent } = outcome.snapshot.grant
      const shown = await handOver(args, { grantId: id, index: 0, agent })
      return { result: { kind: 'finished', message: shown ? madeLine(args.name) : SECRET_UNSHOWN } }
    } catch (err) {
      return {
        result: createFailure(err, stage, { converted: convertedBeforeThrow(swapStarted, err) }),
        rereadLater: sendUndecided(stage, err),
      }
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
      return { result: releaseResult(ended, args.subject) }
    } catch (err) {
      return failed(err)
    }
  })
}

export interface TopUpFundArgs extends Omit<GrantOwnerArgs, 'client'> {
  /** The row's site; null for a grant of the user's own. */
  origin: string | null
  credentialId: string | null
  client: FundChainArgs['client'] & AgentKeysClient
}

/**
 * The funding deps for the row's grant and no other. The dialog reads its
 * offer through them as well, so what it prices is what the run will check.
 */
export function topUpFundDeps(args: TopUpFundArgs): Omit<FundDeps, 'onStage'> {
  const { origin } = args
  if (origin === null) return agentTopUpDeps(args)
  return fundChainDeps({
    origin,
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
  const subject: Subject = args.origin === null ? 'grant' : 'app'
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
                ...topUpRefusalCopy(outcome.reason, { converted: outcome.converted, subject }),
              },
      }
    } catch (err) {
      return {
        result: {
          kind: 'failed',
          ...topUpFailureCopy(err, stage, {
            converted: convertedBeforeThrow(swapStarted, err),
            subject,
          }),
        },
        rereadLater: sendUndecided(stage, err),
      }
    }
  })
}
