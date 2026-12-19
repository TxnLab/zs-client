import { describe, expect, it } from 'vitest'

import {
  CONTROL_LABEL,
  STAGE_LABEL,
  cameBack,
  formatAlgoAbout,
  formatAlgoBack,
  rowView,
  switchOffCopy,
  type TopUpContext,
} from './app-row-copy'
import type { AppRow } from './app-rows'
import type { RevokeRowState } from './revoke-plan'
import type { RevokeProgress } from './revoke-store'
import { DELISTED_LINE } from './top-up-copy'
import type { TopUpProgress } from './top-up-store'

const IDLE: RevokeProgress = { kind: 'idle' }
const NOTHING = { usdc: 0n, algo: 0n }

function row(state: RevokeRowState, over: Partial<AppRow> = {}): AppRow {
  return {
    state,
    usdc: 0n,
    openTickets: 0n,
    backNow: NOTHING,
    backLater: 0n,
    foreign: false,
    usdcStuck: false,
    kill: null,
    ...over,
  }
}

const finished = (outcome: Extract<RevokeProgress, { kind: 'finished' }>['outcome']) =>
  ({ kind: 'finished', outcome }) as const

describe('formatAlgoAbout', () => {
  it.each([
    [720_000n, '0.72'],
    [724_999n, '0.72'],
    [725_000n, '0.73'],
    [1_000_000n, '1.00'],
    [4_999n, '0.01'],
    [1n, '0.01'],
    [0n, '0.00'],
  ])('%s µALGO → %s', (micro, text) => expect(formatAlgoAbout(micro)).toBe(text))
})

describe('formatAlgoBack', () => {
  it.each([
    [730_000n, '0.73'],
    [728_999n, '0.728'],
    [700_000n, '0.70'],
    [1_000_000n, '1.00'],
    [999n, '0.00'],
  ])('%s µALGO → %s', (micro, text) => expect(formatAlgoBack(micro)).toBe(text))
})

describe('cameBack', () => {
  // Rounded down to the thousandth, 999 µALGO would read "0.00 ALGO came back".
  it('says nothing of ALGO that rounds to nothing', () => {
    expect(cameBack({ usdc: 0n, algo: 999n })).toBeNull()
    expect(cameBack({ usdc: 500_000n, algo: 999n })).toBe('$0.50 came back to your balance.')
  })

  it('says a thousandth of an ALGO', () => {
    expect(cameBack({ usdc: 0n, algo: 1_000n })).toBe('0.001 ALGO came back to your balance.')
  })

  it('lets the row’s state speak after a run that brought back only dust', () => {
    expect(
      rowView(
        row('off-empty'),
        finished({ kind: 'done', state: 'off-empty', returned: { usdc: 0n, algo: 999n } }),
      ).detail,
    ).toBeNull()
  })
})

describe('rowView: the state alone', () => {
  it('a live row: its balance, and Switch off', () => {
    expect(rowView(row('live', { usdc: 500_000n }), IDLE)).toEqual({
      hidden: false,
      side: 'balance',
      detail: null,
      failure: null,
      control: 'switch-off',
      topUp: false,
      working: null,
    })
  })

  it('a foreign row: the key line, and Switch off', () => {
    expect(rowView(row('foreign', { foreign: true }), IDLE)).toMatchObject({
      side: null,
      detail: 'Under a key ZeroSignal did not issue',
      control: 'switch-off',
    })
  })

  // Held: the card is under the user's key and the record is not written. No
  // run of this app's leaves that, so the user may never have pressed
  // anything: the line must not say a switch-off was started.
  it('a held row: under your key, and Switch off', () => {
    expect(rowView(row('held'), IDLE)).toMatchObject({
      side: null,
      detail: 'This app’s account is now under your key. Switch it off to get back what is in it.',
      control: 'switch-off',
    })
    expect(CONTROL_LABEL['switch-off']).toBe('Switch off')
  })

  // Switch off asks first (the dialog says what the record costs); Get the
  // rest back does not. So Switch off is offered exactly while the record is
  // still to be written, and Get the rest back only once it is.
  it.each<[RevokeRowState, boolean]>([
    ['live', false],
    ['foreign', false],
    ['held', false],
    ['finishing-ready', true],
    ['finishing-waiting', true],
    ['exposed', true],
    ['off-leftover', true],
    ['off-empty', true],
  ])('offers %s a control by whether its record is written', (state, written) => {
    const control = rowView(row(state), IDLE).control
    if (written) expect(control).not.toBe('switch-off')
    else expect(control).toBe('switch-off')
  })

  it('a row waiting on a request: what is still to come, and no control', () => {
    expect(rowView(row('finishing-waiting', { backLater: 720_000n }), IDLE)).toMatchObject({
      side: 'switched-off',
      detail: 'Waiting for a request the app started. About 0.72 ALGO is still to come back.',
      control: null,
    })
  })

  it('a row waiting on a request with nothing figured to come: the waiting line alone', () => {
    expect(rowView(row('finishing-waiting'), IDLE).detail).toBe(
      'Waiting for a request the app started.',
    )
  })

  it.each<[string, Partial<AppRow>, string]>([
    [
      'ALGO only',
      { backNow: { usdc: 0n, algo: 720_000n } },
      'About 0.72 ALGO is still to come back.',
    ],
    ['USDC only', { backNow: { usdc: 500_000n, algo: 0n } }, '$0.50 is still to come back.'],
    [
      'both, now',
      { backNow: { usdc: 500_000n, algo: 720_000n } },
      '$0.50 and about 0.72 ALGO are still to come back.',
    ],
    // A ticket open: the USDC can come now, the ALGO after.
    [
      'USDC now, ALGO later',
      { backNow: { usdc: 500_000n, algo: 0n }, backLater: 720_000n, openTickets: 1n },
      '$0.50 and about 0.72 ALGO are still to come back.',
    ],
  ])(
    'a row ready to finish, %s: what is still to come, and Get the rest back',
    (_n, over, line) => {
      expect(rowView(row('finishing-ready', over), IDLE)).toMatchObject({
        side: 'switched-off',
        detail: line,
        control: 'get-rest',
      })
    },
  )

  it('an exposed row: the old key still works, what is in it, and Get the rest back', () => {
    expect(rowView(row('exposed', { usdc: 500_000n }), IDLE)).toMatchObject({
      side: 'switched-off',
      detail: 'Switched off, but its old key still works. $0.50 is in it.',
      control: 'get-rest',
    })
    expect(rowView(row('exposed', { backNow: { usdc: 0n, algo: 720_000n } }), IDLE).detail).toBe(
      'Switched off, but its old key still works. About 0.72 ALGO is in it.',
    )
  })

  // As the plan words it: the USDC alone when there is any, the ALGO beside
  // it left unsaid.
  it('an exposed row holding both: the USDC alone', () => {
    const both = row('exposed', { usdc: 500_000n, backNow: { usdc: 500_000n, algo: 720_000n } })
    expect(rowView(both, IDLE).detail).toBe(
      'Switched off, but its old key still works. $0.50 is in it.',
    )
  })

  it.each<[string, Partial<AppRow>, string]>([
    ['foreign', { foreign: true }, 'Its account is under a key ZeroSignal did not issue.'],
    [
      'USDC the account cannot take',
      { usdcStuck: true },
      'Its USDC can’t come back until your account can hold USDC.',
    ],
    ['anything else', {}, 'What is left in its account cannot be moved.'],
  ])('an off-leftover row, %s: switched off, why, and no control', (_n, over, line) => {
    expect(rowView(row('off-leftover', over), IDLE)).toMatchObject({
      hidden: false,
      side: 'switched-off',
      detail: line,
      control: null,
    })
  })

  it.each<RevokeRowState>(['off-empty', 'hidden'])('a %s row is hidden', (state) => {
    expect(rowView(row(state), IDLE).hidden).toBe(true)
  })
})

describe('rowView: a run in this session', () => {
  it.each(Object.entries(STAGE_LABEL))(
    'shows the %s stage where the control goes',
    (stage, label) => {
      const view = rowView(row('live'), {
        kind: 'working',
        stage: stage as keyof typeof STAGE_LABEL,
      })
      expect(view.working).toBe(label)
      expect(view.control).toBeNull()
    },
  )

  it('keeps a row under way visible, even one that reads as off and empty', () => {
    expect(rowView(row('off-empty'), { kind: 'working', stage: 'returning' }).hidden).toBe(false)
  })

  it('says what came back, and keeps an off-empty row shown', () => {
    const view = rowView(
      row('off-empty'),
      finished({
        kind: 'done',
        state: 'off-empty',
        returned: { usdc: 500_000n, algo: 730_000n },
      }),
    )
    expect(view).toMatchObject({
      hidden: false,
      side: 'switched-off',
      detail: '$0.50 and 0.73 ALGO came back to your balance.',
      control: null,
    })
  })

  it.each<[string, { usdc: bigint; algo: bigint }, string]>([
    ['only USDC', { usdc: 500_000n, algo: 0n }, '$0.50 came back to your balance.'],
    ['only ALGO', { usdc: 0n, algo: 730_000n }, '0.73 ALGO came back to your balance.'],
  ])('names only what came back: %s', (_n, returned, line) => {
    expect(
      rowView(row('off-empty'), finished({ kind: 'done', state: 'off-empty', returned })).detail,
    ).toBe(line)
  })

  it('lets the state speak when a finished run brought nothing back', () => {
    const view = rowView(
      row('off-leftover', { foreign: true }),
      finished({ kind: 'done', state: 'off-leftover', returned: NOTHING }),
    )
    expect(view.detail).toBe('Its account is under a key ZeroSignal did not issue.')
    expect(view.side).toBe('switched-off')
  })

  it('says the rest follows the request, for a run that left one waiting', () => {
    const r = row('finishing-waiting', { backLater: 720_000n })
    expect(
      rowView(
        r,
        finished({
          kind: 'finishing',
          state: 'finishing-waiting',
          returned: { usdc: 500_000n, algo: 0n },
        }),
      ).detail,
    ).toBe('$0.50 came back to your balance. The rest comes back after the app’s request finishes.')
    expect(
      rowView(r, finished({ kind: 'finishing', state: 'finishing-waiting', returned: NOTHING }))
        .detail,
    ).toBe('What is in its account comes back after the app’s request finishes.')
  })

  it('says the rest can come now, when the row read after the run is ready again', () => {
    const view = rowView(
      row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }),
      finished({
        kind: 'finishing',
        state: 'finishing-waiting',
        returned: { usdc: 500_000n, algo: 0n },
      }),
    )
    expect(view.detail).toBe('$0.50 came back to your balance. The rest can come back now.')
    expect(view.control).toBe('get-rest')
  })

  it('says the old key could not be turned off, and offers the button again', () => {
    const view = rowView(
      row('exposed', { usdc: 500_000n }),
      finished({ kind: 'exposed', returned: NOTHING }),
    )
    expect(view.detail).toBe(
      'Switched off for new connections, but its old key couldn’t be turned off. Try again.',
    )
    expect(view.control).toBe('get-rest')
  })

  it('shows only the chain for a run that had nothing to do', () => {
    const view = rowView(row('off-empty'), finished({ kind: 'nothing-to-do', state: 'off-empty' }))
    expect(view).toMatchObject({ detail: null, side: 'switched-off', hidden: false })
  })

  // The row read after it is what speaks: a run that sent nothing switched
  // nothing off.
  it('leaves a row its own line and control after a run that had nothing to do', () => {
    const view = rowView(row('held'), finished({ kind: 'nothing-to-do', state: 'held' }))
    expect(view).toEqual(rowView(row('held'), IDLE))
    expect(view.side).toBeNull()
  })

  it('shows a failure under the state, and keeps the control when trying again can help', () => {
    const view = rowView(row('live', { usdc: 1n }), {
      kind: 'failed',
      message: 'Nothing was sent. Try again.',
      retryable: true,
    })
    expect(view).toMatchObject({
      side: 'balance',
      failure: 'Nothing was sent. Try again.',
      control: 'switch-off',
    })
  })

  it('drops the control for a failure the same button cannot fix', () => {
    const view = rowView(row('live'), {
      kind: 'failed',
      message: 'Couldn’t check this app’s account.',
      retryable: false,
    })
    expect(view.control).toBeNull()
    expect(view.failure).toBe('Couldn’t check this app’s account.')
  })
})

describe('switchOffCopy', () => {
  // The contract's mbrForTombstone() today, rounded up to the thousandth.
  const COST = 'Recording this costs 0.016 ALGO, which does not come back.'
  const kill = { shortfall: 0n, record: 15_700n }

  it('titles the dialog with the origin', () => {
    expect(switchOffCopy('a.example', row('live', { kill })).title).toBe('Switch off a.example?')
  })

  it('says everything comes back, with the figures, and what the record costs', () => {
    const copy = switchOffCopy(
      'a.example',
      row('live', { kill, usdc: 2_500_000n, backNow: { usdc: 2_500_000n, algo: 630_000n } }),
    )
    expect(copy).toEqual({
      title: 'Switch off a.example?',
      body: [
        'The key this app holds stops working at once, and what is in its account comes back to your balance: $2.50 and about 0.63 ALGO.',
        COST,
      ],
      refusal: null,
    })
  })

  it('with a ticket open: the USDC now, the ALGO after the request, and the request still paid', () => {
    const copy = switchOffCopy(
      'a.example',
      row('live', {
        kill,
        openTickets: 1n,
        backNow: { usdc: 2_500_000n, algo: 0n },
        backLater: 630_000n,
      }),
    )
    expect(copy.body).toEqual([
      'The key this app holds stops working at once. The $2.50 in its account comes back to your balance now, and about 0.63 ALGO after the request the app started finishes. That request is still paid for, at up to its reserved price.',
      COST,
    ])
  })

  it('with a ticket open and no USDC: the ALGO after the request', () => {
    const copy = switchOffCopy(
      'a.example',
      row('live', { kill, openTickets: 1n, backLater: 630_000n }),
    )
    expect(copy.body[0]).toBe(
      'The key this app holds stops working at once. About 0.63 ALGO in its account comes back to your balance after the request the app started finishes. That request is still paid for, at up to its reserved price.',
    )
  })

  it('for a foreign card: nothing can come back, and a new connection gets a new account', () => {
    const copy = switchOffCopy('a.example', row('foreign', { kill, foreign: true }))
    expect(copy.body).toEqual([
      'Its account is under a key ZeroSignal did not issue, so nothing in it can come back. Switching it off makes sure a new connection from this app gets a new account.',
      COST,
    ])
    expect(copy.refusal).toBeNull()
  })

  it('for USDC the user’s account cannot take: says it cannot come back yet', () => {
    const copy = switchOffCopy('a.example', row('live', { kill, usdcStuck: true, usdc: 1n }))
    expect(copy.body[0]).toBe(
      'The key this app holds stops working at once. Your account can’t hold USDC, so what is in the app’s account can’t come back yet.',
    )
  })

  // The figure is what the kill pays for the record, as the plan carries it
  // from the contract: never a literal that could drift from either.
  it('says what the kill pays for the record, and nothing of a cost when it pays none', () => {
    expect(switchOffCopy('a.example', row('live', { kill })).body.at(-1)).toBe(COST)
    expect(
      switchOffCopy('a.example', row('live', { kill: { ...kill, record: 60_000n } })).body.at(-1),
    ).toBe('Recording this costs 0.06 ALGO, which does not come back.')
    const paid = switchOffCopy('a.example', row('live', { kill: { ...kill, record: 0n } }))
    expect(paid.body).toEqual(['The key this app holds stops working at once.'])
    const foreign = switchOffCopy(
      'a.example',
      row('foreign', { foreign: true, kill: { ...kill, record: 0n } }),
    )
    expect(foreign.body).toHaveLength(1)
    expect(foreign.body.join(' ')).not.toContain('ALGO')
  })

  describe('for a held card', () => {
    const LEAD =
      'This app’s account is already under your key. Switching it off records that, so a new connection from this app gets a new account.'

    it('says it is already under your key, what comes back, and what the record costs', () => {
      const copy = switchOffCopy(
        'a.example',
        row('held', { kill, backNow: { usdc: 2_500_000n, algo: 630_000n } }),
      )
      expect(copy).toEqual({
        title: 'Switch off a.example?',
        body: [
          `${LEAD} What is in its account comes back to your balance: $2.50 and about 0.63 ALGO.`,
          COST,
        ],
        refusal: null,
      })
    })

    it('with nothing in it: the lead alone, and the cost', () => {
      expect(switchOffCopy('a.example', row('held', { kill })).body).toEqual([LEAD, COST])
    })

    it('with a ticket open: the USDC now and the ALGO after the request', () => {
      const copy = switchOffCopy(
        'a.example',
        row('held', {
          kill,
          openTickets: 1n,
          backNow: { usdc: 2_500_000n, algo: 0n },
          backLater: 630_000n,
        }),
      )
      expect(copy.body[0]).toBe(
        `${LEAD} The $2.50 in its account comes back to your balance now, and about 0.63 ALGO after the request the app started finishes. That request is still paid for, at up to its reserved price.`,
      )
    })

    it('never says the app’s key stops working: it already has', () => {
      const copy = switchOffCopy('a.example', row('held', { kill, usdcStuck: true, usdc: 1n }))
      expect(copy.body.join(' ')).not.toContain('stops working')
    })
  })

  it('refuses, saying how much ALGO is missing, rounded up, when the account is short', () => {
    const copy = switchOffCopy('a.example', row('live', { kill: { ...kill, shortfall: 11_001n } }))
    expect(copy.refusal).toBe(
      'Your account needs 0.012 more ALGO to switch this app off. Add some, then try again.',
    )
    expect(copy.body).toEqual([])
  })
})

describe('rowView: Top up', () => {
  const ALL_STATES: RevokeRowState[] = [
    'live',
    'foreign',
    'held',
    'finishing-ready',
    'finishing-waiting',
    'exposed',
    'off-leftover',
    'off-empty',
    'hidden',
  ]
  const IDLE_TOP_UP: TopUpProgress = { kind: 'idle' }
  const ctx = (over: Partial<TopUpContext> = {}): TopUpContext => ({
    originAllowed: true,
    progress: IDLE_TOP_UP,
    newer: 'revoke',
    ...over,
  })
  const LIVE = row('live', { usdc: 500_000n })

  // Only a live card is the app's to spend from and the user's to fund: a
  // switched-off one would hand money to a key that no longer works for it.
  it.each(ALL_STATES.map((s) => [s, s === 'live'] as const))(
    'a %s row: Top up offered is %s',
    (state, offered) => {
      expect(rowView(row(state), IDLE, ctx()).topUp).toBe(offered)
    },
  )

  it('offers none to a caller that says nothing of top-ups', () => {
    expect(rowView(LIVE, IDLE).topUp).toBe(false)
  })

  it('offers none to a delisted origin, says why, and still offers Switch off', () => {
    const view = rowView(LIVE, IDLE, ctx({ originAllowed: false }))
    expect(view.topUp).toBe(false)
    expect(view.detail).toBe(DELISTED_LINE)
    expect(view.control).toBe('switch-off')
    expect(view.side).toBe('balance')
  })

  it('says nothing of the origin list on a row that is not live', () => {
    expect(rowView(row('held'), IDLE, ctx({ originAllowed: false })).detail).toBe(
      'This app’s account is now under your key. Switch it off to get back what is in it.',
    )
  })

  it('offers neither control while a top-up is under way, and shows its stage there', () => {
    const view = rowView(LIVE, IDLE, ctx({ progress: { kind: 'working', stage: 'swapping' } }))
    expect(view).toMatchObject({ topUp: false, control: null, working: 'Getting ALGO…' })
  })

  it.each([
    ['checking', 'Checking…'],
    ['swapping', 'Getting ALGO…'],
    ['confirming', 'Confirming…'],
    ['funding', 'Sending…'],
  ] as const)('shows the %s stage as %s', (stage, label) => {
    expect(rowView(LIVE, IDLE, ctx({ progress: { kind: 'working', stage } })).working).toBe(label)
  })

  it('offers no Top up while a switch-off is under way', () => {
    const view = rowView(LIVE, { kind: 'working', stage: 'checking' }, ctx())
    expect(view).toMatchObject({ topUp: false, control: null, working: 'Checking…' })
  })

  it('says what was added once a top-up is done, and offers Top up again', () => {
    const view = rowView(LIVE, IDLE, ctx({ progress: { kind: 'finished', added: 5_000_000n } }))
    expect(view).toMatchObject({
      detail: 'Added $5.00.',
      failure: null,
      topUp: true,
      control: 'switch-off',
    })
  })

  it('shows a failure, and offers Top up again when trying again can help', () => {
    const view = rowView(
      LIVE,
      IDLE,
      ctx({ progress: { kind: 'failed', message: 'It broke.', retryable: true } }),
    )
    expect(view).toMatchObject({ failure: 'It broke.', topUp: true, control: 'switch-off' })
  })

  it('offers no Top up after a failure trying again cannot fix, and keeps Switch off', () => {
    const view = rowView(
      LIVE,
      IDLE,
      ctx({ progress: { kind: 'failed', message: 'Gone.', retryable: false } }),
    )
    expect(view).toMatchObject({ failure: 'Gone.', topUp: false, control: 'switch-off' })
  })

  describe('only the newest result shows', () => {
    const revokeFailed: RevokeProgress = {
      kind: 'failed',
      message: 'Switch-off failed.',
      retryable: true,
    }
    const topUpFailed: TopUpProgress = {
      kind: 'failed',
      message: 'Top-up failed.',
      retryable: true,
    }

    it('the top-up’s, when it settled last', () => {
      expect(
        rowView(LIVE, revokeFailed, ctx({ progress: topUpFailed, newer: 'top-up' })).failure,
      ).toBe('Top-up failed.')
    })

    it('the switch-off’s, when it settled last', () => {
      expect(
        rowView(LIVE, revokeFailed, ctx({ progress: topUpFailed, newer: 'revoke' })).failure,
      ).toBe('Switch-off failed.')
    })

    it('a top-up’s Added, over an older switch-off failure', () => {
      const view = rowView(
        LIVE,
        revokeFailed,
        ctx({ progress: { kind: 'finished', added: 1_000_000n }, newer: 'top-up' }),
      )
      expect(view).toMatchObject({ detail: 'Added $1.00.', failure: null })
    })

    it('neither older result while a top-up runs', () => {
      const view = rowView(
        LIVE,
        revokeFailed,
        ctx({ progress: { kind: 'working', stage: 'funding' }, newer: 'revoke' }),
      )
      expect(view).toMatchObject({ failure: null, working: 'Sending…' })
    })

    it('neither older result while a switch-off runs', () => {
      const view = rowView(
        LIVE,
        { kind: 'working', stage: 'switching-off' },
        ctx({ progress: { kind: 'finished', added: 1_000_000n }, newer: 'top-up' }),
      )
      expect(view).toMatchObject({ detail: null, failure: null, working: 'Switching off…' })
    })
  })

  describe('over a row read again as no longer live', () => {
    const ADDED: TopUpProgress = { kind: 'finished', added: 5_000_000n }
    const RETRYABLE: TopUpProgress = { kind: 'failed', message: 'Try later.', retryable: true }
    const FINAL: TopUpProgress = {
      kind: 'failed',
      message:
        'This app has been switched off, so its account can’t be topped up. Nothing was sent.',
      retryable: false,
    }
    const NOT_LIVE = ALL_STATES.filter((s) => s !== 'live')

    // The app was switched off elsewhere after the top-up: the row must say
    // so, not "Added".
    it.each(NOT_LIVE)('a %s row lets its state speak over Added', (state) => {
      const r = row(state, { backLater: 720_000n })
      const view = rowView(r, IDLE, ctx({ progress: ADDED, newer: 'top-up' }))
      expect(view.detail).toBe(rowView(r, IDLE).detail)
      expect(view.detail).not.toBe('Added $5.00.')
    })

    it.each(NOT_LIVE)('a %s row drops a failure trying again could fix', (state) => {
      expect(rowView(row(state), IDLE, ctx({ progress: RETRYABLE })).failure).toBeNull()
    })

    it('keeps a failure that cannot be retried, beside the state’s own line', () => {
      const view = rowView(
        row('finishing-waiting', { backLater: 720_000n }),
        IDLE,
        ctx({ progress: FINAL }),
      )
      expect(view.detail).toBe(
        'Waiting for a request the app started. About 0.72 ALGO is still to come back.',
      )
      expect(view.failure).toBe(FINAL.message)
    })

    it('hides a hidden row whose top-up result no longer shows', () => {
      expect(rowView(row('hidden'), IDLE, ctx({ progress: ADDED })).hidden).toBe(true)
      expect(rowView(row('off-empty'), IDLE, ctx({ progress: RETRYABLE })).hidden).toBe(true)
    })

    it('keeps a hidden row shown for a failure that cannot be retried, and for a run under way', () => {
      expect(rowView(row('hidden'), IDLE, ctx({ progress: FINAL })).hidden).toBe(false)
      expect(
        rowView(row('off-empty'), IDLE, ctx({ progress: { kind: 'working', stage: 'funding' } }))
          .hidden,
      ).toBe(false)
    })
  })
})
