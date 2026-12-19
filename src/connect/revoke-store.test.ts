import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConnectChainReadError, ConnectWrongNetworkError } from './chain'
import { ConnectLockError } from './op-lock'
import {
  RevokeInterruptedError,
  RevokeNotShownError,
  RevokeSendBudgetError,
  type RevokeDeps,
  type RevokeOutcome,
} from './revoke'
import { ReadBehindError } from './revoke-floor'
import { REVOKE_VALIDITY_ROUNDS } from './revoke-group'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'

const m = vi.hoisted(() => ({
  runs: [] as Array<{
    deps: RevokeDeps
    resolve: (o: unknown) => void
    reject: (e: unknown) => void
  }>,
  lock: null as null | { reason: 'busy' | 'unsupported' },
  lockedFor: [] as string[],
  chainArgs: [] as unknown[],
  refresh: vi.fn(),
}))

vi.mock('./revoke-chain', () => ({
  revokeChainDeps: (args: unknown) => {
    m.chainArgs.push(args)
    return { readSnapshot: 'deps' }
  },
}))
vi.mock('./revoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./revoke')>()),
  runRevoke: (deps: RevokeDeps) =>
    new Promise((resolve, reject) => m.runs.push({ deps, resolve, reject })),
}))
vi.mock('./op-lock', async (importOriginal) => {
  const real = await importOriginal<typeof import('./op-lock')>()
  return {
    ...real,
    withConnectLock: async (main: string, fn: () => Promise<unknown>) => {
      if (m.lock) throw new real.ConnectLockError(m.lock.reason)
      m.lockedFor.push(main)
      return fn()
    },
  }
})
vi.mock('../state/balance-refresh', () => ({ requestBalanceRefresh: () => m.refresh() }))

const {
  getRevokeState,
  holdRevokeResults,
  resetRevokeStoreForTests,
  revokeFailureCopy,
  revokeProgress,
  revokeRunning,
  revokeSettledAt,
  startRevoke,
  subscribeRevoke,
  UNDECIDED_REREAD_MS,
} = await import('./revoke-store')

const MAIN = 'MAIN'
const CARD = 'CARD'

function args(over: Partial<Parameters<typeof startRevoke>[0]> = {}) {
  return {
    origin: 'https://a.example',
    generation: 0,
    cardAddress: CARD,
    mainAddress: MAIN,
    network: 'mainnet' as const,
    client: {} as never,
    sign: vi.fn(),
    onSettled: vi.fn(),
    ...over,
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const progress = (card = CARD) => revokeProgress(getRevokeState(), card)

let release: () => void
beforeEach(() => {
  resetRevokeStoreForTests()
  m.runs.length = 0
  m.lockedFor.length = 0
  m.chainArgs.length = 0
  m.lock = null
  m.refresh.mockClear()
  release = holdRevokeResults()
})
afterEach(() => release())

const NONE_BACK = { usdc: 0n, algo: 0n }

const DONE: RevokeOutcome = {
  kind: 'done',
  state: 'off-empty',
  returned: { usdc: 500_000n, algo: 730_000n },
}

describe('startRevoke', () => {
  it('shows the run as working at once, under the account’s lock', async () => {
    startRevoke(args())
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
    expect(revokeRunning(getRevokeState(), MAIN)).toBe(true)
    await flush()
    expect(m.runs).toHaveLength(1)
    expect(m.lockedFor).toEqual([MAIN])
    expect(m.chainArgs[0]).toMatchObject({
      origin: 'https://a.example',
      generation: 0,
      cardAddress: CARD,
      mainAddress: MAIN,
      network: 'mainnet',
    })
  })

  it('starts one run per account: a second start, for any card, does nothing', async () => {
    const a = args()
    startRevoke(a)
    startRevoke(a)
    startRevoke(args({ cardAddress: 'OTHER_CARD' }))
    await flush()
    expect(m.runs).toHaveLength(1)
    expect(progress('OTHER_CARD')).toEqual({ kind: 'idle' })
  })

  it('lets another account run beside it', async () => {
    startRevoke(args())
    startRevoke(args({ mainAddress: 'MAIN2', cardAddress: 'CARD2' }))
    await flush()
    expect(m.runs).toHaveLength(2)
  })

  it('follows the run’s stages', async () => {
    startRevoke(args())
    await flush()
    m.runs[0].deps.onStage?.('switching-off')
    expect(progress()).toEqual({ kind: 'working', stage: 'switching-off' })
    m.runs[0].deps.onStage?.('returning')
    expect(progress()).toEqual({ kind: 'working', stage: 'returning' })
  })

  it('tells subscribers of every change', async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeRevoke(listener)
    startRevoke(args())
    await flush()
    m.runs[0].deps.onStage?.('confirming')
    m.runs[0].resolve(DONE)
    await flush()
    unsubscribe()
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('keeps the outcome, refreshes the balance and calls onSettled once it is done', async () => {
    const a = args()
    startRevoke(a)
    await flush()
    m.runs[0].resolve(DONE)
    await flush()
    expect(progress()).toEqual({ kind: 'finished', outcome: DONE })
    expect(revokeRunning(getRevokeState(), MAIN)).toBe(false)
    expect(m.refresh).toHaveBeenCalledTimes(1)
    expect(a.onSettled).toHaveBeenCalledTimes(1)
  })

  it('stamps when a card’s run settled, done or failed, and no other card’s', async () => {
    expect(revokeSettledAt(getRevokeState(), CARD)).toBe(0)
    startRevoke(args())
    await flush()
    // Not while it runs: a row read mid-run is not yet behind anything.
    expect(revokeSettledAt(getRevokeState(), CARD)).toBe(0)
    const before = Date.now()
    m.runs[0].resolve(DONE)
    await flush()
    const done = revokeSettledAt(getRevokeState(), CARD)
    expect(done).toBeGreaterThanOrEqual(before)
    expect(done).toBeLessThanOrEqual(Date.now())
    expect(revokeSettledAt(getRevokeState(), 'OTHER_CARD')).toBe(0)

    await new Promise((r) => setTimeout(r, 3))
    startRevoke(args())
    await flush()
    m.runs[1].reject(new Error('boom'))
    await flush()
    expect(revokeSettledAt(getRevokeState(), CARD)).toBeGreaterThan(done)
  })

  // A bare GroupNotSentError: the run's first group, never signed. Once a
  // group has confirmed the same error arrives interrupted (next test).
  it('refreshes and calls onSettled after a failure too', async () => {
    const a = args()
    startRevoke(a)
    await flush()
    m.runs[0].reject(new GroupNotSentError(new Error('cancelled')))
    await flush()
    expect(progress()).toEqual({
      kind: 'failed',
      message: 'Nothing was sent. Try again.',
      retryable: true,
    })
    expect(m.refresh).toHaveBeenCalledTimes(1)
    expect(a.onSettled).toHaveBeenCalledTimes(1)
  })

  it('never says nothing was sent once a group of the run confirmed', async () => {
    startRevoke(args())
    await flush()
    m.runs[0].reject(
      new RevokeInterruptedError(new GroupNotSentError(new Error('cancelled')), NONE_BACK, 1),
    )
    await flush()
    expect(progress()).toEqual({
      kind: 'failed',
      message: 'The switch-off stopped part-way. This row now shows where things stand. Try again.',
      retryable: true,
    })
  })

  describe('a run that ends undecided', () => {
    afterEach(() => vi.useRealTimers())

    it.each([
      ['undecided', () => new GroupUndecidedError(['T'], 9n)],
      [
        'interrupted on an undecided group',
        () => new RevokeInterruptedError(new GroupUndecidedError(['T'], 9n), NONE_BACK, 1),
      ],
    ])('reads its row once more after the group’s window, when %s', async (_n, make) => {
      vi.useFakeTimers()
      const a = args()
      startRevoke(a)
      await vi.advanceTimersByTimeAsync(0)
      m.runs[0].reject(make())
      await vi.advanceTimersByTimeAsync(0)
      expect(a.onSettled).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS - 1)
      expect(a.onSettled).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(a.onSettled).toHaveBeenCalledTimes(2)
      expect(m.refresh).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS * 4)
      expect(a.onSettled).toHaveBeenCalledTimes(2)
    })

    // Read sooner, the row would show the same undecided group: its window is
    // ten rounds of about three seconds.
    it('waits out the group’s whole window before that read', () => {
      expect(UNDECIDED_REREAD_MS).toBeGreaterThanOrEqual(Number(REVOKE_VALIDITY_ROUNDS) * 3_000)
    })

    it('reads nothing more after a failure that is decided', async () => {
      vi.useFakeTimers()
      const a = args()
      startRevoke(a)
      await vi.advanceTimersByTimeAsync(0)
      m.runs[0].reject(new GroupRejectedError(400, 'overspend', ['T']))
      await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS * 2)
      expect(a.onSettled).toHaveBeenCalledTimes(1)
    })
  })

  it('can start again once the run settled', async () => {
    startRevoke(args())
    await flush()
    m.runs[0].resolve(DONE)
    await flush()
    startRevoke(args())
    await flush()
    expect(m.runs).toHaveLength(2)
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
  })

  it.each<[string, 'busy' | 'unsupported', string, boolean]>([
    [
      'busy',
      'busy',
      'ZeroSignal is busy with your account in another tab. Try again in a moment.',
      true,
    ],
    [
      'unsupported',
      'unsupported',
      'This browser can’t do this: it is missing a feature ZeroSignal needs to do it safely.',
      false,
    ],
  ])('says so when the lock is %s, and runs nothing', async (_n, reason, message, retryable) => {
    m.lock = { reason }
    startRevoke(args())
    await flush()
    expect(m.runs).toHaveLength(0)
    expect(progress()).toEqual({ kind: 'failed', message, retryable })
    expect(revokeRunning(getRevokeState(), MAIN)).toBe(false)
  })

  it.each<[string, RevokeOutcome, string, boolean]>([
    [
      'needs-algo',
      { kind: 'refused', reason: 'needs-algo', shortfall: 11_001n },
      'Your account needs 0.012 more ALGO to do this. Add some, then try again.',
      true,
    ],
    [
      'account-changed',
      { kind: 'refused', reason: 'account-changed' },
      'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      false,
    ],
    [
      'card-mismatch',
      { kind: 'refused', reason: 'card-mismatch' },
      'Couldn’t check this app’s account.',
      false,
    ],
    [
      'main-usdc-not-opted-in',
      { kind: 'refused', reason: 'main-usdc-not-opted-in' },
      'Your account can’t hold USDC, so this app’s USDC can’t come back to it.',
      false,
    ],
  ])('turns the %s refusal into its sentence', async (_n, outcome, message, retryable) => {
    startRevoke(args())
    await flush()
    m.runs[0].resolve(outcome)
    await flush()
    expect(progress()).toEqual({ kind: 'failed', message, retryable })
  })

  it.each<RevokeOutcome>([
    { kind: 'finishing', state: 'finishing-waiting', returned: { usdc: 1n, algo: 0n } },
    { kind: 'exposed', returned: { usdc: 0n, algo: 0n } },
    { kind: 'nothing-to-do', state: 'off-empty' },
  ])('keeps a $kind outcome as finished', async (outcome) => {
    startRevoke(args())
    await flush()
    m.runs[0].resolve(outcome)
    await flush()
    expect(progress()).toEqual({ kind: 'finished', outcome })
  })
})

describe('revokeFailureCopy', () => {
  it.each<[string, unknown, string, boolean]>([
    // Bare: the run's first group was never signed. True only because an
    // error after a confirmed group arrives as RevokeInterruptedError.
    [
      'not sent, before any group confirmed',
      new GroupNotSentError(new Error('x')),
      'Nothing was sent. Try again.',
      true,
    ],
    [
      'not sent, after a group confirmed',
      new RevokeInterruptedError(new GroupNotSentError(new Error('x')), NONE_BACK, 1),
      'The switch-off stopped part-way. This row now shows where things stand. Try again.',
      true,
    ],
    [
      'a read that failed after a sweep brought money back',
      new RevokeInterruptedError(
        new ConnectChainReadError('algod did not answer in time'),
        { usdc: 500_000n, algo: 734_100n },
        2,
      ),
      '$0.50 and 0.734 ALGO came back to your balance. The switch-off stopped part-way. This row now shows where things stand. Try again.',
      true,
    ],
    [
      'undecided, after a group confirmed',
      new RevokeInterruptedError(new GroupUndecidedError(['T'], 9n), { usdc: 0n, algo: 999n }, 1),
      'The switch-off stopped part-way. Couldn’t confirm whether its last step went through. Wait a minute, and this list will show it.',
      true,
    ],
    [
      'refused',
      new GroupRejectedError(400, 'overspend', ['T']),
      'The last step didn’t go through. This row now shows where things stand. Try again.',
      true,
    ],
    [
      'expired',
      new GroupExpiredError(['T'], 9n),
      'The last step didn’t go through. This row now shows where things stand. Try again.',
      true,
    ],
    [
      'undecided',
      new GroupUndecidedError(['T'], 9n),
      'Couldn’t confirm whether it went through. Wait a minute, and this list will show it.',
      true,
    ],
    [
      'not shown',
      new RevokeNotShownError(),
      'The switch-off was confirmed, but the chain doesn’t show it yet. Wait a minute, then try again.',
      true,
    ],
    ['behind', new ReadBehindError(9n), 'Couldn’t read the chain. Try again.', true],
    [
      'unread',
      new ConnectChainReadError('algod did not answer in time'),
      'Couldn’t read the chain. Try again.',
      true,
    ],
    // The type decides, never the text: a read error can carry a node's words.
    [
      'unread, in words that name another network',
      new ConnectChainReadError('could not read: this algod does not serve mainnet'),
      'Couldn’t read the chain. Try again.',
      true,
    ],
    [
      'wrong network',
      new ConnectWrongNetworkError('mainnet'),
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
      false,
    ],
    [
      'budget',
      new RevokeSendBudgetError(),
      'This stopped early to be safe. Wait a minute, then try again.',
      true,
    ],
    [
      'anything else',
      new Error('boom'),
      'This couldn’t finish. This row now shows where things stand. Try again.',
      true,
    ],
    [
      'lock busy',
      new ConnectLockError('busy'),
      'ZeroSignal is busy with your account in another tab. Try again in a moment.',
      true,
    ],
  ])('%s', (_n, err, message, retryable) => {
    expect(revokeFailureCopy(err)).toEqual({ message, retryable })
  })
})

describe('results and the section’s lifetime', () => {
  it('keeps a run under way when the section unmounts, and shows it on the next mount', async () => {
    startRevoke(args())
    await flush()
    release()
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
    release = holdRevokeResults()
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
    // And a remount still cannot start a second run.
    startRevoke(args())
    await flush()
    expect(m.runs).toHaveLength(1)
  })

  it('drops finished and failed results when the last section unmounts', async () => {
    startRevoke(args())
    await flush()
    m.runs[0].resolve(DONE)
    await flush()
    startRevoke(args({ mainAddress: 'MAIN2', cardAddress: 'CARD2' }))
    await flush()
    m.runs[1].reject(new Error('boom'))
    await flush()
    expect(progress().kind).toBe('finished')
    expect(progress('CARD2').kind).toBe('failed')
    release()
    expect(progress()).toEqual({ kind: 'idle' })
    expect(progress('CARD2')).toEqual({ kind: 'idle' })
    release = holdRevokeResults()
  })

  it('keeps results while another section is still mounted', async () => {
    const second = holdRevokeResults()
    startRevoke(args())
    await flush()
    m.runs[0].resolve(DONE)
    await flush()
    release()
    expect(progress().kind).toBe('finished')
    second()
    expect(progress().kind).toBe('idle')
    release = holdRevokeResults()
  })

  it('keeps no result for a run that settles with no section mounted', async () => {
    startRevoke(args())
    await flush()
    release()
    m.runs[0].resolve(DONE)
    await flush()
    expect(progress()).toEqual({ kind: 'idle' })
    expect(revokeRunning(getRevokeState(), MAIN)).toBe(false)
    // The balance and the rows are still read again.
    expect(m.refresh).toHaveBeenCalledTimes(1)
    release = holdRevokeResults()
  })

  it('counts a release only once', async () => {
    const second = holdRevokeResults()
    startRevoke(args())
    await flush()
    m.runs[0].resolve(DONE)
    await flush()
    release()
    release()
    expect(progress().kind).toBe('finished')
    second()
    release = holdRevokeResults()
  })
})
