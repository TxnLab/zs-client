import { GrantCallSentError } from '@txnlab/zerosignal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GrantOffDeps } from './grant-off'
import type { RunTopUpArgs } from './top-up'

// Each run of the four, held open until the test settles it.
interface Run {
  kind: 'off' | 'operators' | 'release' | 'top-up'
  args: unknown[]
  resolve(value: unknown): void
  reject(err: unknown): void
}
const m = vi.hoisted(() => ({
  runs: [] as Run[],
  lock: null as null | 'busy' | 'unsupported',
  lockedFor: [] as string[],
  refresh: vi.fn(),
  chainArgs: [] as unknown[],
  revokeRunning: false,
  open(kind: Run['kind'], args: unknown[]) {
    return new Promise((resolve, reject) => m.runs.push({ kind, args, resolve, reject }))
  },
}))
vi.mock('./grant-off', () => ({ runGrantOff: (deps: unknown) => m.open('off', [deps]) }))
vi.mock('./grant-owner', () => ({
  grantOffDeps: (args: unknown) => ({ offDepsFor: args }),
  changeOperators: (...args: unknown[]) => m.open('operators', args),
  releaseTickets: (...args: unknown[]) => m.open('release', args),
}))
vi.mock('./fund-chain', () => ({
  fundChainDeps: (args: unknown) => {
    m.chainArgs.push(args)
    return { fundDepsFor: args }
  },
}))
vi.mock('./top-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./top-up')>()),
  runTopUp: (args: unknown) => m.open('top-up', [args]),
}))
vi.mock('./op-lock', async (importOriginal) => {
  const real = await importOriginal<typeof import('./op-lock')>()
  return {
    ...real,
    withConnectLock: async (main: string, fn: () => Promise<unknown>) => {
      if (m.lock) throw new real.ConnectLockError(m.lock)
      m.lockedFor.push(main)
      return fn()
    },
  }
})
vi.mock('./revoke-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./revoke-store')>()),
  revokeRunning: () => m.revokeRunning,
}))
vi.mock('./origin-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./origin-policy')>()),
  connectOriginPolicy: () => ({ kind: 'any' }),
}))
vi.mock('../state/balance-refresh', () => ({ requestBalanceRefresh: () => m.refresh() }))

import {
  getGrantRuns,
  grantProgress,
  grantRunning,
  grantSettledAt,
  holdGrantResults,
  resetGrantRunsForTests,
  startGrantOff,
  startOperatorsChange,
  startRelease,
  startTopUp,
  subscribeGrantRuns,
} from './grant-runs'
import { RevokeInterruptedError } from './revoke'
import { UNDECIDED_REREAD_MS } from './revoke-store'
import {
  GroupExpiredError,
  GroupNotSentError,
  GroupRejectedError,
  GroupUndecidedError,
} from './send-group'
import { SwapFailedError } from './fund'

const MAIN = 'MAIN'
const base = (over = {}) => ({
  network: 'mainnet' as const,
  mainAddress: MAIN,
  grantId: '7',
  client: {} as never,
  sign: vi.fn(),
  onSettled: vi.fn(),
  ...over,
})
const topUp = (over = {}) => ({
  ...base(),
  origin: 'https://a.example',
  credentialId: 'cred',
  rail: 'algorand' as const,
  addUsdc: 50_000n,
  ceiling: { algoFromMain: 3_000n, usdcToGrant: 50_000n, swapUsdc: 0n },
  ...over,
})
const STARTS = {
  'a switch-off': (over = {}) => startGrantOff({ ...base(over), name: 'a.example' }),
  'a change of operators': (over = {}) => startOperatorsChange({ ...base(over), operators: [4n] }),
  'freeing up requests': (over = {}) => startRelease(base(over)),
  'a top-up': (over = {}) => startTopUp(topUp(over)),
}
const EACH = Object.entries(STARTS)

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const progress = (grantId = '7') => grantProgress(getGrantRuns(), grantId)
const RETURNED = { usdc: 250_000n, algo: 606_200n }
const DONE = { kind: 'done', returned: RETURNED }

let release: () => void
beforeEach(() => {
  resetGrantRunsForTests()
  m.runs.length = 0
  m.lockedFor.length = 0
  m.chainArgs.length = 0
  m.lock = null
  m.revokeRunning = false
  m.refresh.mockClear()
  release = holdGrantResults()
})
afterEach(() => {
  release()
  vi.useRealTimers()
})

describe('any run', () => {
  it.each(EACH)(
    '%s shows as working at once, and runs under the account’s lock',
    async (_n, go) => {
      go()
      expect(progress().kind).toBe('working')
      expect(grantRunning(getGrantRuns(), MAIN)).toBe(true)
      await flush()
      expect(m.runs).toHaveLength(1)
      if (m.runs[0].kind === 'top-up') {
        const { withLock } = m.runs[0].args[0] as RunTopUpArgs
        await withLock(async () => {})
      }
      expect(m.lockedFor).toEqual([MAIN])
    },
  )

  // A double click, a remount, or another row's button.
  it.each(EACH)('%s does not start while another is under way for the account', async (_n, go) => {
    STARTS['a switch-off']()
    go()
    go({ grantId: '8' })
    await flush()
    expect(m.runs).toHaveLength(1)
    expect(progress('8')).toEqual({ kind: 'idle' })
  })

  it.each(EACH)('%s does not start while an old account is being switched off', async (_n, go) => {
    m.revokeRunning = true
    go()
    await flush()
    expect(m.runs).toHaveLength(0)
    expect(progress()).toEqual({ kind: 'idle' })
  })

  it('leaves another account free to run', async () => {
    STARTS['a switch-off']()
    STARTS['a switch-off']({ mainAddress: 'OTHER', grantId: '8' })
    await flush()
    expect(m.runs).toHaveLength(2)
    m.runs[0].resolve(DONE)
    await flush()
    expect(grantRunning(getGrantRuns(), MAIN)).toBe(false)
    expect(grantRunning(getGrantRuns(), 'OTHER')).toBe(true)
  })

  it.each(EACH)('%s that finds the lock busy says so, and can be tried again', async (_n, go) => {
    m.lock = 'busy'
    go()
    await flush()
    if (m.runs.length > 0) {
      // A top-up takes the lock itself.
      const { withLock } = m.runs[0].args[0] as RunTopUpArgs
      await withLock(async () => {}).catch(m.runs[0].reject)
      await flush()
    }
    expect(progress()).toEqual({
      kind: 'failed',
      message: 'ZeroSignal is busy with your account in another tab. Try again in a moment.',
      retryable: true,
    })
  })

  it('tells its section, the balance and its listeners when it settles', async () => {
    const onSettled = vi.fn()
    const heard = vi.fn()
    const stop = subscribeGrantRuns(heard)
    const before = Date.now()
    STARTS['freeing up requests']({ onSettled })
    await flush()
    expect(onSettled).not.toHaveBeenCalled()
    expect(grantSettledAt(getGrantRuns(), '7')).toBe(0)
    m.runs[0].resolve(1)
    await flush()
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(m.refresh).toHaveBeenCalledTimes(1)
    expect(grantSettledAt(getGrantRuns(), '7')).toBeGreaterThanOrEqual(before)
    expect(heard).toHaveBeenCalled()
    stop()
  })
})

describe('the results', () => {
  it('are dropped once no section shows them, but a run under way is kept', async () => {
    STARTS['freeing up requests']()
    await flush()
    m.runs[0].resolve(1)
    await flush()
    expect(progress().kind).toBe('finished')
    STARTS['a switch-off']({ grantId: '8' })
    release()
    expect(progress()).toEqual({ kind: 'idle' })
    expect(progress('8').kind).toBe('working')
  })

  it('of a run that settles with no section are not kept', async () => {
    STARTS['a switch-off']()
    release()
    await flush()
    m.runs[0].resolve(DONE)
    await flush()
    expect(progress()).toEqual({ kind: 'idle' })
    expect(getGrantRuns().closed).toEqual([])
    expect(grantRunning(getGrantRuns(), MAIN)).toBe(false)
    // Rows read before the run are old all the same.
    expect(grantSettledAt(getGrantRuns(), '7')).toBeGreaterThan(0)
  })

  it('stay while a second section holds them', async () => {
    const second = holdGrantResults()
    STARTS['freeing up requests']()
    await flush()
    m.runs[0].resolve(1)
    await flush()
    release()
    release()
    expect(progress().kind).toBe('finished')
    second()
    expect(progress().kind).toBe('idle')
  })
})

describe('startGrantOff', () => {
  const run = async () => {
    STARTS['a switch-off']()
    await flush()
    return m.runs[0]
  }

  it('hands the run the grant’s own reads and sends, and shows its stages', async () => {
    const { args } = await run()
    const deps = args[0] as GrantOffDeps & { offDepsFor: unknown }
    expect(deps.offDepsFor).toMatchObject({ mainAddress: MAIN, grantId: '7', network: 'mainnet' })
    deps.onStage!('returning')
    expect(progress()).toEqual({ kind: 'working', label: 'Getting your money back…' })
  })

  // Its row is gone, so this is all that says what came back.
  it('leaves a line for a grant it closed, and none for one still waiting', async () => {
    ;(await run()).resolve(DONE)
    await flush()
    expect(getGrantRuns().closed).toEqual([
      'a.example: switched off. $0.25 and 0.606 ALGO came back to your balance.',
    ])
    STARTS['a switch-off']()
    await flush()
    m.runs[1].resolve({ kind: 'finishing', returned: RETURNED })
    await flush()
    expect(getGrantRuns().closed).toHaveLength(1)
    expect(progress()).toMatchObject({ kind: 'finished' })
  })

  it('reads the rows once more when its last group’s fate is unknown', async () => {
    vi.useFakeTimers()
    const onSettled = vi.fn()
    STARTS['a switch-off']({ onSettled })
    await vi.advanceTimersByTimeAsync(0)
    const cause = new GroupUndecidedError(['T'], 9n)
    m.runs[0].reject(new RevokeInterruptedError(cause, RETURNED, 1))
    await vi.advanceTimersByTimeAsync(0)
    expect(onSettled).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS)
    expect(onSettled).toHaveBeenCalledTimes(2)
    expect(progress()).toMatchObject({ kind: 'failed', retryable: true })
  })

  it('does not read them again after one that is known to have failed', async () => {
    vi.useFakeTimers()
    const onSettled = vi.fn()
    STARTS['a switch-off']({ onSettled })
    await vi.advanceTimersByTimeAsync(0)
    m.runs[0].reject(new GroupRejectedError(400, 'x', ['T']))
    await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })
})

describe('startOperatorsChange', () => {
  it('sends the list picked, and shows it being sent and confirmed', async () => {
    STARTS['a change of operators']()
    await flush()
    const [args, operators, onSend] = m.runs[0].args as [unknown, bigint[], (stage: string) => void]
    expect(args).toMatchObject({ grantId: '7', mainAddress: MAIN })
    expect(operators).toEqual([4n])
    onSend('sending')
    expect(progress()).toEqual({ kind: 'working', label: 'Sending…' })
    onSend('confirming')
    expect(progress()).toEqual({ kind: 'working', label: 'Confirming…' })
    m.runs[0].resolve({ kind: 'changed' })
    await flush()
    expect(progress()).toEqual({ kind: 'finished', message: 'Operators changed.' })
  })
})

describe('startRelease', () => {
  it('shows itself at work, and how many it freed', async () => {
    STARTS['freeing up requests']()
    await flush()
    expect(progress()).toEqual({ kind: 'working', label: 'Freeing up…' })
    m.runs[0].resolve(2)
    await flush()
    expect(progress()).toMatchObject({
      message: '2 requests freed up. The app has the unspent money back.',
    })
  })

  it('says it failed rather than that nothing was stuck', async () => {
    STARTS['freeing up requests']()
    await flush()
    m.runs[0].reject(new Error('offline'))
    await flush()
    expect(progress()).toMatchObject({ kind: 'failed', retryable: true })
  })

  // It can still land: the wait for it was cut off, not the ending.
  it('says it can’t tell, and reads the rows once more, when an ending was sent', async () => {
    vi.useFakeTimers()
    const onSettled = vi.fn()
    STARTS['freeing up requests']({ onSettled })
    await vi.advanceTimersByTimeAsync(0)
    m.runs[0].reject(new GrantCallSentError('TX', 'was sent and not confirmed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(progress()).toEqual({
      kind: 'failed',
      message:
        'Couldn’t confirm whether it went through. Wait a minute, and this list will show it.',
      retryable: true,
    })
    expect(onSettled).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS)
    expect(onSettled).toHaveBeenCalledTimes(2)
  })
})

describe('startTopUp', () => {
  const run = async (over = {}) => {
    STARTS['a top-up'](over)
    await flush()
    return { settle: m.runs[0], args: m.runs[0].args[0] as RunTopUpArgs }
  }

  // The pin is what keeps it off every other grant.
  it('pins its reads and sends to the row’s grant', async () => {
    const { args } = await run()
    expect(m.chainArgs).toEqual([
      expect.objectContaining({
        origin: 'https://a.example',
        mainAddress: MAIN,
        credentialId: 'cred',
        pin: { network: 'mainnet', grantId: '7' },
      }),
    ])
    expect(args).toMatchObject({
      origin: 'https://a.example',
      network: 'mainnet',
      rail: 'algorand',
      addUsdc: 50_000n,
      ceiling: { algoFromMain: 3_000n, usdcToGrant: 50_000n, swapUsdc: 0n },
      policy: { kind: 'any' },
    })
  })

  it('shows its stages, and what it added', async () => {
    const { settle, args } = await run()
    args.onStage!('funding')
    expect(progress()).toEqual({ kind: 'working', label: 'Sending…' })
    settle.resolve({ kind: 'added', usdc: 50_000n, converted: false })
    await flush()
    expect(progress()).toEqual({ kind: 'finished', message: 'Added $0.05.' })
  })

  it('says why it was refused', async () => {
    const { settle } = await run()
    settle.resolve({ kind: 'refused', reason: 'switched-off', converted: true })
    await flush()
    expect(progress()).toEqual({
      kind: 'failed',
      message:
        'This app has been switched off, so it can’t be topped up. Nothing was sent. Some of your USDC was converted to ALGO first. That ALGO is in your account.',
      retryable: false,
    })
  })

  // What a throw means depends on how far the run had got.
  it.each([
    [
      'at the send, of unknown fate',
      'funding',
      new Error('timed out'),
      2,
      'Could not confirm the payment',
    ],
    [
      'at the send, refused',
      'funding',
      new GroupRejectedError(400, 'x', ['T']),
      1,
      'did not go through',
    ],
    ['at the send, expired', 'funding', new GroupExpiredError(['T'], 9n), 1, 'did not go through'],
    ['at the signing', 'funding', new GroupNotSentError(new Error('x')), 1, 'nothing was sent'],
    ['before it', 'checking', new Error('offline'), 1, 'Could not read this app’s balance'],
    ['at the swap', 'swapping', new Error('lost'), 1, 'Could not confirm the conversion'],
    [
      'at a swap that never landed',
      'swapping',
      new SwapFailedError(new Error('x')),
      1,
      'nothing left your account',
    ],
  ] as const)('for a throw %s, reads and says so', async (_name, stage, err, reads, copy) => {
    vi.useFakeTimers()
    const onSettled = vi.fn()
    STARTS['a top-up']({ onSettled })
    await vi.advanceTimersByTimeAsync(0)
    ;(m.runs[0].args[0] as RunTopUpArgs).onStage!(stage)
    m.runs[0].reject(err)
    await vi.advanceTimersByTimeAsync(UNDECIDED_REREAD_MS)
    expect(onSettled).toHaveBeenCalledTimes(reads)
    expect(progress()).toMatchObject({ kind: 'failed', message: expect.stringContaining(copy) })
  })

  it('says a conversion ran when the throw came after one', async () => {
    const { settle, args } = await run()
    args.onStage!('swapping')
    args.onStage!('checking')
    settle.reject(new Error('offline'))
    await flush()
    expect(progress()).toMatchObject({
      message: expect.stringContaining('Some of your USDC was converted to ALGO first.'),
    })
  })
})
