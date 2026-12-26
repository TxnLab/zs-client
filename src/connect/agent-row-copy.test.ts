import { NoGrantsError, type OwnedGrantTicket } from '@txnlab/zerosignal'
import { describe, expect, it } from 'vitest'

import { NO_LIMIT } from '../test/grants'
import {
  AGENT_ACTION_LABEL,
  agentRowView,
  createDepositAside,
  createFailure,
  createPriceNote,
  createReadFailure,
  createRefusal,
  dateOf,
  depositLine,
  newSecretCost,
  secretLine,
  secretName,
} from './agent-row-copy'
import { ConnectStoreError } from './app-store'
import { ConnectWrongNetworkError } from './chain'
import {
  AccountChangedError,
  AfterSwapReadError,
  type FundStage,
  QuoteFailedError,
  SwapFailedError,
} from './fund'
import { grantSwitchOffCopy, grantTitle } from './grant-row-copy'
import type { AgentGrant, AgentKeyRow, GrantRow } from './grant-rows'
import type { GrantProgress } from './grant-runs'
import { ConnectLockError } from './op-lock'
import { GroupExpiredError, GroupNotSentError, GroupRejectedError } from './send-group'

const ENDS = 1_800_000_000n
const ENDS_ON = new Date(1_800_000_000_000).toLocaleDateString(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
})

function key(over: Partial<AgentKeyRow> = {}): AgentKeyRow {
  return {
    index: 0,
    agent: 'AGENT',
    state: 'works',
    spent: 120_000n,
    expiresAt: NO_LIMIT,
    dailyLimit: NO_LIMIT,
    totalLimit: NO_LIMIT,
    ...over,
  }
}
function agent(over: Partial<AgentGrant> = {}): AgentGrant {
  return {
    name: 'Nightly CI',
    keys: [key()],
    expiresAt: NO_LIMIT,
    dailyLimit: NO_LIMIT,
    expired: false,
    slots: 4n,
    deposit: 461_200n,
    freeDeposit: 461_200n,
    ticketMbr: 115_300n,
    nextKey: 1,
    ...over,
  }
}
function row(over: Partial<GrantRow> = {}): GrantRow {
  return {
    grantId: '7',
    origin: null,
    agent: agent(),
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
const view = (over: Partial<GrantRow> = {}, progress: GrantProgress = { kind: 'idle' }) => {
  const r = row(over)
  return agentRowView(r, r.agent!, progress)
}
const overdue = (n: number, verdict: OwnedGrantTicket['verdict'] = 'refundInactive') =>
  Array.from({ length: n }, () => ({ verdict }) as OwnedGrantTicket)
const ALL = ['secrets', 'top-up', 'limits', 'operators', 'rename']

describe('the names', () => {
  it('labels each button', () => {
    expect(AGENT_ACTION_LABEL).toEqual({
      secrets: 'Secrets',
      'top-up': 'Top up',
      limits: 'Limits',
      operators: 'Operators',
      rename: 'Rename',
    })
  })

  it('calls a grant by the user’s name, or its number without one', () => {
    expect(grantTitle(row(), '')).toBe('Nightly CI')
    expect(grantTitle(row({ agent: agent({ name: '' }) }), '')).toBe('Grant 7')
  })

  it('writes a date, and none for never or for one no calendar has', () => {
    expect(dateOf(ENDS)).toBe(ENDS_ON)
    expect(dateOf(NO_LIMIT)).toBeNull()
    expect(dateOf(8_640_000_000_001n)).toBeNull()
  })
})

describe('agentRowView', () => {
  it('shows its terms and every button while it works', () => {
    expect(view()).toEqual({
      side: 'balance',
      details: ['Can pay 2 operators. 1 secret works.'],
      failure: null,
      actions: ALL,
      controls: ['switch-off'],
      working: null,
    })
  })

  it('says its limits, and counts only the secrets that work', () => {
    const limited = agent({
      dailyLimit: 5_000_000n,
      expiresAt: ENDS,
      keys: [key(), key({ index: 1 }), key({ index: 2, state: 'revoked' })],
    })
    expect(view({ agent: limited }).details).toEqual([
      `Can pay 2 operators. 2 secrets work. Up to $5.00 a day. Ends on ${ENDS_ON}.`,
    ])
  })

  it('says why it stopped, and offers what starts it again', () => {
    const ended = view({ state: 'stopped', agent: agent({ expired: true, expiresAt: ENDS }) })
    expect(ended.details).toEqual([
      `It ended on ${ENDS_ON}. Give it a later date in Limits, or switch it off to get back what is in it.`,
    ])
    expect(ended.actions).toEqual(['secrets', 'limits', 'operators', 'rename'])
    const locked = view({ state: 'stopped', agent: agent({ keys: [key({ state: 'revoked' })] }) })
    expect(locked.details).toEqual([
      'None of its secrets work. Make one in Secrets, or switch it off to get back what is in it.',
    ])
    expect(locked.actions).toEqual(ALL)
  })

  it('offers only the rest of the money, and a name, once it is switched off', () => {
    const ready = view({ state: 'ready' })
    expect(ready).toMatchObject({
      side: 'switched-off',
      details: ['$0.25 and about 0.61 ALGO are still to come back.'],
      actions: ['rename'],
      controls: ['get-rest'],
    })
    const waiting = view({
      state: 'waiting',
      backNow: { usdc: 0n, algo: 0n },
      backLater: 260_300n,
    })
    expect(waiting.details).toEqual([
      'Waiting for an open request.',
      'About 0.26 ALGO is still to come back.',
    ])
    expect(waiting.controls).toEqual([])
  })

  it.each([
    [
      1,
      'refundInactive',
      'A request made with this grant was never answered. Free it up to put the money back in the grant.',
    ],
    [
      2,
      'refundInactive',
      '2 requests made with this grant were never answered. Free them up to put the money back in the grant.',
    ],
    [
      1,
      'settleLapsed',
      'A request made with this grant was never closed. Free it up to pay what is owed and put the rest back in the grant.',
    ],
  ] as const)('offers to free %d request(s) that are %s', (n, verdict, line) => {
    const v = view({ openTickets: BigInt(n), overdue: overdue(n, verdict) })
    expect(v.details[1]).toBe(line)
    expect(v.controls).toEqual(['release', 'switch-off'])
  })

  it('shows a run’s stage in place of the buttons, then what it says', () => {
    expect(view({}, { kind: 'working', label: 'Sending…' })).toMatchObject({
      actions: [],
      controls: [],
      working: 'Sending…',
    })
    expect(view({}, { kind: 'finished', message: 'Limits changed.' }).details[0]).toBe(
      'Limits changed.',
    )
    const failed = view({}, { kind: 'failed', message: 'No.', retryable: false })
    expect(failed).toMatchObject({ failure: 'No.', actions: ALL, controls: ['switch-off'] })
  })
})

describe('its switch-off dialog', () => {
  const body = (over: Partial<GrantRow> = {}) => grantSwitchOffCopy('', row(over)).body

  it('says what stops and what comes back, in terms of its secrets', () => {
    expect(grantSwitchOffCopy('', row()).title).toBe('Switch off Nightly CI?')
    expect(body()).toEqual([
      'Every secret for this grant stops working at once, and what was set aside comes back to your balance: $0.25 and about 0.61 ALGO.',
    ])
  })

  it.each([
    [1n, 'the request still open finishes. That request is still paid for'],
    [2n, 'the 2 requests still open finish. Those are still paid for'],
  ])('with %d open, says what waits', (openTickets, line) => {
    expect(body({ openTickets, backLater: 115_300n })[0]).toContain(line)
  })

  it('never speaks of an app', () => {
    for (const over of [{}, { openTickets: 1n }, { usdcStuck: true }, { overdue: overdue(1) }]) {
      expect(body(over).join(' ')).not.toMatch(/\bapp\b/)
    }
  })
})

describe('a secret’s line', () => {
  it('numbers them from 1', () => {
    expect(secretName({ index: 0 })).toBe('Secret 1')
    expect(secretName({ index: null })).toBe('Made with another tool')
  })

  it.each([
    [{}, 'Works. Spent $0.12 so far.'],
    [{ dailyLimit: 1_000_000n }, 'Works. Spent $0.12 so far. Up to $1.00 a day.'],
    [
      { dailyLimit: 1_000_000n, totalLimit: 5_000_000n, expiresAt: ENDS },
      `Works. Spent $0.12 so far. Up to $1.00 a day, $5.00 in all. Ends on ${ENDS_ON}.`,
    ],
    [
      { state: 'spent', totalLimit: 120_000n },
      'Reached its limit of $0.12 in all. Spent $0.12 so far.',
    ],
    [{ state: 'revoked', dailyLimit: 1n }, 'Stopped. Spent $0.12 so far.'],
    [{ state: 'expired', expiresAt: ENDS }, `Ended on ${ENDS_ON}. Spent $0.12 so far.`],
  ] as const)('%o reads %j', (over, line) => {
    expect(secretLine(key(over), { expired: false })).toBe(line)
  })

  it('says none can spend from a grant that has ended', () => {
    const ended = { expired: true }
    expect(secretLine(key(), ended)).toBe(
      'Can’t spend, because the grant has ended. Spent $0.12 so far.',
    )
    expect(secretLine(key({ state: 'revoked' }), ended)).toBe('Stopped. Spent $0.12 so far.')
  })
})

describe('what making a grant costs', () => {
  it('explains the deposit', () => {
    expect(createDepositAside(4n)).toBe(
      'The deposit backs 4 requests at once. All but the network’s fees comes back when you switch the grant off.',
    )
    expect(createDepositAside(1n)).toContain('backs one request at once.')
  })

  it('says what a change to the requests at once does to it', () => {
    const says = (slots: bigint, open = 0n) =>
      depositLine(
        { deposit: 4n * 115_300n, freeDeposit: (4n - open) * 115_300n, ticketMbr: 115_300n },
        slots,
      )
    expect(says(6n)).toBe(
      'Adds 0.231 ALGO to its deposit, which comes back when you switch it off.',
    )
    expect(says(1n)).toBe('About 0.35 ALGO of its deposit comes back to your balance.')
    expect(says(4n)).toBeNull()
    // The user would look for ALGO that isn't there.
    expect(says(1n, 2n)).toBe(
      'About 0.23 ALGO of its deposit comes back to your balance. Open requests hold another 0.12, which you can take out here once they end.',
    )
    expect(says(1n, 4n)).toBe(
      'Open requests hold about 0.35 ALGO of its deposit, which you can take out here once they end.',
    )
  })

  it('says what a new secret takes', () => {
    expect(newSecretCost()).toBe(
      'Making it adds 0.062 ALGO to the grant’s deposit, plus the network’s fees. The deposit comes back when you switch the grant off.',
    )
  })
})

describe('when a grant isn’t made', () => {
  const CONVERTED = 'Some of your USDC was converted to ALGO first. That ALGO is in your account.'
  const says = (err: unknown, stage: FundStage = 'checking', converted = false) =>
    createFailure(err, stage, { converted })

  it('says what the account lacks', () => {
    expect(createPriceNote('over-max')).toBe('That is more than your account can put in a grant.')
    expect(createRefusal('no-usdc', false)).toEqual({
      kind: 'failed',
      message: 'Add money to your ZeroSignal account before making a grant. No grant was made.',
      retryable: true,
    })
    expect(createRefusal('costs-more', true)).toEqual({
      kind: 'failed',
      message: `The cost changed before this was sent, so no grant was made. Check it and try again. ${CONVERTED}`,
      retryable: true,
    })
    expect(createRefusal('account-changed', false)).toMatchObject({ retryable: false })
  })

  it.each([
    ['a busy lock', new ConnectLockError('busy'), 'checking', 'busy with your account', true],
    ['no lock', new ConnectLockError('unsupported'), 'checking', 'This browser can’t', false],
    ['no grants', new NoGrantsError(), 'checking', 'Grants can’t be made on this network', false],
    ['another account', new AccountChangedError(), 'checking', 'account changed', false],
    [
      'another network',
      new ConnectWrongNetworkError('mainnet'),
      'checking',
      'another network',
      true,
    ],
    [
      'its name unsaved',
      new ConnectStoreError('x'),
      'funding',
      'Could not save the grant’s name',
      true,
    ],
    [
      'no swap',
      new SwapFailedError(new Error('x')),
      'confirming',
      'nothing left your account',
      true,
    ],
    ['no price', new QuoteFailedError(new Error('x')), 'checking', 'Could not get a price', true],
    ['no read', new Error('x'), 'checking', 'Could not read your account', true],
    [
      'no read after a swap',
      new AfterSwapReadError(),
      'checking',
      'Could not read your account',
      true,
    ],
    [
      'a group not sent',
      new GroupNotSentError(new Error('x')),
      'funding',
      'did not go through',
      true,
    ],
    ['one refused', new GroupRejectedError(400, 'x', ['T']), 'funding', 'did not go through', true],
    ['one expired', new GroupExpiredError(['T'], 9n), 'funding', 'did not go through', true],
    ['a swap in doubt', new Error('x'), 'swapping', 'Could not confirm the conversion', true],
    // A second try could make a second grant.
    ['a group in doubt', new Error('x'), 'funding', 'your grants will show it if it was', false],
  ] as const)('says so: %s', (_what, err, stage, part, retryable) => {
    expect(says(err, stage)).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining(part),
      retryable,
    })
  })

  it('says a conversion ran, but never of one that didn’t, or that may have', () => {
    const message = (err: unknown, stage: FundStage) =>
      (says(err, stage, true) as { message: string }).message
    expect(message(new Error('x'), 'funding')).toContain(CONVERTED)
    expect(message(new Error('x'), 'checking')).toContain(CONVERTED)
    expect(message(new SwapFailedError(new Error('x')), 'swapping')).not.toContain(CONVERTED)
    expect(message(new Error('x'), 'swapping')).not.toContain(CONVERTED)
  })

  it.each([
    [new NoGrantsError(), 'Grants can’t be made on this network yet.', false],
    [new AccountChangedError(), 'Your ZeroSignal account changed', false],
    [new ConnectWrongNetworkError('mainnet'), 'points at another network', false],
    [new QuoteFailedError(new Error('x')), 'Could not get a price', true],
    [new Error('x'), 'Could not read your account.', true],
  ])('says why the cost can’t be read: %s', (err, part, retry) => {
    expect(createReadFailure(err)).toEqual({ message: expect.stringContaining(part), retry })
  })
})
