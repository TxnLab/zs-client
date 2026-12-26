/**
 * The words Settings → App accounts shows for a grant the user made for an
 * agent of their own: its row, its dialogs, and what making one says when it
 * fails. No React, so each sentence and the state it belongs to are pinned by
 * a test. What it shares with a connected app's is ./grant-row-copy's.
 *
 * A key's token is called a secret throughout, as the CI systems it is pasted
 * into call it. "Key" is kept to the code.
 */
import { GRANT_KEY_MBR, NoGrantsError } from '@txnlab/zerosignal'

import { type GrantDeposit, depositChange } from './agent-plan'
import { formatAlgoCeil, formatUsdExact } from './amount'
import { formatAlgoAbout } from './app-row-copy'
import { ConnectStoreError } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import {
  AccountChangedError,
  AfterSwapReadError,
  type FundRefusal,
  type FundStage,
  QuoteFailedError,
  type SnapshotRefusal,
  SwapFailedError,
} from './fund'
import { NO_LIMIT } from './grant-plan'
import {
  type GrantControl,
  type RunResult,
  grantControls,
  operatorsLine,
  overdueLine,
  switchedOffLines,
} from './grant-row-copy'
import type { AgentGrant, AgentKeyRow, GrantRow } from './grant-rows'
import type { GrantProgress } from './grant-runs'
import { ConnectLockError } from './op-lock'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'
import {
  ACCOUNT_CHANGED_COPY,
  CONVERTED,
  LOCK_BUSY_COPY,
  LOCK_UNSUPPORTED_COPY,
  QUOTE_FAILED_COPY,
  SWAP_FAILED_COPY,
  WRONG_NETWORK_COPY,
} from './top-up-copy'

/** The variable zs-proxy reads a grant's secret from. */
export const SECRET_ENV_NAME = 'ZS_GRANT_TOKEN'

export type AgentAction = 'secrets' | 'top-up' | 'limits' | 'operators' | 'rename'

export const AGENT_ACTION_LABEL: Record<AgentAction, string> = {
  secrets: 'Secrets',
  'top-up': 'Top up',
  limits: 'Limits',
  operators: 'Operators',
  rename: 'Rename',
}

// JavaScript's last date. Another tool can set a later expiry.
const MAX_DATE_SECONDS = 8_640_000_000_000n

/** Unix seconds as the browser writes a date; null for never. */
export function dateOf(expiresAt: bigint): string | null {
  if (expiresAt > MAX_DATE_SECONDS) return null
  return new Date(Number(expiresAt) * 1000).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

/** "Can pay 2 operators. 1 secret works. Up to $5.00 a day. Ends on Jan 24, 2027." */
function termsLine(row: GrantRow, agent: AgentGrant): string {
  const working = agent.keys.filter((key) => key.state === 'works').length
  const parts = [operatorsLine(row), working === 1 ? '1 secret works.' : `${working} secrets work.`]
  if (agent.dailyLimit !== NO_LIMIT) parts.push(`Up to $${formatUsdExact(agent.dailyLimit)} a day.`)
  const ends = dateOf(agent.expiresAt)
  if (ends !== null) parts.push(`Ends on ${ends}.`)
  return parts.join(' ')
}

export interface AgentRowView {
  side: 'balance' | 'switched-off'
  /** Sentences under the name, in order. */
  details: string[]
  /** A failed run's sentence, under those. */
  failure: string | null
  actions: AgentAction[]
  controls: GrantControl[]
  /** The run's stage, shown where the buttons go. */
  working: string | null
}

export function agentRowView(
  row: GrantRow,
  agent: AgentGrant,
  progress: GrantProgress,
): AgentRowView {
  const active = row.state === 'on' || row.state === 'stopped'
  const details: string[] = []
  if (progress.kind === 'finished' && progress.message !== null) details.push(progress.message)
  if (row.state === 'on') details.push(termsLine(row, agent))
  else if (row.state === 'stopped') {
    details.push(
      agent.expired
        ? `It ended on ${dateOf(agent.expiresAt)}. Give it a later date in Limits, or switch it off to get back what is in it.`
        : 'None of its secrets work. Make one in Secrets, or switch it off to get back what is in it.',
    )
  } else details.push(...switchedOffLines(row))
  const overdue = active ? overdueLine(row) : null
  if (overdue !== null) details.push(overdue)

  const settled = progress.kind !== 'working'
  const actions: AgentAction[] = []
  if (settled && active) {
    actions.push('secrets')
    // Money for a grant that has ended would only have to come back out.
    if (!agent.expired) actions.push('top-up')
    actions.push('limits', 'operators')
  }
  if (settled) actions.push('rename')
  return {
    side: active ? 'balance' : 'switched-off',
    details,
    failure: progress.kind === 'failed' ? progress.message : null,
    actions,
    controls: settled ? grantControls(row) : [],
    working: progress.kind === 'working' ? progress.label : null,
  }
}

// Secrets.

/** Keys are numbered from 0, and secrets from 1. */
export const secretName = (key: Pick<AgentKeyRow, 'index'>) =>
  key.index === null ? 'Made with another tool' : `Secret ${key.index + 1}`

/** "Works. Spent $0.12 so far. Up to $1.00 a day, $5.00 in all. Ends on Jan 24, 2027." */
export function secretLine(key: AgentKeyRow, grant: Pick<AgentGrant, 'expired'>): string {
  const spent = `Spent $${formatUsdExact(key.spent)} so far.`
  if (key.state === 'revoked') return `Stopped. ${spent}`
  const ends = dateOf(key.expiresAt)
  if (key.state === 'expired') return `Ended on ${ends}. ${spent}`
  if (key.state === 'spent') {
    return `Reached its limit of $${formatUsdExact(key.totalLimit)} in all. ${spent}`
  }
  const parts = [grant.expired ? 'Can’t spend, because the grant has ended.' : 'Works.', spent]
  const limits = [
    ...(key.dailyLimit === NO_LIMIT ? [] : [`$${formatUsdExact(key.dailyLimit)} a day`]),
    ...(key.totalLimit === NO_LIMIT ? [] : [`$${formatUsdExact(key.totalLimit)} in all`]),
  ]
  if (limits.length > 0) parts.push(`Up to ${limits.join(', ')}.`)
  if (ends !== null) parts.push(`Ends on ${ends}.`)
  return parts.join(' ')
}

export const SECRET_WARNING =
  'Whoever has it can spend this grant, within its limits, and nothing else of yours.'

export const NO_MORE_SECRETS = 'This grant can’t have another secret.'

// What a run says.

export const VERIFYING_LABEL = 'Confirm with your passkey…'

/** A passkey prompt the user closed, or that failed: nothing has happened yet. */
export const NOT_VERIFIED: RunResult = {
  kind: 'failed',
  message: 'Your passkey is needed for this. Try again.',
  retryable: true,
}

export const LIMITS_CHANGED = 'Limits changed.'
/** The limits landed, and the group taking out the spare deposit did not, or may not have. */
export const DEPOSIT_KEPT: RunResult = {
  kind: 'finished',
  message:
    'Limits changed. The part of its deposit that is no longer needed may still be in the grant: open Limits to take it out.',
}
export const SECRET_MADE = 'New secret made.'
export const SECRET_STOPPED = 'Secret stopped.'

/** What was asked for is on chain, but its secret could not be derived to show. */
export const SECRET_UNSHOWN =
  'It was made, but its secret couldn’t be shown. Open Secrets to see it.'

export const madeLine = (name: string) => `${name || 'Your grant'} was made.`

/** Why Create is off for what is typed, from the read alone. */
export function createPriceNote(refusal: SnapshotRefusal): string {
  switch (refusal) {
    case 'over-max':
      return 'That is more than your account can put in a grant.'
    case 'no-usdc':
      return 'Add money to your ZeroSignal account before making a grant.'
    case 'needs-algo':
      return 'Your account needs more ALGO to make this grant.'
  }
}

const failed = (message: string, retryable: boolean, converted = false): RunResult => ({
  kind: 'failed',
  message: converted ? `${message} ${CONVERTED}` : message,
  retryable,
})

export function createRefusal(reason: FundRefusal, converted: boolean): RunResult {
  switch (reason) {
    case 'account-changed':
      return failed(ACCOUNT_CHANGED_COPY, false, converted)
    case 'costs-more':
      return failed(
        'The cost changed before this was sent, so no grant was made. Check it and try again.',
        true,
        converted,
      )
    default:
      return failed(`${createPriceNote(reason)} No grant was made.`, true, converted)
  }
}

const NO_GRANTS = 'Grants can’t be made on this network yet.'

/** What New grant says when it can't read what one would cost. `retry`: reading again may do better. */
export function createReadFailure(err: unknown): { message: string; retry: boolean } {
  if (err instanceof NoGrantsError) return { message: NO_GRANTS, retry: false }
  if (err instanceof AccountChangedError) return { message: ACCOUNT_CHANGED_COPY, retry: false }
  if (err instanceof ConnectWrongNetworkError) return { message: WRONG_NETWORK_COPY, retry: false }
  if (err instanceof QuoteFailedError) return { message: QUOTE_FAILED_COPY, retry: true }
  return { message: 'Could not read your account.', retry: true }
}

/** What making a grant that threw at `stage` says. */
export function createFailure(
  err: unknown,
  stage: FundStage,
  opts: { converted: boolean },
): RunResult {
  if (err instanceof ConnectLockError) {
    return err.reason === 'busy'
      ? failed(LOCK_BUSY_COPY, true)
      : failed(LOCK_UNSUPPORTED_COPY, false)
  }
  if (err instanceof NoGrantsError) return failed(NO_GRANTS, false)
  if (err instanceof AccountChangedError) {
    return failed(ACCOUNT_CHANGED_COPY, false, opts.converted)
  }
  if (err instanceof ConnectWrongNetworkError) {
    return failed(WRONG_NETWORK_COPY, true, opts.converted)
  }
  if (err instanceof ConnectStoreError) {
    return failed(
      'Could not save the grant’s name on this device, so no grant was made. Try again.',
      true,
      opts.converted,
    )
  }
  // Neither has converted anything, and the first says so.
  if (err instanceof SwapFailedError) return failed(SWAP_FAILED_COPY, true)
  if (err instanceof QuoteFailedError) return failed(QUOTE_FAILED_COPY, true)
  // Each proves the group cannot land.
  if (
    err instanceof GroupNotSentError ||
    err instanceof GroupRejectedError ||
    err instanceof GroupExpiredError
  ) {
    return failed(
      'The payment did not go through, so no grant was made. Try again.',
      true,
      opts.converted,
    )
  }
  if (err instanceof AfterSwapReadError || stage === 'checking') {
    return failed(
      'Could not read your account, so no grant was made. Try again.',
      true,
      opts.converted,
    )
  }
  if (stage === 'funding') {
    // It may be there yet. Not to be tried again from here: that could make a
    // second one, and the list shows the first once it is known.
    return failed(
      'Could not confirm that the grant was made. Wait a minute, and your grants will show it if it was.',
      false,
      opts.converted,
    )
  }
  // A swap the watch could not decide can still land.
  return failed(
    'Could not confirm the conversion of USDC to ALGO. No grant was made. Wait a minute, then try again.',
    true,
  )
}

// The dialogs' costs.

export const createDepositAside = (slots: bigint) =>
  `The deposit backs ${slots === 1n ? 'one request' : `${slots} requests`} at once. All but the network’s fees comes back when you switch the grant off.`

/** What setting the requests at once to `slots` does to the deposit; null when nothing. */
export function depositLine(d: GrantDeposit, slots: bigint): string | null {
  const { add, back, held } = depositChange(d, slots)
  if (add > 0n) {
    return `Adds ${formatAlgoCeil(add)} ALGO to its deposit, which comes back when you switch it off.`
  }
  const now = `About ${formatAlgoAbout(back)} ALGO of its deposit comes back to your balance.`
  const later = formatAlgoAbout(held)
  if (held === 0n) return back > 0n ? now : null
  return back > 0n
    ? `${now} Open requests hold another ${later}, which you can take out here once they end.`
    : `Open requests hold about ${later} ALGO of its deposit, which you can take out here once they end.`
}

/** What making a secret takes from the account, beside the network's fees. */
export const newSecretCost = () =>
  `Making it adds ${formatAlgoCeil(GRANT_KEY_MBR)} ALGO to the grant’s deposit, plus the network’s fees. The deposit comes back when you switch the grant off.`
