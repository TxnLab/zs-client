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
  PinnedCardError,
  QuoteFailedError,
  SwapFailedError,
  type FundingPrice,
  type FundStage,
  type PinRefusal,
  type SnapshotRefusal,
} from './fund'
import { CARD_FEE_FLOAT_MICROALGOS } from './fund-plan'
import { GenerationWalkError } from './generation'
import { ConnectLockError } from './op-lock'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'
import type { TopUpRefusal } from './top-up'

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

/** A live row whose origin is off the build's list. */
export const DELISTED_LINE =
  'This app can no longer connect to ZeroSignal, so its account can’t be topped up.'

/** The popup's; also what a top-up says about a card under a foreign key. */
export const FOREIGN_KEY_COPY =
  'This app’s account is under a key ZeroSignal did not issue, so it can’t be given anything.'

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
  'Could not save this app on this device, so nothing was sent. Try again.'

/** The popup's. */
export const SWAP_FAILED_COPY =
  'The conversion of USDC to ALGO did not go through, so nothing left your account. Try again.'

/** The popup's. */
export const QUOTE_FAILED_COPY = 'Could not get a price for converting USDC to ALGO. Try again.'

const PIN_REFUSAL_COPY: Record<PinRefusal, string> = {
  network: WRONG_NETWORK_COPY,
  'switched-off': 'This app has been switched off, so its account can’t be topped up.',
  'other-card': 'This app’s account has changed since this list was read.',
  held: 'This app’s account is now under your key, so it can’t be topped up. Switch it off to get back what is in it.',
  foreign: FOREIGN_KEY_COPY,
  closed: 'This app closed its account. Connect to ZeroSignal from the app to give it a new one.',
}

export function pinRefusalCopy(reason: PinRefusal): string {
  return PIN_REFUSAL_COPY[reason]
}

const NOTHING_SENT = 'Nothing was sent.'

const CONVERTED = 'Some of your USDC was converted to ALGO first. That ALGO is in your account.'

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

// Each can only change by the user's hand or the app's: the row, read again,
// says what to do instead.
const FINAL_PIN: ReadonlySet<PinRefusal> = new Set(['switched-off', 'held', 'foreign', 'closed'])

const pinLine = (reason: PinRefusal): Line => ({
  message: `${PIN_REFUSAL_COPY[reason]} ${NOTHING_SENT}`,
  retryable: !FINAL_PIN.has(reason),
})

const OVER_LIMIT = 'Your account can’t give this app that much any more, so nothing was sent.'

function refusalLine(reason: TopUpRefusal): Line {
  switch (reason) {
    case 'network':
    case 'switched-off':
    case 'other-card':
    case 'held':
    case 'foreign':
    case 'closed':
      return pinLine(reason)
    // The pinned read refuses these first; the engine's own names for them.
    case 'card-killed':
      return pinLine('held')
    case 'card-foreign':
      return pinLine('foreign')
    case 'costs-more':
      return {
        message:
          'The cost changed before this was sent, so nothing was sent. Check it and try again.',
        retryable: true,
      }
    case 'over-max':
    case 'no-usdc':
      return { message: OVER_LIMIT, retryable: true }
    case 'needs-algo':
      return {
        message: `Your account needs more ALGO to top this app up. ${NOTHING_SENT}`,
        retryable: true,
      }
    case 'account-changed':
      return { message: ACCOUNT_CHANGED_COPY, retryable: false }
    case 'origin-not-allowed':
      return { message: DELISTED_LINE, retryable: false }
    case 'not-algorand':
      return {
        message:
          'This passkey pays on Solana. Only an account that pays on Algorand can top up an app.',
        retryable: false,
      }
    case 'no-credential':
      return { message: 'Sign in to ZeroSignal again, then try again.', retryable: false }
  }
}

export function topUpRefusalCopy(reason: TopUpRefusal, opts: { converted: boolean }): TopUpFailure {
  return withConversion(refusalLine(reason), opts.converted)
}

const ANYTHING_ELSE = 'Could not read this app’s account, so nothing was sent. Try again.'

function failureLine(err: unknown, stage: FundStage): Line {
  if (err instanceof PinnedCardError) return refusalLine(err.reason)
  if (err instanceof ConnectLockError) {
    return err.reason === 'busy'
      ? { message: LOCK_BUSY_COPY, retryable: true }
      : { message: LOCK_UNSUPPORTED_COPY, retryable: false }
  }
  // Every generation up to the walk's limit is revoked, the row's among them.
  if (err instanceof GenerationWalkError) return pinLine('switched-off')
  if (err instanceof AccountChangedError) return refusalLine('account-changed')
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
  if (err instanceof AfterSwapReadError) return { message: ANYTHING_ELSE, retryable: true }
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
      message: 'The payment to the app did not go through, so nothing was sent to it. Try again.',
      retryable: true,
    }
  }
  switch (stage) {
    case 'swapping':
    case 'confirming':
      // "Confirm": a swap the watch could not decide can still land.
      return {
        message:
          'Could not confirm the conversion of USDC to ALGO. Nothing was sent to the app. Wait a minute, then try again.',
        retryable: true,
        speaksOfConversion: true,
      }
    case 'funding':
      // The group may still land. The row is read again once its window has
      // passed (./top-up-store), and only then is Top up worth offering.
      return {
        message:
          'Could not confirm the payment to the app. Wait a minute, and this list will show whether it arrived.',
        retryable: true,
      }
    case 'checking':
      return { message: ANYTHING_ELSE, retryable: true }
  }
}

/** What a top-up that threw at `stage` says on its row. */
export function topUpFailureCopy(
  err: unknown,
  stage: FundStage,
  opts: { converted: boolean },
): TopUpFailure {
  return withConversion(failureLine(err, stage), opts.converted)
}

// The dialog.

export function topUpTitle(originLabel: string): string {
  return `Top up ${originLabel}`
}

/** Under the title: what the card holds, rounded down, as a balance is. */
export function topUpHeld(cardUsdc: bigint): string {
  return `Its account has $${formatUsdDown(cardUsdc)} in it.`
}

export const ADD_LABEL = 'Add'

/**
 * Under the field. Rounded down: a limit quoted high offers what is then
 * refused. Below nothing (a card already over what the account allows) it
 * reads $0.00, as formatUsdDown writes anything not above zero.
 */
export function topUpLimit(addUsdc: bigint): string {
  return `Up to $${formatUsdDown(addUsdc)}`
}

/** The popup's. */
export const NOT_AN_AMOUNT = 'Enter an amount in dollars.'

/** The popup's, with Try again. */
export const READ_FAILED_COPY = 'Could not read this app’s account.'

const PRICE_NOTE: Record<SnapshotRefusal, string> = {
  // The popup's.
  'over-max': 'That is more than your account can give this app.',
  'no-usdc': 'Add money to your ZeroSignal account before topping up an app.',
  'needs-algo': 'Your account needs more ALGO to top this app up.',
  // A pinned read refuses both before any price: the engine's names for them.
  'card-killed': PIN_REFUSAL_COPY.held,
  'card-foreign': FOREIGN_KEY_COPY,
}

/** Why Top up is off for the amount typed, from the read alone. */
export function topUpPriceNote(refusal: SnapshotRefusal): string {
  return PRICE_NOTE[refusal]
}

/** The caution block: its bold first sentence, then the rest. */
export const TOP_UP_CAUTION = {
  lead: 'The app controls everything you give it.',
  rest: 'It can spend it on chats or send it anywhere. Give only what you’re willing to hand over. It can’t reach your own account.',
}

export const TOP_UP_SWAP_ASIDE =
  'Your account is short of ALGO for this, so some USDC buys it first. The total allows for the rate moving.'

const SETUP_SHORT_ASIDE =
  'This account’s setup deposit is short of what it needs, so this adds to it. Switch the app off later and what’s left comes back to you.'

const FEE_FLOAT_ASIDE = 'Its account is low on ALGO for fees, so this adds some.'

/**
 * The cost card's ALGO row for a top-up. The card was set up when the app
 * connected, so ALGO beyond the fees means its setup is short: the app has
 * taken some of it apart since, or the card was set up for a smaller pool
 * than the SDK's CONNECT_TICKET_SLOTS asks for. The chain cannot tell the
 * two apart, so the sentence is true of both. A spent fee float (small, and
 * the app's to spend) is told apart from a closed opt-in or a short pool,
 * which the user should not meet as a surprise.
 */
export function topUpAlgoRow(price: FundingPrice): { term: string; aside: string | null } {
  const legs = price.plan.legs
  const setup = legs.some(
    (leg) =>
      leg.kind === 'usdc-opt-in' ||
      leg.kind === 'pool-deposit' ||
      (leg.kind === 'pay-card' && leg.amount > CARD_FEE_FLOAT_MICROALGOS),
  )
  if (setup) return { term: 'Setup deposit', aside: SETUP_SHORT_ASIDE }
  if (legs.some((leg) => leg.kind === 'pay-card' && leg.amount > 0n)) {
    return { term: 'For the app’s own network fees', aside: FEE_FLOAT_ASIDE }
  }
  return { term: 'Network fees', aside: null }
}
