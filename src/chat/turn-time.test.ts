import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatDuration,
  formatTurnAge,
  formatTurnTimestamp,
  turnDurationMs,
  useTurnClock,
} from './turn-time'

// Local-time constructors keep these independent of the runner's timezone.
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  new Date(y, mo - 1, d, h, mi, s)

describe('formatTurnAge', () => {
  const now = at(2026, 10, 8, 15, 0)

  it.each([
    [at(2026, 10, 8, 15, 0), 'just now'],
    [at(2026, 10, 8, 14, 59, 1), 'just now'],
    [at(2026, 10, 8, 14, 59, 0), '1 min ago'],
    [at(2026, 10, 8, 14, 0, 1), '59 min ago'],
    [at(2026, 10, 8, 14, 0, 0), '1 hr ago'],
    [at(2026, 10, 7, 15, 0, 1), '23 hr ago'],
    [at(2026, 10, 7, 15, 0, 0), 'Yesterday'],
    [at(2026, 10, 6, 23, 59), '2 days ago'],
    [at(2026, 10, 2, 9, 0), '6 days ago'],
    [at(2026, 10, 1, 9, 0), 'Oct 1'],
    [at(2025, 12, 31, 9, 0), 'Dec 31, 2025'],
  ])('%s → %s', (when, expected) => {
    expect(formatTurnAge(when, now, 'en-US')).toBe(expected)
  })

  it('counts hours before calendar days: late last night is still an age in hours', () => {
    expect(formatTurnAge(at(2026, 10, 7, 23, 0), at(2026, 10, 8, 1, 30), 'en-US')).toBe('2 hr ago')
  })

  it('crosses a year boundary as yesterday, not last year', () => {
    expect(formatTurnAge(at(2025, 12, 31, 8, 0), at(2026, 1, 1, 9, 0), 'en-US')).toBe('Yesterday')
  })

  it('gives a time from a clock running ahead its date, and tolerates a minute of skew', () => {
    expect(formatTurnAge(at(2026, 10, 8, 15, 0, 30), now, 'en-US')).toBe('just now')
    expect(formatTurnAge(at(2026, 10, 9, 9, 0), now, 'en-US')).toBe('Oct 9')
  })
})

describe('formatTurnTimestamp', () => {
  it('spells out the full moment the age stands in for', () => {
    expect(formatTurnTimestamp(at(2026, 10, 8, 8, 39), 'en-US')).toBe('Oct 8, 2026, 8:39 AM')
  })
})

describe('useTurnClock', () => {
  afterEach(() => vi.useRealTimers())

  it('advances every footer from one shared 30s tick and stops when none is left', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-08T15:00:00.000Z'))
    const a = renderHook(() => useTurnClock())
    const b = renderHook(() => useTurnClock())
    const first = a.result.current
    expect(b.result.current).toBe(first)
    expect(vi.getTimerCount()).toBe(1)
    act(() => vi.advanceTimersByTime(30_000))
    expect(a.result.current).toBe(first + 30_000)
    expect(b.result.current).toBe(a.result.current)
    a.unmount()
    b.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('formatDuration', () => {
  it.each([
    [0, '<1s'],
    [999, '<1s'],
    [1000, '1s'],
    [6_400, '6s'],
    [59_999, '59s'],
    [60_000, '1m 0s'],
    [64_000, '1m 4s'],
    [3_599_999, '59m 59s'],
    [3_600_000, '1h 0m'],
    [3_720_000, '1h 2m'],
  ])('%i ms → %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected)
  })
})

describe('turnDurationMs', () => {
  it('measures from the seat to the end', () => {
    expect(turnDurationMs('2026-10-07T14:40:00.000Z', '2026-10-07T14:41:04.000Z')).toBe(64_000)
  })

  it('is null without a finish time', () => {
    expect(turnDurationMs('2026-10-07T14:40:00.000Z', undefined)).toBeNull()
  })

  it('is null when the end precedes the start or a stamp is unreadable', () => {
    expect(turnDurationMs('2026-10-07T14:41:00.000Z', '2026-10-07T14:40:00.000Z')).toBeNull()
    expect(turnDurationMs('not a date', '2026-10-07T14:40:00.000Z')).toBeNull()
  })

  it('allows a zero-length turn', () => {
    expect(turnDurationMs('2026-10-07T14:40:00.000Z', '2026-10-07T14:40:00.000Z')).toBe(0)
  })
})
