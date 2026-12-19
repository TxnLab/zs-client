import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConnectStoreError } from './app-store'
import type { RevokeDeps } from './revoke'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'
import type { RunTopUpArgs, TopUpOutcome } from './top-up'

const m = vi.hoisted(() => ({
  runs: [] as Array<{
    args: RunTopUpArgs
    resolve: (o: TopUpOutcome) => void
    reject: (e: unknown) => void
  }>,
  revokes: [] as Array<{ resolve: (o: unknown) => void }>,
  lock: null as null | { reason: 'busy' | 'unsupported' },
  lockedFor: [] as string[],
  chainArgs: [] as unknown[],
  refresh: vi.fn(),
}))

const FUND_DEPS = { readSnapshot: 'the pinned deps' }

vi.mock('./fund-chain', () => ({
  fundChainDeps: (args: unknown) => {
    m.chainArgs.push(args)
    return FUND_DEPS
  },
}))
vi.mock('./top-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./top-up')>()),
  runTopUp: (args: RunTopUpArgs) =>
    new Promise((resolve, reject) => m.runs.push({ args, resolve, reject })),
}))
// A real switch-off store, with runs that wait to be settled by hand.
vi.mock('./revoke-chain', () => ({ revokeChainDeps: () => ({}) }))
vi.mock('./revoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./revoke')>()),
  runRevoke: (_deps: RevokeDeps) => new Promise((resolve) => m.revokes.push({ resolve })),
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
  getTopUpState,
  holdTopUpResults,
  resetTopUpStoreForTests,
  startTopUp,
  subscribeTopUp,
  topUpProgress,
  topUpRunning,
  topUpSettledAt,
} = await import('./top-up-store')
const { holdRevokeResults, resetRevokeStoreForTests, startRevoke, UNDECIDED_REREAD_MS } =
  await import('./revoke-store')

const MAIN = 'MAIN'
const CARD = 'CARD'
const CEILING = { algoFromMain: 2_000n, usdcToCard: 50_000n, swapUsdc: 0n }

function args(over: Partial<Parameters<typeof startTopUp>[0]> = {}) {
  return {
    origin: 'https://a.example',
    generation: 3,
    cardAddress: CARD,
    mainAddress: MAIN,
    credentialId: 'c0ffee',
    network: 'mainnet' as const,
    rail: 'algorand' as const,
    client: {} as never,
    sign: vi.fn(),
    addUsdc: 50_000n,
    ceiling: CEILING,
    onSettled: vi.fn(),
    ...over,
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const progress = (card = CARD) => topUpProgress(getTopUpState(), card)

let release: () => void
let releaseRevoke: () => void
beforeEach(() => {
  resetTopUpStoreForTests()
  resetRevokeStoreForTests()
  m.runs.length = 0
  m.revokes.length = 0
  m.lockedFor.length = 0
  m.chainArgs.length = 0
  m.lock = null
  m.refresh.mockClear()
  release = holdTopUpResults()
  releaseRevoke = holdRevokeResults()
})
afterEach(() => {
  release()
  releaseRevoke()
})

const ADDED: TopUpOutcome = { kind: 'added', usdc: 50_000n, converted: false }

describe('startTopUp', () => {
  it('shows the run as working at once, with deps pinned to the row’s card', async () => {
    startTopUp(args())
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
    expect(topUpRunning(getTopUpState(), MAIN)).toBe(true)
    await flush()
    expect(m.runs).toHaveLength(1)
    expect(m.chainArgs).toEqual([
      {
        origin: 'https://a.example',
        mainAddress: MAIN,
        credentialId: 'c0ffee',
        client: {},
        sign: expect.any(Function),
        pin: { network: 'mainnet', generation: 3, cardAddress: CARD },
      },
    ])
    const run = m.runs[0].args
    expect(run.fund).toBe(FUND_DEPS)
    expect(run).toMatchObject({
      origin: 'https://a.example',
      network: 'mainnet',
      rail: 'algorand',
      credentialId: 'c0ffee',
      addUsdc: 50_000n,
      ceiling: CEILING,
    })
  })

  // Every other case here runs on mainnet; the row's network must reach both
  // the pin and the run, which judges the origin list for it.
  it('pins the deps to the row’s network and runs on it', async () => {
    startTopUp(args({ network: 'testnet' }))
    await flush()
    expect(m.chainArgs).toMatchObject([
      { pin: { network: 'testnet', generation: 3, cardAddress: CARD } },
    ])
    expect(m.runs[0].args.network).toBe('testnet')
  })

  it('runs the funding under the account’s Connect lock', async () => {
    startTopUp(args())
    await flush()
    expect(await m.runs[0].args.withLock(async () => 'ran')).toBe('ran')
    expect(m.lockedFor).toEqual([MAIN])
  })

  it('starts one run per account: a second start, for any card, does nothing', async () => {
    startTopUp(args())
    startTopUp(args())
    startTopUp(args({ cardAddress: 'OTHER_CARD' }))
    await flush()
    expect(m.runs).toHaveLength(1)
    expect(progress('OTHER_CARD')).toEqual({ kind: 'idle' })
  })

  it('lets another account run beside it', async () => {
    startTopUp(args())
    startTopUp(args({ mainAddress: 'MAIN2', cardAddress: 'CARD2' }))
    await flush()
    expect(m.runs).toHaveLength(2)
  })

  it('starts nothing while a switch-off runs for the account, and can once it is done', async () => {
    startRevoke({
      origin: 'https://b.example',
      generation: 0,
      cardAddress: 'REVOKED_CARD',
      mainAddress: MAIN,
      network: 'mainnet',
      client: {} as never,
      sign: vi.fn(),
    })
    await flush()
    expect(m.revokes).toHaveLength(1)
    startTopUp(args())
    await flush()
    expect(m.runs).toHaveLength(0)
    expect(progress()).toEqual({ kind: 'idle' })
    expect(topUpRunning(getTopUpState(), MAIN)).toBe(false)

    // Another account is not held back.
    startTopUp(args({ mainAddress: 'MAIN2', cardAddress: 'CARD2' }))
    await flush()
    expect(m.runs).toHaveLength(1)

    m.revokes[0].resolve({ kind: 'nothing-to-do', state: 'off-empty' })
    await flush()
    startTopUp(args())
    await flush()
    expect(m.runs).toHaveLength(2)
  })

  it('follows the run’s stages', async () => {
    startTopUp(args())
    await flush()
    m.runs[0].args.onStage?.('swapping')
    expect(progress()).toEqual({ kind: 'working', stage: 'swapping' })
    m.runs[0].args.onStage?.('funding')
    expect(progress()).toEqual({ kind: 'working', stage: 'funding' })
  })

  it('tells subscribers of every change', async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeTopUp(listener)
    startTopUp(args())
    await flush()
    m.runs[0].args.onStage?.('funding')
    m.runs[0].resolve(ADDED)
    await flush()
    unsubscribe()
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('keeps the amount added, refreshes the balance and calls onSettled', async () => {
    const a = args()
    startTopUp(a)
    await flush()
    m.runs[0].resolve(ADDED)
    await flush()
    expect(progress()).toEqual({ kind: 'finished', added: 50_000n })
    expect(topUpRunning(getTopUpState(), MAIN)).toBe(false)
    expect(m.refresh).toHaveBeenCalledTimes(1)
    expect(a.onSettled).toHaveBeenCalledTimes(1)
  })

  it('stamps when a card’s run settled, done or failed, and no other card’s', async () => {
    expect(topUpSettledAt(getTopUpState(), CARD)).toBe(0)
    startTopUp(args())
    await flush()
    expect(topUpSettledAt(getTopUpState(), CARD)).toBe(0)
    const before = Date.now()
    m.runs[0].resolve(ADDED)
    await flush()
    const done = topUpSettledAt(getTopUpState(), CARD)
    expect(done).toBeGreaterThanOrEqual(before)
    expect(done).toBeLessThanOrEqual(Date.now())
    expect(topUpSettledAt(getTopUpState(), 'OTHER_CARD')).toBe(0)

    await new Promise((r) => setTimeout(r, 3))
    startTopUp(args())
    await flush()
    m.runs[1].reject(new Error('boom'))
    await flush()
    expect(topUpSettledAt(getTopUpState(), CARD)).toBeGreaterThan(done)
  })

  it.each<[string, TopUpOutcome, string, boolean]>([
    [
      'costs-more',
      { kind: 'refused', reason: 'costs-more', converted: false },
      'The cost changed before this was sent, so nothing was sent. Check it and try again.',
      true,
    ],
    [
      'switched-off',
      { kind: 'refused', reason: 'switched-off', converted: false },
      'This app has been switched off, so its account can’t be topped up. Nothing was sent.',
      false,
    ],
    [
      'held, after a conversion',
      { kind: 'refused', reason: 'held', converted: true },
      'This app’s account is now under your key, so it can’t be topped up. Switch it off to get back what is in it. Nothing was sent. Some of your USDC was converted to ALGO first. That ALGO is in your account.',
      false,
    ],
  ])('turns a %s refusal into its sentence', async (_n, outcome, message, retryable) => {
    startTopUp(args())
    await flush()
    m.runs[0].resolve(outcome)
    await flush()
    expect(progress()).toEqual({ kind: 'failed', message, retryable })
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
  ])('says so when the lock is %s, and funds nothing', async (_n, reason, message, retryable) => {
    m.lock = { reason }
    startTopUp(args())
    await flush()
    await expect(m.runs[0].args.withLock(async () => 'ran')).rejects.toThrow()
    m.runs[0].reject(new (await import('./op-lock')).ConnectLockError(reason))
    await flush()
    expect(progress()).toEqual({ kind: 'failed', message, retryable })
    expect(topUpRunning(getTopUpState(), MAIN)).toBe(false)
  })

  it('turns a throw into its sentence, by the stage it was thrown at', async () => {
    startTopUp(args())
    await flush()
    m.runs[0].reject(new ConnectStoreError('disk full'))
    await flush()
    expect(progress()).toEqual({
      kind: 'failed',
      message: 'Could not save this app on this device, so nothing was sent. Try again.',
      retryable: true,
    })
  })

  it('says a conversion ran when the throw came after the swap began', async () => {
    startTopUp(args())
    await flush()
    m.runs[0].args.onStage?.('swapping')
    m.runs[0].args.onStage?.('checking')
    m.runs[0].args.onStage?.('funding')
    m.runs[0].reject(new GroupRejectedError(400, 'overspend', ['T']))
    await flush()
    expect(progress()).toEqual({
      kind: 'failed',
      message:
        'The payment to the app did not go through, so nothing was sent to it. Try again. Some of your USDC was converted to ALGO first. That ALGO is in your account.',
      retryable: true,
    })
  })

  describe('a send that ends undecided', () => {
    afterEach(() => vi.useRealTimers())

    it('reads its row once more after the group’s window', async () => {
      vi.useFakeTimers()
      const a = args()
      startTopUp(a)
      await vi.advanceTimersByTimeAsync(0)
      m.runs[0].args.onStage?.('funding')
      m.runs[0].reject(new GroupUndecidedError(['T'], 9n))
      await vi.advanceTimersByTimeAsync(0)
      expect(progress()).toEqual({
        kind: 'failed',
        message:
          'Could not confirm the payment to the app. Wait a minute, and this list will show whether it arrived.',
        retryable: true,
      })
      expect(a.onSettled).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS - 1)
      expect(a.onSettled).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(a.onSettled).toHaveBeenCalledTimes(2)
      expect(m.refresh).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS * 4)
      expect(a.onSettled).toHaveBeenCalledTimes(2)
    })

    it.each<[string, 'checking' | 'swapping' | 'confirming' | 'funding', unknown]>([
      ['a group refused outright', 'funding', new GroupRejectedError(400, 'overspend', ['T'])],
      // Its window passed without it: it can never land, so nothing is left to read for.
      ['a group expired', 'funding', new GroupExpiredError(['T'], 9n)],
      ['a group never sent', 'funding', new GroupNotSentError(new Error('offline'))],
      ['an undecided swap', 'confirming', new Error('router lost it')],
      ['a failed read', 'checking', new Error('offline')],
    ])('reads nothing more after %s', async (_n, stage, err) => {
      vi.useFakeTimers()
      const a = args()
      startTopUp(a)
      await vi.advanceTimersByTimeAsync(0)
      m.runs[0].args.onStage?.(stage)
      m.runs[0].reject(err)
      await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS * 2)
      expect(a.onSettled).toHaveBeenCalledTimes(1)
    })
  })

  it('can start again once the run settled', async () => {
    startTopUp(args())
    await flush()
    m.runs[0].resolve(ADDED)
    await flush()
    startTopUp(args())
    await flush()
    expect(m.runs).toHaveLength(2)
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
  })
})

describe('results and the section’s lifetime', () => {
  it('keeps a run under way when the section unmounts, and shows it on the next mount', async () => {
    startTopUp(args())
    await flush()
    release()
    expect(progress()).toEqual({ kind: 'working', stage: 'checking' })
    release = holdTopUpResults()
    startTopUp(args())
    await flush()
    expect(m.runs).toHaveLength(1)
  })

  it('drops finished and failed results when the last section unmounts', async () => {
    startTopUp(args())
    await flush()
    m.runs[0].resolve(ADDED)
    await flush()
    startTopUp(args({ mainAddress: 'MAIN2', cardAddress: 'CARD2' }))
    await flush()
    m.runs[1].reject(new Error('boom'))
    await flush()
    expect(progress().kind).toBe('finished')
    expect(progress('CARD2').kind).toBe('failed')
    release()
    expect(progress()).toEqual({ kind: 'idle' })
    expect(progress('CARD2')).toEqual({ kind: 'idle' })
    release = holdTopUpResults()
  })

  it('keeps results while another section is still mounted, and counts a release once', async () => {
    const second = holdTopUpResults()
    startTopUp(args())
    await flush()
    m.runs[0].resolve(ADDED)
    await flush()
    release()
    release()
    expect(progress().kind).toBe('finished')
    second()
    expect(progress().kind).toBe('idle')
    release = holdTopUpResults()
  })

  it('keeps no result for a run that settles with no section mounted', async () => {
    startTopUp(args())
    await flush()
    release()
    m.runs[0].resolve(ADDED)
    await flush()
    expect(progress()).toEqual({ kind: 'idle' })
    expect(topUpRunning(getTopUpState(), MAIN)).toBe(false)
    expect(m.refresh).toHaveBeenCalledTimes(1)
    release = holdTopUpResults()
  })
})
