import { afterEach, describe, expect, it, vi } from 'vitest'

import { fakeLocks } from '../test/fake-locks'

import {
  CONNECT_LOCK_WAIT_MS,
  ConnectLockError,
  connectLockName,
  ifConnectIdle,
  withConnectLock,
} from './op-lock'

const MAIN = 'MAINADDRESS'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => vi.useRealTimers())

describe('connectLockName', () => {
  it('names the lock for the account, so two accounts do not block each other', () => {
    expect(connectLockName(MAIN)).toBe('zs-connect:MAINADDRESS')
    expect(connectLockName('OTHER')).not.toBe(connectLockName(MAIN))
  })
})

describe('withConnectLock', () => {
  it('holds the account’s lock, exclusively, while fn runs, and returns its value', async () => {
    const { locks, held, requests } = fakeLocks()
    const out = await withConnectLock(
      MAIN,
      async () => {
        expect(held.has(connectLockName(MAIN))).toBe(true)
        return 'done'
      },
      { locks },
    )
    expect(out).toBe('done')
    expect(held.size).toBe(0)
    expect(requests[0].name).toBe(connectLockName(MAIN))
    expect(requests[0].options.mode).toBe('exclusive')
    expect(requests[0].options.ifAvailable).toBeFalsy()
  })

  it('runs one operation at a time, in the order asked', async () => {
    const { locks } = fakeLocks()
    const order: string[] = []
    const gate = deferred()
    const first = withConnectLock(
      MAIN,
      async () => {
        order.push('first in')
        await gate.promise
        order.push('first out')
      },
      { locks },
    )
    const second = withConnectLock(MAIN, async () => void order.push('second'), { locks })
    await Promise.resolve()
    expect(order).toEqual(['first in'])
    gate.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(['first in', 'first out', 'second'])
  })

  it('releases the lock when fn rejects, and passes the rejection on', async () => {
    const { locks, held } = fakeLocks()
    await expect(
      withConnectLock(
        MAIN,
        async () => {
          throw new Error('fund failed')
        },
        { locks },
      ),
    ).rejects.toThrow('fund failed')
    expect(held.size).toBe(0)
    expect(await withConnectLock(MAIN, async () => 'next', { locks })).toBe('next')
  })

  it('gives up as busy when the lock is not free within the wait, without running fn', async () => {
    vi.useFakeTimers()
    const { locks } = fakeLocks()
    const hung = deferred()
    void withConnectLock(MAIN, () => hung.promise, { locks })
    const fn = vi.fn(async () => 'never')
    const waiting = withConnectLock(MAIN, fn, { locks, waitMs: 1_000 })
    const settled = expect(waiting).rejects.toMatchObject({
      name: 'ConnectLockError',
      reason: 'busy',
    })
    await vi.advanceTimersByTimeAsync(1_000)
    await settled
    expect(fn).not.toHaveBeenCalled()
  })

  it('waits 45 seconds by default', async () => {
    vi.useFakeTimers()
    const { locks } = fakeLocks()
    void withConnectLock(MAIN, () => new Promise(() => {}), { locks })
    let failed: unknown = null
    void withConnectLock(MAIN, async () => 'never', { locks }).catch((err: unknown) => {
      failed = err
    })
    await vi.advanceTimersByTimeAsync(CONNECT_LOCK_WAIT_MS - 1)
    expect(failed).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(failed).toBeInstanceOf(ConnectLockError)
    expect(CONNECT_LOCK_WAIT_MS).toBe(45_000)
  })

  // The wait is bounded; the work is not. A fund that takes longer than the
  // wait must not be cut off, or be reported as busy.
  it('lets fn run past the wait once it holds the lock', async () => {
    vi.useFakeTimers()
    const locksUsed = fakeLocks()
    const { locks } = locksUsed
    const work = deferred<string>()
    const { requests } = locksUsed
    const running = withConnectLock(MAIN, () => work.promise, { locks, waitMs: 1_000 })
    await Promise.resolve()
    // The wait's timer is dropped on entry, so it never fires during the work.
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(requests[0].options.signal?.aborted).toBe(false)
    work.resolve('finished')
    expect(await running).toBe('finished')
    expect(vi.getTimerCount()).toBe(0)
  })

  // Only the wait running out means another tab is busy. Any other refusal
  // of the lock is its own failure, and "try again in a moment" would be a lie.
  it('passes on a refusal of the lock that is not the wait running out', async () => {
    const refused = new DOMException('locks are not allowed here', 'SecurityError')
    const locks = { request: vi.fn(async () => Promise.reject(refused)) } as unknown as LockManager
    const fn = vi.fn(async () => 'never')
    const err: unknown = await withConnectLock(MAIN, fn, { locks }).catch((e: unknown) => e)
    expect(err).toBe(refused)
    expect(err).not.toBeInstanceOf(ConnectLockError)
    expect(fn).not.toHaveBeenCalled()
  })

  it('does not relabel a failure of fn as busy, even after the wait has passed', async () => {
    vi.useFakeTimers()
    const { locks } = fakeLocks()
    const work = deferred<string>()
    const running = withConnectLock(MAIN, () => work.promise, { locks, waitMs: 1_000 })
    const settled = expect(running).rejects.toThrow('rejected by the network')
    await vi.advanceTimersByTimeAsync(5_000)
    work.reject(new Error('rejected by the network'))
    await settled
  })

  // A queue inside this tab would exclude nothing in another one.
  it.each([
    ['no LockManager', null],
    ['a LockManager with no request', {} as LockManager],
  ])('refuses to run fn with %s', async (_name, locks) => {
    const fn = vi.fn(async () => 'never')
    await expect(withConnectLock(MAIN, fn, { locks })).rejects.toMatchObject({
      reason: 'unsupported',
    })
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('ifConnectIdle', () => {
  it('runs fn, holding the lock, when no operation has it', async () => {
    const { locks, held, requests } = fakeLocks()
    const out = await ifConnectIdle(
      MAIN,
      async () => {
        expect(held.has(connectLockName(MAIN))).toBe(true)
        return 7
      },
      locks,
    )
    expect(out).toEqual({ ran: true, value: 7 })
    expect(held.size).toBe(0)
    expect(requests[0].options.ifAvailable).toBe(true)
    expect(requests[0].options.mode).toBe('exclusive')
  })

  it('does not run fn, and does not wait, while an operation holds the lock', async () => {
    const { locks } = fakeLocks()
    const gate = deferred()
    const op = withConnectLock(MAIN, () => gate.promise, { locks })
    const fn = vi.fn(async () => 7)
    expect(await ifConnectIdle(MAIN, fn, locks)).toEqual({ ran: false })
    expect(fn).not.toHaveBeenCalled()
    gate.resolve()
    await op
  })

  it('makes an operation that starts mid-run wait for the run to finish', async () => {
    const { locks } = fakeLocks()
    const order: string[] = []
    const tick = deferred()
    const running = ifConnectIdle(
      MAIN,
      async () => {
        order.push('tick in')
        await tick.promise
        order.push('tick out')
      },
      locks,
    )
    const op = withConnectLock(MAIN, async () => void order.push('approve'), { locks })
    await Promise.resolve()
    expect(order).toEqual(['tick in'])
    tick.resolve()
    await Promise.all([running, op])
    expect(order).toEqual(['tick in', 'tick out', 'approve'])
  })

  it('is not blocked by another account’s operation', async () => {
    const { locks } = fakeLocks()
    const gate = deferred()
    const op = withConnectLock('OTHER', () => gate.promise, { locks })
    expect(await ifConnectIdle(MAIN, async () => 7, locks)).toEqual({ ran: true, value: 7 })
    gate.resolve()
    await op
  })

  it('releases the lock when fn rejects', async () => {
    const { locks, held } = fakeLocks()
    await expect(
      ifConnectIdle(
        MAIN,
        async () => {
          throw new Error('tick failed')
        },
        locks,
      ),
    ).rejects.toThrow('tick failed')
    expect(held.size).toBe(0)
  })

  // Where there are no Web Locks no approval can run either, so the watcher
  // must keep working as it always has.
  it('just runs fn in a browser without Web Locks', async () => {
    expect(await ifConnectIdle(MAIN, async () => 7, null)).toEqual({ ran: true, value: 7 })
  })
})
