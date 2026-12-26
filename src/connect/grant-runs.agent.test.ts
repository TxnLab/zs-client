// The runs only a grant of the user's own has: making it, its limits and its
// secrets. What every run keeps to is ./grant-runs.test's.
import { grantCalls } from '@txnlab/zerosignal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NO_LIMIT, grantKey, ownedGrant, testAddress } from '../test/grants'
import type { GrantChange } from './agent-plan'
import type { FundStage } from './fund'
import type { OwnedGrant } from './grant-read'

const m = vi.hoisted(() => ({
  order: [] as string[],
  onNames: vi.fn(),
  createArgs: [] as unknown[],
  run: vi.fn(),
  topUpArgs: [] as unknown[],
  addKey: vi.fn(),
  plan: null as null | ((grant: unknown, mbr: bigint) => unknown),
  changed: { kind: 'changed' } as unknown,
  /** What the next changes come to, before `changed`. */
  outcomes: [] as unknown[],
  changes: [] as { plan: unknown; max: bigint | undefined }[],
  token: vi.fn(),
  subject: null as unknown,
}))
vi.mock('./agent-fund', () => ({
  agentCreateDeps: (args: unknown) => {
    m.createArgs.push(args)
    return 'CREATE_DEPS'
  },
  runAgentCreate: (...args: unknown[]) => {
    m.order.push('create')
    return m.run(...args)
  },
  agentTopUpDeps: (args: unknown) => {
    m.topUpArgs.push(args)
    return 'TOP_UP_DEPS'
  },
}))
vi.mock('./fund-chain', () => ({ fundChainDeps: () => 'SITE_DEPS' }))
vi.mock('./agent-secret', () => ({
  addAgentKey: (...args: unknown[]) => {
    m.order.push('add')
    return m.addKey(...args)
  },
}))
vi.mock('./agent-keys', () => ({
  agentToken: (...args: unknown[]) => {
    m.order.push('token')
    return m.token(...args)
  },
}))
vi.mock('./agent-names', () => ({ grantNamesChanged: () => m.onNames() }))
vi.mock('./grant-owner', () => ({
  changeGrant: async (_args: unknown, plan: typeof m.plan, _onSend: unknown, max?: bigint) => {
    m.plan = plan
    m.changes.push({ plan, max })
    const outcome = m.outcomes.length > 0 ? m.outcomes.shift() : m.changed
    if (outcome instanceof Error) throw outcome
    return outcome
  },
  changeOperators: async () => m.changed,
  releaseTickets: async () => 1,
  grantOffDeps: () => ({}),
}))
vi.mock('./op-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./op-lock')>()),
  withConnectLock: async (_main: string, fn: () => Promise<unknown>) => {
    m.order.push('lock')
    try {
      return await fn()
    } finally {
      m.order.push('unlock')
    }
  },
}))
vi.mock('../state/balance-refresh', () => ({ requestBalanceRefresh: () => {} }))

import {
  getGrantRuns,
  grantProgress,
  holdGrantResults,
  NEW_GRANT,
  resetGrantRunsForTests,
  startAgentCreate,
  startLimitsChange,
  startOperatorsChange,
  startRelease,
  startSecretAdd,
  startSecretStop,
  topUpFundDeps,
} from './grant-runs'
import { UNDECIDED_REREAD_MS } from './revoke-store'
import { GroupRejectedError, GroupUndecidedError } from './send-group'

const AGENT = testAddress(55)
const verify = vi.fn(async () => {})
const onSecret = vi.fn()
const onSettled = vi.fn()
const base = {
  network: 'mainnet',
  mainAddress: 'MAIN',
  credentialId: 'cred',
  grantId: '7',
  client: { name: 'client' } as never,
  sign: vi.fn(),
  verify,
  onSecret,
  onSettled,
} as const
const SETUP = { expiresAt: 5n, dailyLimit: NO_LIMIT, slots: 4n }
const CEILING = { algoFromMain: 611_200n, usdcToGrant: 5_000_000n, swapUsdc: 0n }
const create = () =>
  startAgentCreate({
    ...base,
    name: 'Nightly CI',
    setup: SETUP,
    usdc: 5_000_000n,
    operators: [3n],
    ceiling: CEILING,
  })
const LIMITS = { expiresAt: 5n, dailyLimit: 6n, totalLimit: 7n }
const addSecret = () => startSecretAdd({ ...base, limits: LIMITS })
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const made = (over = {}) => ({
  kind: 'funded',
  snapshot: { grant: { id: '12', agent: AGENT, held: null } },
  ...over,
})
const progress = (id: string = NEW_GRANT) => grantProgress(getGrantRuns(), id)

let release: () => void
beforeEach(() => {
  resetGrantRunsForTests()
  vi.clearAllMocks()
  m.order.length = 0
  m.createArgs.length = 0
  m.topUpArgs.length = 0
  m.outcomes.length = 0
  m.changes.length = 0
  m.plan = null
  m.changed = { kind: 'changed' }
  verify.mockReset().mockImplementation(async () => {
    m.order.push('verify')
  })
  m.run.mockReset().mockResolvedValue(made())
  m.token.mockReset().mockResolvedValue('zsg1:token')
  m.addKey.mockReset().mockResolvedValue({
    outcome: { kind: 'changed' },
    made: { grantId: '7', index: 2, agent: AGENT },
  })
  release = holdGrantResults()
})
afterEach(() => {
  release()
  vi.useRealTimers()
})

describe('startAgentCreate', () => {
  // The prompt first: a grant whose secret the user can't be shown is money
  // moved for nothing. And the secret last: only for a key that is on chain.
  it('asks for the passkey, makes the grant, and hands its secret over once', async () => {
    create()
    expect(progress()).toEqual({ kind: 'working', label: 'Confirm with your passkey…' })
    await flush()
    expect(m.order).toEqual(['verify', 'lock', 'create', 'unlock', 'token'])
    expect(m.createArgs).toEqual([expect.objectContaining({ name: 'Nightly CI', setup: SETUP })])
    expect(m.run).toHaveBeenCalledExactlyOnceWith(
      5_000_000n,
      [3n],
      CEILING,
      'CREATE_DEPS',
      expect.any(Function),
    )
    expect(m.token).toHaveBeenCalledExactlyOnceWith(base.client, '12', 0, AGENT)
    expect(onSecret).toHaveBeenCalledExactlyOnceWith({ grantId: '12', token: 'zsg1:token' })
    expect(progress()).toEqual({ kind: 'finished', message: 'Nightly CI was made.' })
    expect(m.onNames).toHaveBeenCalledTimes(1)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('keeps the secret out of its own state', async () => {
    create()
    await flush()
    const all = JSON.stringify(getGrantRuns(), (_k, v) => (typeof v === 'bigint' ? `${v}` : v))
    expect(all).not.toContain('zsg1:')
  })

  it('does nothing without the passkey', async () => {
    verify.mockRejectedValue(new Error('cancelled'))
    create()
    await flush()
    expect(m.order).toEqual([])
    expect(progress()).toEqual({
      kind: 'failed',
      message: 'Your passkey is needed for this. Try again.',
      retryable: true,
    })
    expect(m.onNames).not.toHaveBeenCalled()
  })

  it('shows each stage', async () => {
    let enter: (stage: FundStage) => void = () => {}
    let settle: (value: unknown) => void = () => {}
    m.run.mockImplementation((...args: unknown[]) => {
      enter = args[4] as typeof enter
      return new Promise((resolve) => (settle = resolve))
    })
    create()
    await flush()
    expect(progress()).toEqual({ kind: 'working', label: 'Checking…' })
    enter('swapping')
    expect(progress()).toEqual({ kind: 'working', label: 'Getting ALGO…' })
    enter('funding')
    expect(progress()).toEqual({ kind: 'working', label: 'Sending…' })
    settle({ kind: 'refused', reason: 'costs-more' })
    await flush()
    expect(progress()).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('Some of your USDC was converted to ALGO first.'),
    })
    expect(onSecret).not.toHaveBeenCalled()
    expect(m.onNames).not.toHaveBeenCalled()
  })

  it('says so when it had converted USDC and then failed', async () => {
    m.run.mockImplementation(async (...args: unknown[]) => {
      const enter = args[4] as (stage: FundStage) => void
      enter('swapping')
      enter('funding')
      throw new GroupRejectedError(400, 'x', ['T'])
    })
    create()
    await flush()
    expect(progress()).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('Some of your USDC was converted to ALGO'),
    })
  })

  it('says the grant is there when only its secret could not be shown', async () => {
    m.token.mockRejectedValue(new Error('worker gone'))
    create()
    await flush()
    expect(onSecret).not.toHaveBeenCalled()
    expect(progress()).toEqual({
      kind: 'finished',
      message: 'It was made, but its secret couldn’t be shown. Open Secrets to see it.',
    })
  })

  it.each([
    ['refused', new GroupRejectedError(400, 'x', ['T']), 1, true],
    // It may be there yet: the rows are read again when that is known.
    ['of unknown fate', new Error('timed out'), 2, false],
  ])('after a group that was %s, reads the rows that often', async (_w, err, reads, retryable) => {
    vi.useFakeTimers()
    m.run.mockImplementation(async (...args: unknown[]) => {
      ;(args[4] as (stage: FundStage) => void)('funding')
      throw err
    })
    create()
    await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS)
    expect(onSettled).toHaveBeenCalledTimes(reads)
    expect(progress()).toMatchObject({ kind: 'failed', retryable })
  })
})

describe('startSecretAdd', () => {
  it('asks for the passkey, adds the key, and hands its secret over once', async () => {
    addSecret()
    expect(progress('7')).toEqual({ kind: 'working', label: 'Confirm with your passkey…' })
    await flush()
    expect(m.order).toEqual(['verify', 'lock', 'add', 'unlock', 'token'])
    expect(m.addKey.mock.calls[0][1]).toEqual(LIMITS)
    expect(m.token).toHaveBeenCalledExactlyOnceWith(base.client, '7', 2, AGENT)
    expect(onSecret).toHaveBeenCalledExactlyOnceWith({ grantId: '7', token: 'zsg1:token' })
    expect(progress('7')).toEqual({ kind: 'finished', message: 'New secret made.' })
    expect(m.onNames).toHaveBeenCalledTimes(1)
  })

  it('does nothing without the passkey', async () => {
    verify.mockRejectedValue(new Error('cancelled'))
    addSecret()
    await flush()
    expect(m.order).toEqual([])
    expect(progress('7')).toMatchObject({ kind: 'failed', retryable: true })
  })

  it('hands nothing over when no key was added', async () => {
    m.addKey.mockResolvedValue({
      outcome: { kind: 'refused', reason: 'switched-off' },
      made: null,
    })
    addSecret()
    await flush()
    expect(m.token).not.toHaveBeenCalled()
    expect(progress('7')).toMatchObject({
      message: 'This grant has been switched off, so nothing was changed.',
    })
    m.addKey.mockRejectedValue(new Error('offline'))
    addSecret()
    await flush()
    expect(m.token).not.toHaveBeenCalled()
    expect(progress('7')).toMatchObject({ kind: 'failed' })
  })
})

describe('the changes to a grant of the user’s own', () => {
  const plan = (grant: OwnedGrant) => m.plan!(grant, 115_300n) as GrantChange

  it('stops one secret, by its key', async () => {
    startSecretStop({ ...base, agent: AGENT })
    await flush()
    const grant = ownedGrant({ keys: [grantKey(AGENT), grantKey(testAddress(56))] })
    expect(plan(grant).calls).toEqual([grantCalls.revokeKey('7', AGENT)])
    expect(progress('7')).toEqual({ kind: 'finished', message: 'Secret stopped.' })
  })

  it('sets its limits, for no more than the dialog showed', async () => {
    startLimitsChange({ ...base, change: { expiresAt: 5n }, takeSpare: false, maxDeposit: 12n })
    await flush()
    expect(plan(ownedGrant()).calls).toEqual([
      grantCalls.update('7', { expiresAt: 5n, dailyLimit: NO_LIMIT, operators: [3n, 9n] }),
    ])
    expect(m.changes).toEqual([{ plan: expect.any(Function), max: 12n }])
    expect(progress('7')).toEqual({ kind: 'finished', message: 'Limits changed.' })
  })

  const LOWER = { ...base, change: { slots: 1n }, takeSpare: true, maxDeposit: 0n }
  const lower = async (...outcomes: unknown[]) => {
    m.outcomes.push(...outcomes)
    startLimitsChange(LOWER)
    await flush()
    return progress('7')
  }
  const calls = (i: number, grant = ownedGrant()) =>
    (m.changes[i].plan as (g: OwnedGrant, mbr: bigint) => GrantChange)(grant, 115_300n).calls
  const KEPT = /^Limits changed\. .* may still be in the grant: open Limits to take it out\.$/

  // An agent can have the group that takes deposit out refused.
  it('takes the spare deposit out only once the lower limits hold', async () => {
    expect(await lower()).toEqual({ kind: 'finished', message: 'Limits changed.' })
    expect(m.changes).toHaveLength(2)
    expect(m.order).toEqual(['lock', 'unlock'])
  })

  it.each([
    ['refused', new GroupRejectedError(400, 'x', ['T'])],
    ['short of ALGO', { kind: 'refused', reason: 'needs-algo', shortfall: 1n }],
    ['of unknown fate', new GroupUndecidedError(['T'], 9n)],
  ])('says the limits hold when taking the deposit out is %s', async (_what, second) => {
    expect(await lower({ kind: 'changed' }, second)).toEqual({
      kind: 'finished',
      message: expect.stringMatching(KEPT),
    })
  })

  it('reads the rows again once it is known whether the deposit came out', async () => {
    vi.useFakeTimers()
    m.outcomes.push({ kind: 'changed' }, new GroupUndecidedError(['T'], 9n))
    startLimitsChange(LOWER)
    await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS - 1)
    expect(onSettled).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(onSettled).toHaveBeenCalledTimes(2)
  })

  it('takes nothing out when the limits did not change', async () => {
    for (const first of [
      new GroupRejectedError(400, 'x', ['T']),
      { kind: 'refused', reason: 'costs-more' },
    ]) {
      m.changes.length = 0
      expect(await lower(first)).toMatchObject({ kind: 'failed', retryable: true })
      expect(m.changes).toHaveLength(1)
    }
  })

  // Opened again for the deposit alone, once the requests that held it ended.
  it('says how taking the deposit out alone went', async () => {
    const same = { kind: 'nothing-to-do' }
    expect(await lower(same)).toEqual({ kind: 'finished', message: 'Limits changed.' })
    expect(await lower(same, same)).toEqual({ kind: 'finished', message: null })
    expect(await lower(same, new GroupRejectedError(400, 'x', ['T']))).toMatchObject({
      kind: 'failed',
    })
  })

  it('plans the limits first, and the deposit second', async () => {
    await lower()
    const grant = ownedGrant({ keys: [grantKey(AGENT)] })
    expect(calls(0, grant).map((c) => c.method)).toEqual(['updateGrantKey'])
    expect(calls(1, grant)).toEqual([grantCalls.withdraw('7', { deposit: 3n * 115_300n })])
  })

  // The dialog's number can be from before another device raised it.
  it('takes out what is spare beside the number the chain has, when it sets none', async () => {
    startLimitsChange({ ...LOWER, change: {} })
    await flush()
    const at = (maxOpenTickets: bigint) =>
      ownedGrant({ keys: [grantKey(AGENT, { maxOpenTickets })] })
    expect(calls(0, at(3n))).toEqual([])
    expect(calls(1, at(1n))).toEqual([grantCalls.withdraw('7', { deposit: 3n * 115_300n })])
    expect(calls(1, at(3n))).toEqual([grantCalls.withdraw('7', { deposit: 115_300n })])
    expect(calls(1, at(4n))).toEqual([])
  })

  it('takes nothing out that the dialog did not show', async () => {
    startLimitsChange({ ...LOWER, change: { slots: 6n }, takeSpare: false })
    await flush()
    expect(m.changes).toHaveLength(1)
  })

  it('call it a grant when it has been switched off', async () => {
    m.changed = { kind: 'refused', reason: 'switched-off' }
    for (const go of [
      () => startSecretStop({ ...base, agent: AGENT }),
      () => startLimitsChange(LOWER),
      () => startOperatorsChange({ ...base, operators: [3n], subject: 'grant' }),
    ]) {
      go()
      await flush()
      expect(progress('7')).toMatchObject({
        message: 'This grant has been switched off, so nothing was changed.',
      })
    }
    startRelease({ ...base, subject: 'grant' })
    await flush()
    expect(progress('7')).toMatchObject({
      message: '1 request freed up. The grant has the unspent money back.',
    })
  })
})

describe('topUpFundDeps', () => {
  it('reads a grant of the user’s own as one, and a site’s by its site', () => {
    expect(topUpFundDeps({ ...base, origin: null })).toBe('TOP_UP_DEPS')
    expect(m.topUpArgs).toEqual([expect.objectContaining({ network: 'mainnet', grantId: '7' })])
    expect(topUpFundDeps({ ...base, origin: 'https://a.example' })).toBe('SITE_DEPS')
  })
})
