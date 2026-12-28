import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import { describe, expect, it } from 'vitest'

import type { GrantChangeOutcome } from './grant-owner'
import {
  changeResult,
  closedLine,
  GRANT_CONTROL_LABEL,
  grantOffResult,
  grantRowView,
  grantSwitchOffCopy,
  grantTitle,
  operatorsLine,
  OPERATORS_CHANGED,
  OPERATORS_LABEL,
  releaseResult,
} from './grant-row-copy'
import type { GrantRow } from './grant-rows'
import type { GrantProgress } from './grant-runs'

const NOTHING = { usdc: 0n, algo: 0n }
const IDLE: GrantProgress = { kind: 'idle' }
const overdue = (n: number, verdict: OwnedGrantTicket['verdict'] = 'refundInactive') =>
  Array.from({ length: n }, () => ({ verdict }) as OwnedGrantTicket)

function row(over: Partial<GrantRow> = {}): GrantRow {
  return {
    grantId: '7',
    origin: 'https://a.example',
    state: 'on',
    usdc: 250_000n,
    openTickets: 0n,
    overdue: [],
    operators: [3n, 9n],
    backNow: { usdc: 250_000n, algo: 606_200n },
    backLater: 0n,
    usdcStuck: false,
    shortfall: 0n,
    ...over,
  }
}
const view = (over: Partial<GrantRow> = {}, progress: GrantProgress = IDLE, allowed = true) =>
  grantRowView(row(over), progress, allowed)

describe('the names', () => {
  it('labels the controls', () => {
    expect(GRANT_CONTROL_LABEL).toEqual({
      'switch-off': 'Switch off',
      'get-rest': 'Get the rest back',
      release: 'Free it up',
    })
    expect(OPERATORS_LABEL).toBe('Operators')
  })

  it('names a grant by its site, or its number when this device has no record', () => {
    expect(grantTitle(row(), 'a.example')).toBe('a.example')
    expect(grantTitle(row({ origin: null }), '')).toBe('Grant 7')
  })

  it.each([
    [[], 'Can pay any operator.'],
    [[3n], 'Can pay 1 operator.'],
    [[3n, 9n], 'Can pay 2 operators.'],
  ])('says whom it can pay: %s', (operators, line) => {
    expect(operatorsLine({ operators })).toBe(line)
  })
})

describe('grantRowView: one that works', () => {
  it('shows its balance, whom it can pay, and every control', () => {
    expect(view()).toEqual({
      side: 'balance',
      details: ['Can pay 2 operators.'],
      failure: null,
      controls: ['switch-off'],
      topUp: true,
      operators: true,
      working: null,
    })
  })

  it('gives no top-up to a site off the build’s list, and says why', () => {
    expect(view({}, IDLE, false)).toMatchObject({
      details: [
        'This app can no longer connect to ZeroSignal, so it can’t be topped up.',
        'Can pay 2 operators.',
      ],
      controls: ['switch-off'],
      topUp: false,
      operators: true,
    })
  })

  // A top-up records the grant under its site, and there is no site to name.
  it('offers only Switch off for a grant this device can’t name', () => {
    expect(view({ origin: null }, IDLE, false)).toMatchObject({
      details: [
        'Connected on another device or made with another tool, so this device can’t say which app it is.',
        'Can pay 2 operators.',
      ],
      controls: ['switch-off'],
      topUp: false,
      operators: false,
    })
  })

  it.each([
    [1, 'A request the app started was never answered. Free it up to give the app its money back.'],
    [
      2,
      '2 requests the app started were never answered. Free them up to give the app its money back.',
    ],
  ])('offers to free up %i unanswered', (n, line) => {
    const v = view({ openTickets: BigInt(n), overdue: overdue(n) })
    expect(v.details).toEqual(['Can pay 2 operators.', line])
    expect(v.controls).toEqual(['release', 'switch-off'])
  })

  // It may well have been connected here: the list that says so can't be read.
  it('does not blame another device when this one’s list can’t be read', () => {
    expect(view({ origin: null, recordsUnread: true }, IDLE, false)).toMatchObject({
      details: [
        'This device’s list of apps can’t be read now, so it can’t say which app this is. Close Settings and open it again to retry.',
        'Can pay 2 operators.',
      ],
      controls: ['switch-off'],
    })
  })

  // Ending one of these pays the operator its price, so the app does not get
  // all of the money back.
  it.each([
    [
      overdue(1, 'settleLapsed'),
      'A request the app started was never closed. Free it up to pay its operator and give the app the rest back.',
    ],
    [
      [...overdue(1), ...overdue(1, 'settleLapsed')],
      '2 requests the app started were never closed. Free them up to pay what is owed for them and give the app the rest back.',
    ],
  ])('says an operator is paid where one is owed', (list, line) => {
    const v = view({ openTickets: BigInt(list.length), overdue: list })
    expect(v.details).toEqual(['Can pay 2 operators.', line])
    expect(v.controls).toEqual(['release', 'switch-off'])
  })

  // Its open request may still be answered: there is nothing to free.
  it('says nothing of an open request still in time', () => {
    expect(view({ openTickets: 1n })).toMatchObject({
      details: ['Can pay 2 operators.'],
      controls: ['switch-off'],
    })
  })
})

describe('grantRowView: one that does not', () => {
  it('whose key ran out: Switch off, and nothing more to give it', () => {
    expect(view({ state: 'stopped' })).toMatchObject({
      side: 'balance',
      details: ['Its key no longer works. Switch it off to get back what is in it.'],
      controls: ['switch-off'],
      topUp: false,
      operators: false,
    })
    expect(view({ state: 'stopped', openTickets: 1n, overdue: overdue(1) })).toMatchObject({
      details: [
        'Its key no longer works. Switch it off to get back what is in it.',
        'A request the app started was never answered. Free it up to give the app its money back.',
      ],
      controls: ['release', 'switch-off'],
    })
  })

  it('switched off, with something to come back now', () => {
    expect(view({ state: 'ready' })).toMatchObject({
      side: 'switched-off',
      details: ['$0.25 and about 0.61 ALGO are still to come back.'],
      controls: ['get-rest'],
      topUp: false,
      operators: false,
    })
  })

  it('switched off, waiting for a request', () => {
    const waiting = { state: 'waiting', backNow: NOTHING, backLater: 260_300n } as const
    expect(view({ ...waiting, openTickets: 1n })).toMatchObject({
      side: 'switched-off',
      details: ['Waiting for a request the app started.', 'About 0.26 ALGO is still to come back.'],
      controls: [],
    })
    // Past its deadline the run ends it itself, so there is something to press.
    expect(view({ ...waiting, openTickets: 1n, overdue: overdue(1) }).controls).toEqual([
      'get-rest',
    ])
  })

  it('switched off, with USDC the account can’t hold: why, and no control', () => {
    expect(view({ state: 'ready', usdcStuck: true })).toMatchObject({
      details: ['Its USDC can’t come back until your account can hold USDC.'],
      controls: [],
    })
    // Still working, it can at least be stopped.
    expect(view({ usdcStuck: true }).controls).toEqual(['switch-off'])
  })
})

describe('grantRowView: a run', () => {
  it('shows the stage, and nothing else to press', () => {
    const v = view({ overdue: overdue(1) }, { kind: 'working', label: 'Checking…' })
    expect(v).toMatchObject({
      working: 'Checking…',
      controls: [],
      topUp: false,
      operators: false,
    })
  })

  it('says what it did above the rest', () => {
    const v = view({}, { kind: 'finished', message: 'Added $5.00.' })
    expect(v.details).toEqual(['Added $5.00.', 'Can pay 2 operators.'])
    expect(v.topUp).toBe(true)
    expect(view({}, { kind: 'finished', message: null }).details).toEqual(['Can pay 2 operators.'])
  })

  // A top-up a passkey can never make must not cost the user the way out.
  it('shows a failure, and keeps every way to get the money out', () => {
    const again = view({}, { kind: 'failed', message: 'It broke.', retryable: true })
    expect(again).toMatchObject({ failure: 'It broke.', controls: ['switch-off'], topUp: true })
    const final: GrantProgress = { kind: 'failed', message: 'It broke.', retryable: false }
    expect(view({ openTickets: 1n, overdue: overdue(1) }, final)).toMatchObject({
      failure: 'It broke.',
      controls: ['release', 'switch-off'],
      topUp: false,
      operators: false,
    })
    expect(view({ state: 'ready' }, final).controls).toEqual(['get-rest'])
  })
})

describe('grantSwitchOffCopy', () => {
  const copy = (over: Partial<GrantRow> = {}) => grantSwitchOffCopy('a.example', row(over))

  it('says everything comes back, with the figures', () => {
    expect(copy()).toEqual({
      title: 'Switch off a.example?',
      body: [
        'The key the app holds stops working at once, and what was set aside comes back to your balance: $0.25 and about 0.61 ALGO.',
      ],
      refusal: null,
    })
  })

  it.each([
    [
      { usdc: 250_000n, algo: 345_900n },
      260_300n,
      'The $0.25 it has left and about 0.35 ALGO come back to your balance now, and about 0.26 ALGO more after',
    ],
    [
      { usdc: 250_000n, algo: 0n },
      606_200n,
      'The $0.25 it has left comes back to your balance now, and about 0.61 ALGO after',
    ],
    [
      { usdc: 0n, algo: 345_900n },
      260_300n,
      'About 0.35 ALGO comes back to your balance now, and about 0.26 ALGO more after',
    ],
    [NOTHING, 606_200n, 'About 0.61 ALGO comes back to your balance after'],
  ])(
    'with a request open: what comes now, what after it, and that it is still paid for, %#',
    (backNow, backLater, back) => {
      expect(copy({ openTickets: 1n, backNow, backLater }).body).toEqual([
        `The key the app holds stops working at once. ${back} the request the app started finishes. That request is still paid for, at up to its reserved price.`,
      ])
    },
  )

  it('with several open: speaks of all of them', () => {
    const open = { openTickets: 2n, backLater: 606_200n, backNow: NOTHING }
    expect(copy(open).body).toEqual([
      'The key the app holds stops working at once. About 0.61 ALGO comes back to your balance after the 2 requests the app started finish. Those are still paid for, at up to their reserved prices.',
    ])
  })

  // The run ends the overdue one and waits for the other.
  it.each([
    ['refundInactive', 'What was held for its unanswered request comes back now too.'],
    ['settleLapsed', 'What its overdue request did not cost comes back now too.'],
  ] as const)('with one open and one overdue (%s): what each brings', (verdict, also) => {
    const c = copy({
      openTickets: 2n,
      overdue: overdue(1, verdict),
      backNow: { usdc: 250_000n, algo: 345_900n },
      backLater: 260_300n,
    })
    expect(c.body).toEqual([
      'The key the app holds stops working at once. The $0.25 it has left and about 0.35 ALGO come back to your balance now, and about 0.26 ALGO more after the request the app started finishes. That request is still paid for, at up to its reserved price.',
      also,
    ])
  })

  // The run ends these itself, so nothing is waited for, and only one a node
  // has put in its price for is paid.
  it.each([
    [overdue(1), 'and what was held for its unanswered request'],
    [overdue(2), 'and what was held for its unanswered requests'],
    [overdue(1, 'settleLapsed'), 'and what its overdue request did not cost'],
    [[...overdue(1), ...overdue(1, 'settleLapsed')], 'and what its overdue requests did not cost'],
  ])('with only overdue requests open: it all comes back, %#', (list, held) => {
    const c = copy({
      openTickets: BigInt(list.length),
      overdue: list,
    })
    expect(c.body).toEqual([
      `The key the app holds stops working at once, and what was set aside comes back to your balance: $0.25 and about 0.61 ALGO, ${held}.`,
    ])
  })

  it('with USDC the account can’t hold: that it can’t come back yet', () => {
    expect(copy({ usdcStuck: true, backNow: NOTHING }).body).toEqual([
      'The key the app holds stops working at once. Your account can’t hold USDC, so what was set aside can’t come back yet.',
    ])
  })

  it('warns that a grant this device can’t name stops working for whatever uses it', () => {
    const c = grantSwitchOffCopy('', row({ origin: null }))
    expect(c.title).toBe('Switch off Grant 7?')
    expect(c.body.at(-1)).toBe(
      'This device can’t say which app or tool uses it. Whatever does stops working.',
    )
  })

  it('refuses, saying how much ALGO is missing, rounded up', () => {
    expect(copy({ shortfall: 1_001n })).toEqual({
      title: 'Switch off a.example?',
      body: [],
      refusal: 'Your account needs 0.002 more ALGO to switch this off. Add some, then try again.',
    })
  })
})

describe('what a settled run says', () => {
  const NEEDS_ALGO = {
    kind: 'failed',
    message: 'Your account needs 0.002 more ALGO to do this. Add some, then try again.',
    retryable: true,
  }
  const CHANGED = {
    kind: 'failed',
    message: 'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
    retryable: false,
  }

  it('a switch-off', () => {
    const returned = { usdc: 250_000n, algo: 606_200n }
    const back = {
      kind: 'finished',
      message: '$0.25 and 0.606 ALGO came back to your balance.',
    }
    expect(grantOffResult({ kind: 'done', returned })).toEqual(back)
    expect(grantOffResult({ kind: 'finishing', returned })).toEqual(back)
    expect(grantOffResult({ kind: 'nothing-to-do' })).toEqual({ kind: 'finished', message: null })
    expect(grantOffResult({ kind: 'refused', reason: 'needs-algo', shortfall: 1_001n })).toEqual(
      NEEDS_ALGO,
    )
    expect(grantOffResult({ kind: 'refused', reason: 'account-changed' })).toEqual(CHANGED)
    expect(grantOffResult({ kind: 'refused', reason: 'main-usdc-not-opted-in' })).toEqual({
      kind: 'failed',
      message: 'Your account can’t hold USDC, so this app’s USDC can’t come back to it.',
      retryable: false,
    })
  })

  it('a line for a grant that closed, whose row is gone', () => {
    expect(closedLine('a.example', { usdc: 250_000n, algo: 606_200n })).toBe(
      'a.example: switched off. $0.25 and 0.606 ALGO came back to your balance.',
    )
    expect(closedLine('Grant 7', NOTHING)).toBe('Grant 7: switched off.')
  })

  it('a change of operators', () => {
    const result = (outcome: GrantChangeOutcome) => changeResult(outcome, OPERATORS_CHANGED)
    expect(result({ kind: 'changed' })).toEqual({
      kind: 'finished',
      message: 'Operators changed.',
    })
    expect(result({ kind: 'nothing-to-do' })).toEqual({ kind: 'finished', message: null })
    expect(result({ kind: 'refused', reason: 'needs-algo', shortfall: 1_001n })).toEqual(NEEDS_ALGO)
    expect(result({ kind: 'refused', reason: 'account-changed' })).toEqual(CHANGED)
    expect(result({ kind: 'refused', reason: 'switched-off' })).toEqual({
      kind: 'failed',
      message: 'This app has been switched off, so nothing was changed.',
      retryable: false,
    })
    expect(result({ kind: 'refused', reason: 'costs-more' })).toEqual({
      kind: 'failed',
      message:
        'The cost changed before this was sent, so nothing was changed. Check it and try again.',
      retryable: true,
    })
    expect(result({ kind: 'refused', reason: 'no-secret' })).toEqual({
      kind: 'failed',
      message:
        'None of this grant’s secrets work any more, so nothing was changed. Make one in Secrets, then try again.',
      retryable: true,
    })
  })

  it('call a grant of the user’s own a grant', () => {
    expect(changeResult({ kind: 'refused', reason: 'switched-off' }, 'x', 'grant')).toMatchObject({
      message: 'This grant has been switched off, so nothing was changed.',
    })
    expect(
      grantOffResult({ kind: 'refused', reason: 'main-usdc-not-opted-in' }, 'grant'),
    ).toMatchObject({
      message: 'Your account can’t hold USDC, so this grant’s USDC can’t come back to it.',
    })
    expect(releaseResult(1, 'grant').message).toBe(
      '1 request freed up. The grant has the unspent money back.',
    )
  })

  it('freed-up requests', () => {
    expect(releaseResult(0)).toEqual({ kind: 'finished', message: null })
    expect(releaseResult(1).message).toBe('1 request freed up. The app has the unspent money back.')
    expect(releaseResult(2).message).toBe(
      '2 requests freed up. The app has the unspent money back.',
    )
  })
})
