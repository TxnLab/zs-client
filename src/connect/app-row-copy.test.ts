import { describe, expect, it } from 'vitest'

import {
  CONTROL_LABEL,
  STAGE_LABEL,
  cameBack,
  formatAlgoAbout,
  formatAlgoBack,
  rowView,
  switchOffCopy,
} from './app-row-copy'
import type { AppRow } from './app-rows'
import type { RevokeRowState } from './revoke-plan'
import type { RevokeProgress } from './revoke-store'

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
