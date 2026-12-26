/**
 * The words a Settings top-up shows: in its dialog, on the row while it runs
 * and after it settles, and the pin refusals both meet. No React, so each
 * sentence is pinned by a test.
 *
 * Nothing from ./approve: importing it would pull the popup's handoff into
 * Settings. Sentences shared with the popup or with the switch-off are
 * written out again here, and a test holds them equal.
 */
import { formatUsdDown, formatUsdExact } from './amount'
import { ConnectStoreError } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import {
  AccountChangedError,
  AfterSwapReadError,
  PinnedGrantError,
  QuoteFailedError,
  SwapFailedError,
  type FundingPrice,
  type FundStage,
  type PinRefusal,
  type SnapshotRefusal,
} from './fund'
import { ConnectLockError } from './op-lock'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'
import type { TopUpRefusal } from './top-up'

/** What a sentence calls the thing the money is for: a connected app, or the user's own grant. */
export type Subject = 'app' | 'grant'

export const TOP_UP_LABEL = 'Top up'

export const TOP_UP_STAGE_LABEL: Record<FundStage, string> = {
  checking: 'Checking…',
  swapping: 'Getting ALGO…',
  confirming: 'Confirming…',
  funding: 'Sending…',
}

export function topUpDone(addedUsdc: bigint): string {
  return `Added $${formatUsdExact(addedUsdc)}.`
}

/** A row that is on, whose origin is off the build's list. */
export const DELISTED_LINE =
  'This app can no longer connect to ZeroSignal, so it can’t be topped up.'

/** Settings' (./revoke-store). */
export const WRONG_NETWORK_COPY =
  'Your Algorand node setting points at another network. Change it in Settings, then try again.'

/** Settings' (./revoke-store). */
export const LOCK_BUSY_COPY =
  'ZeroSignal is busy with your account in another tab. Try again in a moment.'

/** Settings' (./revoke-store). */
export const LOCK_UNSUPPORTED_COPY =
  'This browser can’t do this: it is missing a feature ZeroSignal needs to do it safely.'

/** Settings' (./revoke-store). */
export const ACCOUNT_CHANGED_COPY =
  'Your ZeroSignal account changed in another tab. Close Settings and open it again.'

/** The popup's. */
export const STORE_FAILED_COPY =
  'Could not save this app on this device, so nothing was set aside for it. Try again.'

/** The popup's. */
export const SWAP_FAILED_COPY =
  'The conversion of USDC to ALGO did not go through, so nothing left your account. Try again.'

/** The popup's. */
export const QUOTE_FAILED_COPY = 'Could not get a price for converting USDC to ALGO. Try again.'

export function pinRefusalCopy(reason: PinRefusal, subject: Subject = 'app'): string {
  return reason === 'network'
    ? WRONG_NETWORK_COPY
    : `This ${subject} has been switched off, so it can’t be topped up.`
}

const NOTHING_SENT = 'Nothing was sent.'

export const CONVERTED =
  'Some of your USDC was converted to ALGO first. That ALGO is in your account.'

export interface TopUpFailure {
  message: string
  /** Whether Top up can be offered again beside it. */
  retryable: boolean
}

interface Line {
  message: string
  retryable: boolean
  /** The sentence already says what became of a conversion. */
  speaksOfConversion?: boolean
}

function withConversion(line: Line, converted: boolean): TopUpFailure {
  const message =
    converted && !line.speaksOfConversion ? `${line.message} ${CONVERTED}` : line.message
  return { message, retryable: line.retryable }
}

const pinLine = (reason: PinRefusal, subject: Subject): Line => ({
  message: `${pinRefusalCopy(reason, subject)} ${NOTHING_SENT}`,
  // A switch-off is for good.
  retryable: reason !== 'switched-off',
})

function refusalLine(reason: TopUpRefusal, subject: Subject): Line {
  switch (reason) {
    case 'network':
    case 'switched-off':
      return pinLine(reason, subject)
    case 'costs-more':
      return {
        message:
          'The cost changed before this was sent, so nothing was sent. Check it and try again.',
        retryable: true,
      }
    case 'over-max':
    case 'no-usdc':
      return {
        message: `Your account can’t give this ${subject} that much any more, so nothing was sent.`,
        retryable: true,
      }
    case 'needs-algo':
      return {
        message: `Your account needs more ALGO to top this ${subject} up. ${NOTHING_SENT}`,
        retryable: true,
      }
    case 'account-changed':
      return { message: ACCOUNT_CHANGED_COPY, retryable: false }
    case 'origin-not-allowed':
      return { message: DELISTED_LINE, retryable: false }
    case 'not-algorand':
      return {
        message: `This passkey pays on Solana. Only an account that pays on Algorand can top up ${subject === 'app' ? 'an app' : 'a grant'}.`,
        retryable: false,
      }
    case 'no-credential':
      return { message: 'Sign in to ZeroSignal again, then try again.', retryable: false }
  }
}

export function topUpRefusalCopy(
  reason: TopUpRefusal,
  opts: { converted: boolean; subject?: Subject },
): TopUpFailure {
  return withConversion(refusalLine(reason, opts.subject ?? 'app'), opts.converted)
}

function failureLine(err: unknown, stage: FundStage, subject: Subject): Line {
  const unread = {
    message: `Could not read this ${subject}’s balance, so nothing was sent. Try again.`,
    retryable: true,
  }
  if (err instanceof PinnedGrantError) return refusalLine(err.reason, subject)
  if (err instanceof ConnectLockError) {
    return err.reason === 'busy'
      ? { message: LOCK_BUSY_COPY, retryable: true }
      : { message: LOCK_UNSUPPORTED_COPY, retryable: false }
  }
  if (err instanceof AccountChangedError) return refusalLine('account-changed', subject)
  // Safe at any stage: runFundingAdding records before it signs anything.
  if (err instanceof ConnectStoreError) return { message: STORE_FAILED_COPY, retryable: true }
  if (err instanceof ConnectWrongNetworkError) {
    return { message: WRONG_NETWORK_COPY, retryable: true }
  }
  // Only thrown once the swap cannot land: it may say nothing left.
  if (err instanceof SwapFailedError) {
    return { message: SWAP_FAILED_COPY, retryable: true, speaksOfConversion: true }
  }
  // The swap landed; the read after it did not.
  if (err instanceof AfterSwapReadError) return unread
  // Asked for before any swap is signed or any group sent.
  if (err instanceof QuoteFailedError) {
    return { message: QUOTE_FAILED_COPY, retryable: true, speaksOfConversion: true }
  }
  // Each proves the group cannot land. Not "nothing left your account": a
  // conversion may have run first.
  if (
    err instanceof GroupNotSentError ||
    err instanceof GroupRejectedError ||
    err instanceof GroupExpiredError
  ) {
    return {
      message: 'The payment did not go through, so nothing was sent. Try again.',
      retryable: true,
    }
  }
  switch (stage) {
    case 'swapping':
    case 'confirming':
      // "Confirm": a swap the watch could not decide can still land.
      return {
        message: `Could not confirm the conversion of USDC to ALGO. Nothing was sent to the ${subject}. Wait a minute, then try again.`,
        retryable: true,
        speaksOfConversion: true,
      }
    case 'funding':
      // The group may still land. The row is read again once its window has
      // passed (./grant-runs), and only then is Top up worth offering.
      return {
        message:
          'Could not confirm the payment. Wait a minute, and this list will show whether it arrived.',
        retryable: true,
      }
    case 'checking':
      return unread
  }
}

/** What a top-up that threw at `stage` says on its row. */
export function topUpFailureCopy(
  err: unknown,
  stage: FundStage,
  opts: { converted: boolean; subject?: Subject },
): TopUpFailure {
  return withConversion(failureLine(err, stage, opts.subject ?? 'app'), opts.converted)
}

// The dialog.

export function topUpTitle(originLabel: string): string {
  return `Top up ${originLabel}`
}

/** Under the title: what the app can spend now, rounded down, as a balance is. */
export function topUpHeld(heldUsdc: bigint): string {
  return `It can spend $${formatUsdDown(heldUsdc)} now.`
}

export const ADD_LABEL = 'Add'

/**
 * Under the field. Rounded down: a limit quoted high offers what is then
 * refused. Below nothing (a grant already over what the account allows) it
 * reads $0.00, as formatUsdDown writes anything not above zero.
 */
export function topUpLimit(addUsdc: bigint): string {
  return `Up to $${formatUsdDown(addUsdc)}`
}

/** The popup's. */
export const NOT_AN_AMOUNT = 'Enter an amount in dollars.'

/** The popup's, with Try again. */
export const readFailedCopy = (subject: Subject) =>
  `Could not read what this ${subject} already has.`

/** Why Top up is off for the amount typed, from the read alone. */
export function topUpPriceNote(refusal: SnapshotRefusal, subject: Subject = 'app'): string {
  switch (refusal) {
    case 'over-max':
      // The popup's.
      return `That is more than your account can give this ${subject}.`
    case 'no-usdc':
      return `Add money to your ZeroSignal account before topping up ${subject === 'app' ? 'an app' : 'a grant'}.`
    case 'needs-algo':
      return `Your account needs more ALGO to top this ${subject} up.`
  }
}

export const TOP_UP_SWAP_ASIDE =
  'Your account is short of ALGO for this, so some USDC buys it first. The total allows for the rate moving.'

const SETUP_SHORT_ASIDE =
  'This app’s setup deposit is short of what it needs, so this adds to it. All but the network’s fees comes back when you switch the app off.'

/**
 * The cost card's ALGO row for a top-up. The grant was made with its whole
 * deposit, so more is needed only when a grant was set up for fewer tickets
 * than the SDK's CONNECT_TICKET_SLOTS now asks for, or part of it was taken
 * out with another tool.
 */
export function topUpAlgoRow(price: FundingPrice): { term: string; aside: string | null } {
  return price.plan.deposit > 0n
    ? { term: 'Setup deposit', aside: SETUP_SHORT_ASIDE }
    : { term: 'Network fees', aside: null }
}
