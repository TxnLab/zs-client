/**
 * The round a Connect read must not be behind, per network and user account.
 *
 * The public algod is load-balanced: a read can come from a node behind the
 * one that confirmed a revoke. Planned from such a read, a revoke resends what
 * already landed, a Settings row flips back to "live", and the approval popup
 * takes a generation that was just revoked for the live one: a tombstone read
 * from before its write reads as unset, and a swept card closes, which
 * clears the auth-addr the revoke put on it, so it reads as an empty card the
 * popup would fund and hand the key of to the app again. So every revoke
 * raises this floor to the round its group confirmed in (or could last have
 * landed in, when that is undecided), and every read that decides a card
 * waits for a node at or past it.
 *
 * Kept in localStorage, not in memory: the Settings tab, a second tab and the
 * approval popup each read the chain, and the popup is another window.
 * Storage can be refused (a private window, blocked site data), so every access
 * falls back to a copy in this module, which still holds the floor within the
 * tab that raised it.
 *
 * A floor lasts FLOOR_LIFETIME_MS from the raise that set it. It only ever
 * rises, so one bad round (a node that passed the genesis check and lied, a
 * localnet reset) would otherwise fail every Connect read for the account
 * with nothing to clear it; and it only matters while a node can be behind.
 *
 * Nothing at module scope but functions, numbers and an empty map, so a
 * build without the Connect flag drops all of it (./seed).
 */
import type { Network } from '../algorand/algod'

/** What the floor is kept in: localStorage, or a stand-in in tests and Node. */
export interface FloorStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/**
 * How long a floor holds. A node behind the load balancer lags a round or two,
 * and a group's whole window is ten rounds, about 30 s: past five minutes every
 * node that answers has long passed any round a floor names.
 */
export const FLOOR_LIFETIME_MS = 5 * 60_000

// A stamp this far ahead of the clock is not one this device wrote and then
// had its clock stepped back by; it is ignored as well.
const FLOOR_CLOCK_SLACK_MS = 60_000

interface Floor {
  round: bigint
  /** Date.now() at the raise that set it. */
  at: number
}

const remembered = new Map<string, Floor>()

function floorKey(network: Network, mainAddress: string): string {
  return `zs-connect-revoke-floor:${network}:${mainAddress}`
}

function defaultStorage(): FloorStorage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

// `<round>@<ms>`, a clean decimal each: a value another build, an earlier
// one's bare round or a hand edit left in any other shape reads as no floor,
// never as a guess at one. One past any round would hold every read back.
function parseFloor(raw: string | null): Floor | null {
  const m = raw === null ? null : /^(0|[1-9][0-9]{0,19})@(0|[1-9][0-9]{0,15})$/.exec(raw)
  if (m === null) return null
  const round = BigInt(m[1])
  const at = Number(m[2])
  if (round > 0xffff_ffff_ffff_ffffn || !Number.isSafeInteger(at)) return null
  return { round, at }
}

/** The floor's round while it holds at `now`, else 0n. */
function live(floor: Floor | null | undefined, now: number): bigint {
  if (!floor) return 0n
  if (floor.at > now + FLOOR_CLOCK_SLACK_MS || now - floor.at > FLOOR_LIFETIME_MS) return 0n
  return floor.round
}

function stored(key: string, storage: FloorStorage | null, now: number): bigint {
  if (storage === null) return 0n
  try {
    return live(parseFloor(storage.getItem(key)), now)
  } catch {
    return 0n
  }
}

/** The floor for (network, main account): 0n when none holds. */
export function readRevokeFloor(
  network: Network,
  mainAddress: string,
  storage: FloorStorage | null = defaultStorage(),
  now: number = Date.now(),
): bigint {
  const key = floorKey(network, mainAddress)
  const here = live(remembered.get(key), now)
  const there = stored(key, storage, now)
  return here > there ? here : there
}

/**
 * Raises the floor to `round`, stamped `now`. Never lowers one that holds,
 * whatever another tab wrote, and leaves its stamp alone unless it raises it:
 * a floor that is only met again must still run out.
 */
export function raiseRevokeFloor(
  network: Network,
  mainAddress: string,
  round: bigint,
  storage: FloorStorage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  const key = floorKey(network, mainAddress)
  if (round > live(remembered.get(key), now)) remembered.set(key, { round, at: now })
  if (storage === null) return
  try {
    // Read again just before the write: another tab may have raised it higher.
    if (round > stored(key, storage, now)) storage.setItem(key, `${round}@${now}`)
  } catch {
    // Storage refused the write; the copy above still holds it in this tab.
  }
}

/** Test-only: forget the in-memory copies. */
export function resetRevokeFloorForTests(): void {
  remembered.clear()
}

/**
 * Reads were retried this many more times, this far apart, and every one was
 * behind `minRound` or failed. The cause is the last read that failed, if one
 * did.
 */
export class ReadBehindError extends Error {
  constructor(
    readonly minRound: bigint,
    cause?: unknown,
  ) {
    super(
      `algod could not be read at or past round ${minRound}`,
      cause === undefined ? undefined : { cause },
    )
    this.name = 'ReadBehindError'
  }
}

/**
 * As many retries, as far apart, as the read after a setup swap (./fund): the
 * round waited for is already final, so this waits only on a node that is
 * behind or a connection coming back.
 */
export const READ_AT_OR_AFTER_RETRIES = 4
export const READ_AT_OR_AFTER_PAUSE_MS = 3_000

export interface ReadAtOrAfterOptions {
  /** A thrown error that reading again cannot change: passed straight through. */
  isFinal?(err: unknown): boolean
}

/**
 * `read()` again until every round `roundsOf` reports for it is at or past
 * `minRound`. A read that throws is tried again too, unless `isFinal` says
 * reading again cannot help. Gives up with a ReadBehindError.
 */
export async function readAtOrAfter<T>(
  read: () => Promise<T>,
  roundsOf: (value: T) => readonly bigint[],
  minRound: bigint,
  pause: (ms: number) => Promise<void>,
  options: ReadAtOrAfterOptions = {},
): Promise<T> {
  let lastError: unknown
  for (let retry = 0; ; retry++) {
    try {
      const value = await read()
      if (roundsOf(value).every((round) => round >= minRound)) return value
    } catch (err) {
      if (options.isFinal?.(err)) throw err
      lastError = err
    }
    if (retry >= READ_AT_OR_AFTER_RETRIES) throw new ReadBehindError(minRound, lastError)
    await pause(READ_AT_OR_AFTER_PAUSE_MS)
  }
}
