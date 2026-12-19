import { describe, expect, it } from 'vitest'

import { failureCopy, QUOTE_FAILED_COPY as POPUP_QUOTE_FAILED, REFUSAL_COPY } from './approve'
import { ConnectStoreError } from './app-store'
import { ConnectChainReadError, ConnectWrongNetworkError } from './chain'
import {
  AccountChangedError,
  AfterSwapReadError,
  PinnedCardError,
  type FundingPrice,
  QuoteFailedError,
  SwapFailedError,
  type FundStage,
  type PinRefusal,
} from './fund'
import { CARD_FEE_FLOAT_MICROALGOS, type FundLeg } from './fund-plan'
import { GenerationWalkError } from './generation'
import { ConnectLockError } from './op-lock'
import { revokeFailureCopy } from './revoke-store'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'
import type { TopUpRefusal } from './top-up'
import {
  ACCOUNT_CHANGED_COPY,
  ADD_LABEL,
  DELISTED_LINE,
  FOREIGN_KEY_COPY,
  LOCK_BUSY_COPY,
  LOCK_UNSUPPORTED_COPY,
  NOT_AN_AMOUNT,
  pinRefusalCopy,
  READ_FAILED_COPY,
  TOP_UP_CAUTION,
  TOP_UP_SWAP_ASIDE,
  topUpAlgoRow,
  topUpHeld,
  topUpLimit,
  topUpPriceNote,
  topUpTitle,
  QUOTE_FAILED_COPY,
  STORE_FAILED_COPY,
  SWAP_FAILED_COPY,
  TOP_UP_LABEL,
  TOP_UP_STAGE_LABEL,
  topUpDone,
  topUpFailureCopy,
  topUpRefusalCopy,
  WRONG_NETWORK_COPY,
} from './top-up-copy'

const CONVERTED = 'Some of your USDC was converted to ALGO first. That ALGO is in your account.'
const ANYTHING_ELSE = 'Could not read this app’s account, so nothing was sent. Try again.'

describe('the row', () => {
  it('labels the button and each stage', () => {
    expect(TOP_UP_LABEL).toBe('Top up')
    expect(TOP_UP_STAGE_LABEL).toEqual({
      checking: 'Checking…',
      swapping: 'Getting ALGO…',
      confirming: 'Confirming…',
      funding: 'Sending…',
    })
  })

  it('says what was added, to the cent', () => {
    expect(topUpDone(5_000_000n)).toBe('Added $5.00.')
    expect(topUpDone(50_000n)).toBe('Added $0.05.')
    expect(topUpDone(1_234_567n)).toBe('Added $1.234567.')
  })

  it('says why a delisted app gets no top-up', () => {
    expect(DELISTED_LINE).toBe(
      'This app can no longer connect to ZeroSignal, so its account can’t be topped up.',
    )
  })
})

describe('pinRefusalCopy', () => {
  it.each<[PinRefusal, string]>([
    ['switched-off', 'This app has been switched off, so its account can’t be topped up.'],
    [
      'held',
      'This app’s account is now under your key, so it can’t be topped up. Switch it off to get back what is in it.',
    ],
    [
      'foreign',
      'This app’s account is under a key ZeroSignal did not issue, so it can’t be given anything.',
    ],
    [
      'closed',
      'This app closed its account. Connect to ZeroSignal from the app to give it a new one.',
    ],
    [
      'network',
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
    ],
    ['other-card', 'This app’s account has changed since this list was read.'],
  ])('%s', (reason, sentence) => {
    expect(pinRefusalCopy(reason)).toBe(sentence)
  })
})

describe('topUpRefusalCopy', () => {
  const nothingSent = (reason: PinRefusal) => `${pinRefusalCopy(reason)} Nothing was sent.`

  it.each<[TopUpRefusal, string, boolean]>([
    [
      'costs-more',
      'The cost changed before this was sent, so nothing was sent. Check it and try again.',
      true,
    ],
    ['switched-off', nothingSent('switched-off'), false],
    ['held', nothingSent('held'), false],
    ['foreign', nothingSent('foreign'), false],
    ['closed', nothingSent('closed'), false],
    ['network', nothingSent('network'), true],
    ['other-card', nothingSent('other-card'), true],
    // The engine's names for what the pinned read refuses first.
    ['card-killed', nothingSent('held'), false],
    ['card-foreign', nothingSent('foreign'), false],
    ['over-max', 'Your account can’t give this app that much any more, so nothing was sent.', true],
    ['no-usdc', 'Your account can’t give this app that much any more, so nothing was sent.', true],
    ['needs-algo', 'Your account needs more ALGO to top this app up. Nothing was sent.', true],
    [
      'account-changed',
      'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      false,
    ],
    ['origin-not-allowed', DELISTED_LINE, false],
    [
      'not-algorand',
      'This passkey pays on Solana. Only an account that pays on Algorand can top up an app.',
      false,
    ],
    ['no-credential', 'Sign in to ZeroSignal again, then try again.', false],
  ])('%s', (reason, message, retryable) => {
    expect(topUpRefusalCopy(reason, { converted: false })).toEqual({ message, retryable })
    // After a conversion, every refusal says where that ALGO went.
    expect(topUpRefusalCopy(reason, { converted: true })).toEqual({
      message: `${message} ${CONVERTED}`,
      retryable,
    })
  })
})

describe('topUpFailureCopy', () => {
  const cause = new Error('x')

  it.each<[string, unknown, FundStage, string, boolean]>([
    [
      'lock busy',
      new ConnectLockError('busy'),
      'checking',
      'ZeroSignal is busy with your account in another tab. Try again in a moment.',
      true,
    ],
    [
      'lock unsupported',
      new ConnectLockError('unsupported'),
      'checking',
      'This browser can’t do this: it is missing a feature ZeroSignal needs to do it safely.',
      false,
    ],
    [
      'could not save',
      new ConnectStoreError('disk full'),
      'checking',
      'Could not save this app on this device, so nothing was sent. Try again.',
      true,
    ],
    [
      'conversion failed',
      new SwapFailedError(cause),
      'confirming',
      'The conversion of USDC to ALGO did not go through, so nothing left your account. Try again.',
      true,
    ],
    ['read after the swap', new AfterSwapReadError(cause), 'checking', ANYTHING_ELSE, true],
    [
      'no price',
      new QuoteFailedError(cause),
      'checking',
      'Could not get a price for converting USDC to ALGO. Try again.',
      true,
    ],
    ...(
      [
        ['group not sent', new GroupNotSentError(cause)],
        ['group refused', new GroupRejectedError(400, 'overspend', ['T'])],
        ['group expired', new GroupExpiredError(['T'], 9n)],
      ] as const
    ).map(
      ([name, err]) =>
        [
          name,
          err,
          'funding',
          'The payment to the app did not go through, so nothing was sent to it. Try again.',
          true,
        ] as [string, unknown, FundStage, string, boolean],
    ),
    [
      'undecided while swapping',
      new Error('router lost it'),
      'swapping',
      'Could not confirm the conversion of USDC to ALGO. Nothing was sent to the app. Wait a minute, then try again.',
      true,
    ],
    [
      'undecided while confirming',
      new Error('router lost it'),
      'confirming',
      'Could not confirm the conversion of USDC to ALGO. Nothing was sent to the app. Wait a minute, then try again.',
      true,
    ],
    [
      'undecided while sending',
      new GroupUndecidedError(['T'], 9n),
      'funding',
      'Could not confirm the payment to the app. Wait a minute, and this list will show whether it arrived.',
      true,
    ],
    [
      'wrong network',
      new ConnectWrongNetworkError('mainnet'),
      'checking',
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
      true,
    ],
    [
      'account changed',
      new AccountChangedError(),
      'checking',
      'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      false,
    ],
    [
      'no generation left',
      new GenerationWalkError('all revoked'),
      'checking',
      'This app has been switched off, so its account can’t be topped up. Nothing was sent.',
      false,
    ],
    [
      'a pinned refusal',
      new PinnedCardError('closed'),
      'checking',
      'This app closed its account. Connect to ZeroSignal from the app to give it a new one. Nothing was sent.',
      false,
    ],
    ['a chain read', new ConnectChainReadError('timed out'), 'checking', ANYTHING_ELSE, true],
    ['anything else', new Error('boom'), 'checking', ANYTHING_ELSE, true],
  ])('%s', (_name, err, stage, message, retryable) => {
    expect(topUpFailureCopy(err, stage, { converted: false })).toEqual({ message, retryable })
  })

  it.each<[string, unknown, FundStage]>([
    ['refused group', new GroupRejectedError(400, 'overspend', ['T']), 'funding'],
    ['undecided send', new GroupUndecidedError(['T'], 9n), 'funding'],
    ['read after the swap', new AfterSwapReadError(), 'checking'],
    ['pinned refusal', new PinnedCardError('switched-off'), 'checking'],
  ])('adds the conversion to a %s', (_name, err, stage) => {
    const plain = topUpFailureCopy(err, stage, { converted: false }).message
    expect(topUpFailureCopy(err, stage, { converted: true }).message).toBe(`${plain} ${CONVERTED}`)
  })

  // These already say what became of the conversion.
  it.each<[string, unknown, FundStage]>([
    ['conversion failed', new SwapFailedError(new Error('x')), 'confirming'],
    ['conversion unconfirmed', new Error('router lost it'), 'confirming'],
  ])('adds nothing to %s', (_name, err, stage) => {
    const plain = topUpFailureCopy(err, stage, { converted: false }).message
    expect(topUpFailureCopy(err, stage, { converted: true }).message).toBe(plain)
  })
})

// Shared sentences, written out again here so Settings need not import the
// popup: held equal, so neither can drift from the other.
describe('sentences shared with the popup and with the switch-off', () => {
  it('matches the popup', () => {
    expect(FOREIGN_KEY_COPY).toBe(REFUSAL_COPY['card-foreign'])
    expect(pinRefusalCopy('foreign')).toBe(REFUSAL_COPY['card-foreign'])
    expect(STORE_FAILED_COPY).toBe(failureCopy(new ConnectStoreError('x'), 'checking'))
    expect(SWAP_FAILED_COPY).toBe(failureCopy(new SwapFailedError(new Error('x')), 'confirming'))
    expect(QUOTE_FAILED_COPY).toBe(POPUP_QUOTE_FAILED)
  })

  it('matches Settings’ switch-off', () => {
    expect(WRONG_NETWORK_COPY).toBe(
      revokeFailureCopy(new ConnectWrongNetworkError('mainnet')).message,
    )
    expect(LOCK_BUSY_COPY).toBe(revokeFailureCopy(new ConnectLockError('busy')).message)
    expect(LOCK_UNSUPPORTED_COPY).toBe(
      revokeFailureCopy(new ConnectLockError('unsupported')).message,
    )
  })
})

describe('the dialog', () => {
  it('titles it with the origin and says what the account holds, rounded down', () => {
    expect(topUpTitle('app.example.com')).toBe('Top up app.example.com')
    expect(topUpHeld(370_000n)).toBe('Its account has $0.37 in it.')
    expect(topUpHeld(12_349_999n)).toBe('Its account has $12.34 in it.')
    expect(topUpHeld(0n)).toBe('Its account has $0.00 in it.')
  })

  it('labels the field and states its limit, rounded down and never below nothing', () => {
    expect(ADD_LABEL).toBe('Add')
    expect(topUpLimit(11_939_999n)).toBe('Up to $11.93')
    expect(topUpLimit(-5n)).toBe('Up to $0.00')
    // A card already holding more than the account allows: never a negative limit.
    expect(topUpLimit(-5_000_000n)).toBe('Up to $0.00')
  })

  it('says why Top up is off for the amount typed', () => {
    expect(NOT_AN_AMOUNT).toBe('Enter an amount in dollars.')
    expect(topUpPriceNote('over-max')).toBe('That is more than your account can give this app.')
    expect(topUpPriceNote('no-usdc')).toBe(
      'Add money to your ZeroSignal account before topping up an app.',
    )
    expect(topUpPriceNote('needs-algo')).toBe('Your account needs more ALGO to top this app up.')
    expect(topUpPriceNote('card-killed')).toBe(pinRefusalCopy('held'))
    expect(topUpPriceNote('card-foreign')).toBe(pinRefusalCopy('foreign'))
  })

  it('says a read failed, and that the account changed', () => {
    expect(READ_FAILED_COPY).toBe('Could not read this app’s account.')
    expect(ACCOUNT_CHANGED_COPY).toBe(
      'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
    )
  })

  it('cautions that the app controls what it is given', () => {
    expect(TOP_UP_CAUTION).toEqual({
      lead: 'The app controls everything you give it.',
      rest: 'It can spend it on chats or send it anywhere. Give only what you’re willing to hand over. It can’t reach your own account.',
    })
  })

  it('says why a conversion runs', () => {
    expect(TOP_UP_SWAP_ASIDE).toBe(
      'Your account is short of ALGO for this, so some USDC buys it first. The total allows for the rate moving.',
    )
  })
})

describe('topUpAlgoRow', () => {
  const price = (legs: FundLeg[]) => ({ plan: { legs } }) as unknown as FundingPrice
  const SEND: FundLeg = { kind: 'send-usdc', amount: 1_000_000n }
  const SETUP = {
    term: 'Setup deposit',
    aside:
      'This account’s setup deposit is short of what it needs, so this adds to it. Switch the app off later and what’s left comes back to you.',
  }
  const FLOAT = {
    term: 'For the app’s own network fees',
    aside: 'Its account is low on ALGO for fees, so this adds some.',
  }
  const FEES = { term: 'Network fees', aside: null }

  it.each<[string, FundLeg[], { term: string; aside: string | null }]>([
    ['a USDC opt-in', [{ kind: 'usdc-opt-in' }, SEND], SETUP],
    ['a pool deposit', [{ kind: 'pool-deposit', amount: 5n, optIn: false }, SEND], SETUP],
    [
      'ALGO to the card past the fee float',
      [{ kind: 'pay-card', amount: CARD_FEE_FLOAT_MICROALGOS + 1n }, SEND],
      SETUP,
    ],
    [
      'ALGO to the card at the fee float',
      [{ kind: 'pay-card', amount: CARD_FEE_FLOAT_MICROALGOS }, SEND],
      FLOAT,
    ],
    ['one µALGO to the card', [{ kind: 'pay-card', amount: 1n }, SEND], FLOAT],
    ['no ALGO to the card', [{ kind: 'pay-card', amount: 0n }, SEND], FEES],
    ['only the USDC', [SEND], FEES],
  ])('%s', (_name, legs, row) => {
    expect(topUpAlgoRow(price(legs))).toEqual(row)
  })
})
