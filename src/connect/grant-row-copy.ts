/**
 * The words Settings → App accounts shows for a spending grant: its row, its
 * dialogs, and what its runs (./grant-runs) say when they settle. No React, so
 * each sentence and the state it belongs to are pinned by a test.
 */
import { formatAlgoCeil, formatUsdExact } from './amount'
import {
  amountPhrase,
  cameBack,
  capitalized,
  formatAlgoAbout,
  SWITCHED_OFF,
  stillToCome,
  type SwitchOffCopy,
} from './app-row-copy'
import type { GrantOffOutcome } from './grant-off'
import type { GrantChangeOutcome } from './grant-owner'
import type { GrantRow } from './grant-rows'
import type { GrantProgress } from './grant-runs'
import { ACCOUNT_CHANGED_COPY, DELISTED_LINE, type Subject } from './top-up-copy'

export type GrantControl = 'switch-off' | 'get-rest' | 'release'

export const GRANT_CONTROL_LABEL: Record<GrantControl, string> = {
  'switch-off': 'Switch off',
  'get-rest': 'Get the rest back',
  release: 'Free it up',
}

export const OPERATORS_LABEL = 'Operators'

const count = (n: number | bigint, one: string, many: string) =>
  `${n} ${BigInt(n) === 1n ? one : many}`

/** The grant by its number, which is all any other tool, such as zs-proxy, knows it by. */
export const grantNumber = (row: Pick<GrantRow, 'grantId'>) => `Grant ${row.grantId}`

/** The row's name: the site's, the user's own, or the grant's number where no record names it. */
export const grantTitle = (
  row: Pick<GrantRow, 'grantId' | 'origin' | 'agent'>,
  originLabel: string,
) => (row.origin === null ? row.agent?.name || grantNumber(row) : originLabel)

/** Beside the balance: whom the app may pay. */
export function operatorsLine(row: Pick<GrantRow, 'operators'>): string {
  return row.operators.length === 0
    ? 'Can pay any operator.'
    : `Can pay ${count(row.operators.length, 'operator', 'operators')}.`
}

const UNNAMED =
  'Connected on another device or made with another tool, so this device can’t say which app it is.'
const RECORDS_UNREAD =
  'This device’s list of apps can’t be read now, so it can’t say which app this is. Close Settings and open it again to retry.'

/**
 * Whether ending the row's overdue requests pays an operator: one a node has
 * put in its price for ends at that price, and one no node answered in full.
 */
const paysAnOperator = (row: GrantRow) => row.overdue.some((t) => t.verdict === 'settleLapsed')

export function overdueLine(row: GrantRow): string | null {
  const n = row.overdue.length
  if (n === 0) return null
  if (row.agent) {
    const [requests, was, it] =
      n === 1 ? ['A request', 'was', 'it'] : [`${n} requests`, 'were', 'them']
    return paysAnOperator(row)
      ? `${requests} made with this grant ${was} never closed. Free ${it} up to pay what is owed and put the rest back in the grant.`
      : `${requests} made with this grant ${was} never answered. Free ${it} up to put the money back in the grant.`
  }
  if (paysAnOperator(row)) {
    return n === 1
      ? 'A request the app started was never closed. Free it up to pay its operator and give the app the rest back.'
      : `${n} requests the app started were never closed. Free them up to pay what is owed for them and give the app the rest back.`
  }
  return n === 1
    ? 'A request the app started was never answered. Free it up to give the app its money back.'
    : `${n} requests the app started were never answered. Free them up to give the app its money back.`
}

export interface GrantRowView {
  side: 'balance' | 'switched-off'
  /** Sentences under the name, in order. */
  details: string[]
  /** A failed run's sentence, under those. */
  failure: string | null
  controls: GrantControl[]
  /** Whether Top up and Operators are offered. */
  topUp: boolean
  operators: boolean
  /** The run's stage, shown where the controls go. */
  working: string | null
}

/** What a switched-off grant's row says of the money still in it. */
export function switchedOffLines(row: GrantRow): string[] {
  if (row.usdcStuck) return ['Its USDC can’t come back until your account can hold USDC.']
  const lines: string[] = []
  if (row.state === 'waiting') {
    lines.push(`Waiting for ${row.agent ? 'an open request' : 'a request the app started'}.`)
  }
  const rest = stillToCome(row.backNow.usdc, row.backNow.algo + row.backLater)
  if (rest !== null) lines.push(rest)
  return lines
}

/** What gets a grant's money out, or back into it, that its row can offer now. */
export function grantControls(row: GrantRow): GrantControl[] {
  const active = row.state === 'on' || row.state === 'stopped'
  if (active) return row.overdue.length > 0 ? ['release', 'switch-off'] : ['switch-off']
  // A waiting grant whose request is overdue can be finished now: the run ends
  // the request first.
  const canFinish = row.state === 'ready' || row.overdue.length > 0
  return canFinish && !row.usdcStuck ? ['get-rest'] : []
}

/** `originAllowed`: the row's origin is on the build's list (./origin-policy) for its network. */
export function grantRowView(
  row: GrantRow,
  progress: GrantProgress,
  originAllowed: boolean,
): GrantRowView {
  const on = row.state === 'on'
  const active = on || row.state === 'stopped'
  const details: string[] = []
  if (progress.kind === 'finished' && progress.message !== null) details.push(progress.message)
  if (row.origin === null) details.push(row.recordsUnread ? RECORDS_UNREAD : UNNAMED)
  if (on) {
    if (row.origin !== null && !originAllowed) details.push(DELISTED_LINE)
    details.push(operatorsLine(row))
  } else if (row.state === 'stopped') {
    details.push('Its key no longer works. Switch it off to get back what is in it.')
  } else {
    details.push(...switchedOffLines(row))
  }
  const overdue = active ? overdueLine(row) : null
  if (overdue !== null) details.push(overdue)

  const settled = progress.kind !== 'working'
  // A failure that trying again can't help takes away what puts money in or
  // changes the grant, never what gets it out: a top-up can fail for good for
  // a reason that has nothing to do with switching the app off.
  const again = settled && !(progress.kind === 'failed' && !progress.retryable)
  return {
    side: active ? 'balance' : 'switched-off',
    details,
    failure: progress.kind === 'failed' ? progress.message : null,
    controls: settled ? grantControls(row) : [],
    topUp: again && on && row.origin !== null && originAllowed,
    operators: again && on && row.origin !== null,
    working: progress.kind === 'working' ? progress.label : null,
  }
}

// What comes back at once and what waits, up to the "after" that names the
// requests waited for.
function backNowAndAfter({ backNow, backLater }: GrantRow): string {
  const left = `The $${formatUsdExact(backNow.usdc)} it has left`
  const algo = `about ${formatAlgoAbout(backNow.algo)} ALGO`
  const later = `about ${formatAlgoAbout(backLater)} ALGO`
  if (backNow.usdc > 0n && backNow.algo > 0n) {
    return `${left} and ${algo} come back to your balance now, and ${later} more after`
  }
  if (backNow.usdc > 0n) return `${left} comes back to your balance now, and ${later} after`
  if (backNow.algo > 0n) {
    return `${capitalized(algo)} comes back to your balance now, and ${later} more after`
  }
  return `${capitalized(later)} comes back to your balance after`
}

// The USDC that comes back when the run ends the overdue requests.
function fromOverdue(row: GrantRow): string | null {
  const one = row.overdue.length === 1
  if (paysAnOperator(row)) return `what its overdue ${one ? 'request' : 'requests'} did not cost`
  if (row.overdue.length === 0) return null
  return `what was held for its unanswered ${one ? 'request' : 'requests'}`
}

export function grantSwitchOffCopy(originLabel: string, row: GrantRow): SwitchOffCopy {
  const title = `Switch off ${grantTitle(row, originLabel)}?`
  if (row.shortfall > 0n) {
    return {
      title,
      body: [],
      refusal: `Your account needs ${formatAlgoCeil(row.shortfall)} more ALGO to switch this off. Add some, then try again.`,
    }
  }
  const what = row.agent ? 'Every secret for this grant' : 'The key the app holds'
  const stops = `${what} stops working at once.`
  const body: string[] = []
  // The run ends the overdue ones itself. Only the others are waited for.
  const inTime = row.openTickets - BigInt(row.overdue.length)
  const held = fromOverdue(row)
  if (row.usdcStuck) {
    body.push(`${stops} Your account can’t hold USDC, so what was set aside can’t come back yet.`)
  } else if (inTime > 0n) {
    const started = row.agent ? 'still open' : 'the app started'
    const requests =
      inTime === 1n
        ? `the request ${started} finishes. That request is still paid for, at up to its reserved price.`
        : `the ${inTime} requests ${started} finish. Those are still paid for, at up to their reserved prices.`
    body.push(`${stops} ${backNowAndAfter(row)} ${requests}`)
    if (held !== null) body.push(`${capitalized(held)} comes back now too.`)
  } else {
    const back = amountPhrase(row.backNow.usdc, row.backNow.algo + row.backLater)
    body.push(
      back === null
        ? stops
        : `${what} stops working at once, and what was set aside comes back to your balance: ${back.text}${held === null ? '' : `, and ${held}`}.`,
    )
  }
  if (row.origin === null && !row.agent) {
    body.push('This device can’t say which app or tool uses it. Whatever does stops working.')
  }
  return { title, body, refusal: null }
}

/** What a settled run says on its row. */
export type RunResult =
  | { kind: 'finished'; message: string | null }
  | { kind: 'failed'; message: string; retryable: boolean }

const needsAlgo = (shortfall: bigint): RunResult => ({
  kind: 'failed',
  message: `Your account needs ${formatAlgoCeil(shortfall)} more ALGO to do this. Add some, then try again.`,
  retryable: true,
})

const ACCOUNT_CHANGED: RunResult = {
  kind: 'failed',
  message: ACCOUNT_CHANGED_COPY,
  retryable: false,
}

export function grantOffResult(outcome: GrantOffOutcome, subject: Subject = 'app'): RunResult {
  switch (outcome.kind) {
    case 'done':
    case 'finishing':
      return { kind: 'finished', message: cameBack(outcome.returned) }
    case 'nothing-to-do':
      return { kind: 'finished', message: null }
    case 'refused':
      switch (outcome.reason) {
        case 'needs-algo':
          return needsAlgo(outcome.shortfall)
        case 'account-changed':
          return ACCOUNT_CHANGED
        case 'main-usdc-not-opted-in':
          return {
            kind: 'failed',
            message: `Your account can’t hold USDC, so this ${subject}’s USDC can’t come back to it.`,
            retryable: false,
          }
      }
  }
}

/** A grant that closed leaves no row, so the section says it under the list. */
export function closedLine(name: string, returned: { usdc: bigint; algo: bigint }): string {
  const back = cameBack(returned)
  return `${name}: ${SWITCHED_OFF.toLowerCase()}.${back === null ? '' : ` ${back}`}`
}

export const OPERATORS_CHANGED = 'Operators changed.'

/** `changed`: what to say when the group landed. */
export function changeResult(
  outcome: GrantChangeOutcome,
  changed: string,
  subject: Subject = 'app',
): RunResult {
  switch (outcome.kind) {
    case 'changed':
      return { kind: 'finished', message: changed }
    case 'nothing-to-do':
      return { kind: 'finished', message: null }
    case 'refused':
      switch (outcome.reason) {
        case 'needs-algo':
          return needsAlgo(outcome.shortfall)
        case 'account-changed':
          return ACCOUNT_CHANGED
        case 'switched-off':
          return {
            kind: 'failed',
            message: `This ${subject} has been switched off, so nothing was changed.`,
            retryable: false,
          }
        case 'costs-more':
          return {
            kind: 'failed',
            message:
              'The cost changed before this was sent, so nothing was changed. Check it and try again.',
            retryable: true,
          }
        case 'no-secret':
          return {
            kind: 'failed',
            message:
              'None of this grant’s secrets work any more, so nothing was changed. Make one in Secrets, then try again.',
            retryable: true,
          }
      }
  }
}

export function releaseResult(ended: number, subject: Subject = 'app'): RunResult {
  return {
    kind: 'finished',
    message:
      ended === 0
        ? null
        : `${count(ended, 'request', 'requests')} freed up. The ${subject} has the unspent money back.`,
  }
}
