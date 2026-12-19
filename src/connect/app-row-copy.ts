/**
 * The words Settings → App accounts shows for a row and its switch-off
 * dialog, from the row's read (./app-rows) and its runs (./revoke-store,
 * ./top-up-store). No React, so each sentence and the state it belongs to are
 * pinned by a test.
 *
 * What comes back is said in USDC and ALGO, "to your balance": the autoswap
 * may turn returned ALGO into USDC afterwards, so no sentence says which.
 */
import { formatAlgoCeil, formatUsdExact } from './amount'
import type { AppRow } from './app-rows'
import type { RevokeOutcome, RevokeStage } from './revoke'
import type { RevokeProgress } from './revoke-store'
import { DELISTED_LINE, TOP_UP_STAGE_LABEL, topUpDone } from './top-up-copy'
import type { TopUpProgress } from './top-up-store'

export const STAGE_LABEL: Record<RevokeStage, string> = {
  checking: 'Checking…',
  'switching-off': 'Switching off…',
  confirming: 'Confirming…',
  returning: 'Getting your money back…',
}

/**
 * `switch-off` is offered exactly while the record is still to be written,
 * and so asks first (./ui/revoke-dialog); `get-rest` only once it is.
 */
export type RowControl = 'switch-off' | 'get-rest'

export const CONTROL_LABEL: Record<RowControl, string> = {
  'switch-off': 'Switch off',
  'get-rest': 'Get the rest back',
}

const usd = (base: bigint) => `$${formatUsdExact(base)}`

/**
 * µALGO to two decimals, for a figure the sentence calls "about": the fees and
 * a pool that moves while a request runs make anything finer false precision.
 * Never "0.00" for something that is there.
 */
export function formatAlgoAbout(microalgos: bigint): string {
  let hundredths = (microalgos + 5_000n) / 10_000n
  if (hundredths === 0n && microalgos > 0n) hundredths = 1n
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, '0')}`
}

/**
 * µALGO that came back, rounded DOWN to the thousandth, at least two decimals:
 * the figure is before the fee the user's account paid, so it must not be
 * rounded up as well.
 */
export function formatAlgoBack(microalgos: bigint): string {
  const thousandths = microalgos / 1_000n
  const text = `${thousandths / 1_000n}.${(thousandths % 1_000n).toString().padStart(3, '0')}`
  return text.endsWith('0') ? text.slice(0, -1) : text
}

// "$0.50 and about 0.72 ALGO", "$0.50", "about 0.72 ALGO"; null for nothing.
function amountPhrase(usdc: bigint, algo: bigint): { text: string; plural: boolean } | null {
  const about = `about ${formatAlgoAbout(algo)} ALGO`
  if (usdc > 0n && algo > 0n) return { text: `${usd(usdc)} and ${about}`, plural: true }
  if (usdc > 0n) return { text: usd(usdc), plural: false }
  if (algo > 0n) return { text: about, plural: false }
  return null
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

// "$0.50 and about 0.72 ALGO are still to come back.", "About 0.72 ALGO is in it."
function amountsSentence(
  usdc: bigint,
  algo: bigint,
  predicate: { one: string; many: string },
): string | null {
  const phrase = amountPhrase(usdc, algo)
  if (phrase === null) return null
  return `${capitalized(phrase.text)} ${phrase.plural ? predicate.many : predicate.one}`
}

const stillToCome = (usdc: bigint, algo: bigint) =>
  amountsSentence(usdc, algo, {
    one: 'is still to come back.',
    many: 'are still to come back.',
  })

/**
 * "$0.50 and 0.734 ALGO came back to your balance.", or null for nothing.
 * ALGO under a thousandth is nothing here: rounded down it would read "0.00".
 */
export function cameBack(returned: { usdc: bigint; algo: bigint }): string | null {
  const parts: string[] = []
  if (returned.usdc > 0n) parts.push(usd(returned.usdc))
  if (returned.algo >= 1_000n) parts.push(`${formatAlgoBack(returned.algo)} ALGO`)
  return parts.length === 0 ? null : `${parts.join(' and ')} came back to your balance.`
}

export const FOREIGN_LINE = 'Under a key ZeroSignal did not issue'
const HELD_LINE =
  'This app’s account is now under your key. Switch it off to get back what is in it.'
export const SWITCHED_OFF = 'Switched off'

/**
 * The one line for the accounts that could not be read and were switched off
 * and empty when this device last read them (./off-empty-cards). "Switched
 * off" is said as a fact: a tombstone is never deleted.
 */
export function unreadOffEmptyLine(count: number): string {
  return count === 1
    ? 'Couldn’t read 1 app account that is switched off. It was empty the last time this device read it.'
    : `Couldn’t read ${count} app accounts that are switched off. They were empty the last time this device read them.`
}

/** The line a row's state gives it, before anything this session did. */
function stateLine(row: AppRow): string | null {
  switch (row.state) {
    case 'live':
    case 'hidden':
    case 'off-empty':
      return null
    case 'foreign':
      return FOREIGN_LINE
    // The app rekeyed its card to the user's account itself, as a run of
    // this app's never leaves it: the user may never have pressed anything.
    case 'held':
      return HELD_LINE
    case 'finishing-waiting': {
      const rest = stillToCome(row.usdc, row.backNow.algo + row.backLater)
      return `Waiting for a request the app started.${rest ? ` ${rest}` : ''}`
    }
    case 'finishing-ready':
      return stillToCome(row.backNow.usdc, row.backNow.algo + row.backLater)
    case 'exposed': {
      // The USDC alone when there is any, as the plan words it; the ALGO
      // otherwise, so a row never reads as holding nothing.
      const inIt = amountsSentence(row.usdc, row.usdc > 0n ? 0n : row.backNow.algo, {
        one: 'is in it.',
        many: 'are in it.',
      })
      return `Switched off, but its old key still works.${inIt ? ` ${inIt}` : ''}`
    }
    case 'off-leftover':
      if (row.foreign) return 'Its account is under a key ZeroSignal did not issue.'
      if (row.usdcStuck) return 'Its USDC can’t come back until your account can hold USDC.'
      return 'What is left in its account cannot be moved.'
  }
}

function stateControl(row: AppRow): RowControl | null {
  switch (row.state) {
    case 'live':
    case 'foreign':
    case 'held':
      return 'switch-off'
    case 'finishing-ready':
    case 'exposed':
      return 'get-rest'
    case 'finishing-waiting':
    case 'off-leftover':
    case 'off-empty':
    case 'hidden':
      return null
  }
}

/** What this session's finished run says, or null to let the row's state speak. */
function finishedLine(
  outcome: Exclude<RevokeOutcome, { kind: 'refused' }>,
  row: AppRow,
): string | null {
  switch (outcome.kind) {
    case 'nothing-to-do':
      return null
    case 'exposed':
      return 'Switched off for new connections, but its old key couldn’t be turned off. Try again.'
    case 'done':
      return cameBack(outcome.returned)
    case 'finishing': {
      const back = cameBack(outcome.returned)
      // The row read after the run decides which: the run's own state can be
      // a ticket that has settled since.
      if (row.state === 'finishing-ready')
        return back ? `${back} The rest can come back now.` : null
      return back
        ? `${back} The rest comes back after the app’s request finishes.`
        : 'What is in its account comes back after the app’s request finishes.'
    }
  }
}

export interface RowView {
  /** Nothing to show: the row is left out of the list. */
  hidden: boolean
  /** Short status on the origin's line. */
  side: 'balance' | 'switched-off' | null
  /** The sentence under it. */
  detail: string | null
  /** A failed run's sentence, under the state's. */
  failure: string | null
  control: RowControl | null
  /** Whether Top up is offered beside the control. */
  topUp: boolean
  /** The run's stage, shown where the controls go. */
  working: string | null
}

/** What a row needs to know of top-ups. */
export interface TopUpContext {
  /** The row's origin is on the build's list (./origin-policy) for its network. */
  originAllowed: boolean
  progress: TopUpProgress
  /**
   * Which run settled last, when both have a result: only that one's shows.
   * The other is about the card as it was before.
   */
  newer: 'revoke' | 'top-up'
}

const IDLE_TOP_UP: TopUpProgress = { kind: 'idle' }

/**
 * `topUps` null: the caller says nothing of top-ups, and the row offers none
 * and judges no origin.
 */
export function rowView(
  row: AppRow,
  progress: RevokeProgress,
  topUps: TopUpContext | null = null,
): RowView {
  const topUp = topUps?.progress ?? IDLE_TOP_UP
  const newer = topUps?.newer ?? 'revoke'
  const working = progress.kind === 'working' || topUp.kind === 'working'
  // One result at a time: a run under way hides both older ones; else the
  // later to settle.
  const showRevoke =
    topUp.kind !== 'working' &&
    (topUp.kind === 'idle' || progress.kind === 'working' || newer === 'revoke')
  const showTopUp =
    progress.kind !== 'working' &&
    (progress.kind === 'idle' || topUp.kind === 'working' || newer === 'top-up')
  const revoked =
    row.state !== 'live' &&
    row.state !== 'foreign' &&
    row.state !== 'held' &&
    row.state !== 'hidden'
  const finished =
    showRevoke && progress.kind === 'finished' && progress.outcome.kind !== 'nothing-to-do'
      ? progress
      : null
  // A top-up's result is about a live card. Read again as anything else (the
  // app switched off elsewhere, or its account closed), the state speaks
  // instead: "Added $5.00." in place of "Switched off" would hide what
  // happened since. A failure that cannot be retried stays: each says why the
  // top-up could not happen and that nothing was sent, which the state's
  // own line does not, and none contradicts it.
  const topUpResult =
    !showTopUp || topUp.kind === 'idle' || topUp.kind === 'working'
      ? null
      : row.state === 'live' || (topUp.kind === 'failed' && !topUp.retryable)
        ? topUp
        : null
  const hidden =
    progress.kind === 'idle' &&
    topUp.kind !== 'working' &&
    topUpResult === null &&
    (row.state === 'hidden' || row.state === 'off-empty')
  const allowed = topUps?.originAllowed ?? false
  const delisted = topUps !== null && row.state === 'live' && !allowed
  let detail = delisted ? DELISTED_LINE : stateLine(row)
  if (finished) detail = finishedLine(finished.outcome, row) ?? detail
  if (topUpResult?.kind === 'finished') detail = topUpDone(topUpResult.added)
  let failure: string | null = null
  if (showRevoke && progress.kind === 'failed') failure = progress.message
  if (topUpResult?.kind === 'failed') failure = topUpResult.message
  const control = stateControl(row)
  return {
    hidden,
    side: finished || revoked ? 'switched-off' : row.state === 'live' ? 'balance' : null,
    detail,
    failure,
    control: working || (progress.kind === 'failed' && !progress.retryable) ? null : control,
    topUp:
      row.state === 'live' && allowed && !working && !(topUp.kind === 'failed' && !topUp.retryable),
    working:
      progress.kind === 'working'
        ? STAGE_LABEL[progress.stage]
        : topUp.kind === 'working'
          ? TOP_UP_STAGE_LABEL[topUp.stage]
          : null,
  }
}

// "0.1": rounded up to the thousandth, then trimmed. A cost is never
// understated.
function formatAlgoCost(microalgos: bigint): string {
  return formatAlgoCeil(microalgos).replace(/\.?0+$/, '')
}

/**
 * What the record costs, as the kill will pay it: what the contract's box for
 * it needs, or nothing to say once it is written. The figure is the plan's,
 * read from the contract, so the sentence is computed rather than written out.
 */
function recordCost(row: AppRow): string | null {
  const record = row.kill?.record ?? 0n
  return record > 0n
    ? `Recording this costs ${formatAlgoCost(record)} ALGO, which does not come back.`
    : null
}

export interface SwitchOffCopy {
  title: string
  /** Paragraphs; empty when the switch-off is refused. */
  body: string[]
  /** Why it cannot be done now; the dialog then offers no Switch off. */
  refusal: string | null
}

export function switchOffCopy(originLabel: string, row: AppRow): SwitchOffCopy {
  const title = `Switch off ${originLabel}?`
  if (row.kill !== null && row.kill.shortfall > 0n) {
    return {
      title,
      body: [],
      refusal: `Your account needs ${formatAlgoCeil(row.kill.shortfall)} more ALGO to switch this app off. Add some, then try again.`,
    }
  }
  const cost = recordCost(row)
  const withCost = (first: string) => (cost ? [first, cost] : [first])
  if (row.foreign) {
    return {
      title,
      body: withCost(
        'Its account is under a key ZeroSignal did not issue, so nothing in it can come back. Switching it off makes sure a new connection from this app gets a new account.',
      ),
      refusal: null,
    }
  }
  const held = row.state === 'held'
  const stops = held
    ? 'This app’s account is already under your key. Switching it off records that, so a new connection from this app gets a new account.'
    : 'The key this app holds stops working at once.'
  let first: string
  if (row.usdcStuck) {
    first = `${stops} Your account can’t hold USDC, so what is in the app’s account can’t come back yet.`
  } else if (row.openTickets > 0n) {
    const later = formatAlgoAbout(row.backLater)
    first =
      row.backNow.usdc > 0n
        ? `${stops} The ${usd(row.backNow.usdc)} in its account comes back to your balance now, and about ${later} ALGO after the request the app started finishes.`
        : `${stops} About ${later} ALGO in its account comes back to your balance after the request the app started finishes.`
    first += ' That request is still paid for, at up to its reserved price.'
  } else {
    const what = amountPhrase(row.backNow.usdc, row.backNow.algo)
    if (what === null) first = stops
    else if (held)
      first = `${stops} What is in its account comes back to your balance: ${what.text}.`
    else
      first = `The key this app holds stops working at once, and what is in its account comes back to your balance: ${what.text}.`
  }
  return { title, body: withCost(first), refusal: null }
}
