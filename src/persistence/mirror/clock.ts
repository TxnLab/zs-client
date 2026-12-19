// Hybrid logical clock for mirror stamps.
//
// A plain wall clock is not usable as the merge key across devices. Two
// failure modes, both real on consumer machines:
//
//   - One device's clock runs minutes fast. Every stamp it mints beats every
//     stamp from every peer, forever, so the slow device's edits are
//     permanently invisible rather than merely losing a race.
//   - A clock steps backwards (NTP correction, a VM resuming, a user fixing
//     their timezone). Records written after the step compare as older than
//     records written before it, so a device can silently fail to publish
//     over its own earlier copy.
//
// The HLC fixes both by never letting the logical time go backwards and by
// carrying observed peer time forward: a stamp is `max(wall, everything
// observed so far)`, with a counter breaking ties within the same
// millisecond. A fast device still wins concurrent races, but a slow one's
// next write is stamped above what it just saw, so it is never swallowed.
//
// The encoding is `<ms>.<counter>.<deviceId>` with fixed-width zero-padded
// numbers, which makes a plain lexicographic string compare the total order —
// no parsing on the hot path, and the deviceId tail gives a deterministic,
// identical tie-break on every device.

import type { Stamp } from './types.ts'

// Wide enough for wall-clock milliseconds well past any plausible lifetime of
// this format, and fixed so lexicographic order matches numeric order.
const MS_WIDTH = 15
const COUNTER_WIDTH = 6
const MAX_COUNTER = 10 ** COUNTER_WIDTH - 1

export interface HlcState {
  ms: number
  counter: number
}

export const HLC_ZERO: HlcState = { ms: 0, counter: 0 }

export function formatStamp(state: HlcState, deviceId: string): Stamp {
  const ms = String(state.ms).padStart(MS_WIDTH, '0')
  const counter = String(state.counter).padStart(COUNTER_WIDTH, '0')
  return `${ms}.${counter}.${deviceId}`
}

export interface ParsedStamp extends HlcState {
  deviceId: string
}

export function parseStamp(stamp: string): ParsedStamp | null {
  // deviceId is hex and never contains '.', but split with a limit anyway so
  // a malformed tail can't silently reinterpret the numeric parts.
  const first = stamp.indexOf('.')
  if (first < 0) return null
  const second = stamp.indexOf('.', first + 1)
  if (second < 0) return null
  const msPart = stamp.slice(0, first)
  const counterPart = stamp.slice(first + 1, second)
  const deviceId = stamp.slice(second + 1)
  if (msPart.length !== MS_WIDTH || counterPart.length !== COUNTER_WIDTH) return null
  if (!/^\d+$/.test(msPart) || !/^\d+$/.test(counterPart)) return null
  if (deviceId.length === 0) return null
  return { ms: Number(msPart), counter: Number(counterPart), deviceId }
}

/**
 * Total order over stamps. Fixed-width encoding means the byte comparison is
 * already correct for (ms, counter), and the deviceId tail resolves an exact
 * tie the same way on every device — which is what lets two machines compute
 * an identical merge result without talking to each other.
 */
export function compareStamps(a: Stamp, b: Stamp): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function maxStamp(a: Stamp, b: Stamp): Stamp {
  return compareStamps(a, b) >= 0 ? a : b
}

/**
 * Mint the next local stamp. `wallMs` is passed in rather than read from
 * `Date.now()` so this stays pure and testable — a clock that jumps is a
 * case we must be able to write a test for, not hope about.
 */
export function tick(state: HlcState, wallMs: number): HlcState {
  // Never regress: a backwards wall clock keeps the logical time and just
  // advances the counter, so ordering within this device stays monotonic.
  if (wallMs > state.ms) return { ms: wallMs, counter: 0 }
  if (state.counter >= MAX_COUNTER) {
    // Astronomically unlikely (a million writes inside one millisecond), but
    // rolling the counter would break monotonicity, so borrow a millisecond
    // from the future instead.
    return { ms: state.ms + 1, counter: 0 }
  }
  return { ms: state.ms, counter: state.counter + 1 }
}

/**
 * Fold an observed remote stamp into the local clock so the next local write
 * is ordered strictly after everything this device has seen. Without this a
 * device with a slow clock would keep minting stamps below its peers' and
 * never manage to publish over them.
 */
export function observe(state: HlcState, remote: Stamp): HlcState {
  const parsed = parseStamp(remote)
  if (!parsed) return state
  if (parsed.ms > state.ms) return { ms: parsed.ms, counter: parsed.counter }
  if (parsed.ms === state.ms && parsed.counter > state.counter) {
    return { ms: state.ms, counter: parsed.counter }
  }
  return state
}

export function observeAll(state: HlcState, remotes: Iterable<Stamp>): HlcState {
  let next = state
  for (const r of remotes) next = observe(next, r)
  return next
}
