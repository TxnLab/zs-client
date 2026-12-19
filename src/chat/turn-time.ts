import { useSyncExternalStore } from 'react'

// Footer facts for an assistant turn: when it finished, read as an age.

const MINUTE = 60_000
const HOUR = 60 * MINUTE

function startOfLocalDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

// "just now", "5 min ago", "2 hr ago", "Yesterday", "3 days ago", then the date
// ("Sep 17", plus the year once it isn't this one) from a week back, where an
// age stops meaning much. Calendar days are counted between local midnights and
// rounded, so a DST day of 23 or 25 hours still counts as one. A time ahead of
// `now` by more than a minute (another device's clock) gets its date rather
// than an age it can't have. `locale` exists for tests; the app passes none and
// gets the user's.
export function formatTurnAge(at: Date, now: Date, locale?: string): string {
  const ms = now.getTime() - at.getTime()
  if (ms < -MINUTE) return formatDate(at, now, locale)
  if (ms < MINUTE) return 'just now'
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`
  if (ms < 24 * HOUR) return `${Math.floor(ms / HOUR)} hr ago`
  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(at)) / 86_400_000)
  if (days <= 1) return 'Yesterday'
  if (days < 7) return `${days} days ago`
  return formatDate(at, now, locale)
}

function formatDate(at: Date, now: Date, locale?: string): string {
  return at.toLocaleDateString(
    locale,
    at.getFullYear() === now.getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' },
  )
}

// The full stamp the age stands in for, on hover: "Oct 8, 2026, 8:39 AM".
export function formatTurnTimestamp(at: Date, locale?: string): string {
  return at.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

// "6s", "1m 4s", "1h 2m". Under a second reads "<1s": a cached reply can finish
// that fast, and "0s" looks like nothing happened.
export function formatDuration(ms: number): string {
  if (ms < 1000) return '<1s'
  const total = Math.floor(ms / 1000)
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m ${total % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

// Milliseconds from a turn's seat to its end, or null when either stamp is
// missing or the order is impossible (a hand-edited or corrupt record).
export function turnDurationMs(createdAt: string, finishedAt: string | undefined): number | null {
  if (finishedAt === undefined) return null
  const ms = Date.parse(finishedAt) - Date.parse(createdAt)
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

// One clock for every footer age on screen, rather than a timer per turn: a
// long thread would otherwise run dozens of intervals to say the same thing.
// It ticks every 30s while anything subscribes, so "just now" turns into
// "1 min ago" on time, and stops when the last footer unmounts.
const TICK_MS = 30_000
const listeners = new Set<() => void>()
let tickTimer: ReturnType<typeof setInterval> | null = null
let snapshot = Date.now()

function subscribeClock(listener: () => void): () => void {
  listeners.add(listener)
  if (tickTimer === null) {
    snapshot = Date.now()
    tickTimer = setInterval(() => {
      snapshot = Date.now()
      for (const l of listeners) l()
    }, TICK_MS)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && tickTimer !== null) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }
}

function getClockSnapshot(): number {
  // While idle, catch up a stale value so a footer mounting long after the
  // last tick doesn't age from an old instant — either way, since the system
  // clock can be set back. Only when stale: React reads the snapshot more than
  // once per render and needs it stable between reads.
  if (tickTimer === null && Math.abs(Date.now() - snapshot) >= TICK_MS) snapshot = Date.now()
  return snapshot
}

export function useTurnClock(): number {
  return useSyncExternalStore(subscribeClock, getClockSnapshot, getClockSnapshot)
}
