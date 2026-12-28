/**
 * One lock per account, across tabs, around anything ZeroSignal Connect does
 * with that account's money.
 *
 * The approval popup is its own tab, and the autoswap watcher runs in the chat
 * tab. An approval that buys ALGO for a grant's deposit lifts the account above
 * the level the watcher sweeps at, and the watcher would sell that ALGO back
 * before the approval's group used it. The watcher's own suspend switch
 * (../funding/autoswap-bus) is a counter in one tab's memory, so it cannot
 * hold off another tab's watcher. A Web Lock can.
 */

export function connectLockName(mainAddress: string): string {
  return `zs-connect:${mainAddress}`
}

/** How long an operation waits for the lock before giving up as busy. */
export const CONNECT_LOCK_WAIT_MS = 45_000

export type ConnectLockFailure =
  /** This browser has no Web Locks, so no other tab can be held off. */
  | 'unsupported'
  /** Another tab held the lock for the whole wait. */
  | 'busy'

export class ConnectLockError extends Error {
  readonly reason: ConnectLockFailure
  constructor(reason: ConnectLockFailure) {
    super(`connect lock: ${reason}`)
    this.name = 'ConnectLockError'
    this.reason = reason
  }
}

function defaultLocks(): LockManager | null {
  return typeof navigator !== 'undefined'
    ? ((navigator as Navigator & { locks?: LockManager }).locks ?? null)
    : null
}

export interface ConnectLockOptions {
  locks?: LockManager | null
  waitMs?: number
}

/**
 * Runs `fn` holding the account's lock, waiting for a watcher tick already
 * under way. Throws `ConnectLockError` without running `fn` when the lock
 * cannot be had: a queue inside this tab would look like a lock and exclude
 * nothing.
 */
export async function withConnectLock<T>(
  mainAddress: string,
  fn: () => Promise<T>,
  options: ConnectLockOptions = {},
): Promise<T> {
  const locks = options.locks === undefined ? defaultLocks() : options.locks
  if (!locks?.request) throw new ConnectLockError('unsupported')
  // The signal only ends the WAIT. Once the lock is granted it is held until
  // `fn` settles, however long that takes.
  const waiting = new AbortController()
  const timer = setTimeout(() => waiting.abort(), options.waitMs ?? CONNECT_LOCK_WAIT_MS)
  let entered = false
  try {
    return await locks.request(
      connectLockName(mainAddress),
      { mode: 'exclusive', signal: waiting.signal },
      async () => {
        entered = true
        clearTimeout(timer)
        return fn()
      },
    )
  } catch (err) {
    if (!entered && waiting.signal.aborted) throw new ConnectLockError('busy')
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export type IdleRun<T> = { ran: true; value: T } | { ran: false }

/**
 * Runs `fn` holding the account's lock if no Connect operation has it, and
 * otherwise does not run it at all. For the autoswap watcher: its tick is
 * skipped during an approval, and an approval that starts mid-tick waits for
 * the tick to finish. Without Web Locks `fn` simply runs, since there
 * `withConnectLock` refuses and no approval can be under way.
 */
export async function ifConnectIdle<T>(
  mainAddress: string,
  fn: () => Promise<T>,
  locks: LockManager | null = defaultLocks(),
): Promise<IdleRun<T>> {
  if (!locks?.request) return { ran: true, value: await fn() }
  return locks.request(
    connectLockName(mainAddress),
    { mode: 'exclusive', ifAvailable: true },
    async (lock): Promise<IdleRun<T>> =>
      lock === null ? { ran: false } : { ran: true, value: await fn() },
  )
}
