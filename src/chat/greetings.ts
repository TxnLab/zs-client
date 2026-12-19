/**
 * Greeting shown above the empty-state composer. Each entry is either
 * time-agnostic (no `hours`, always eligible) or scoped to a half-open hour
 * range `[start, end)`. Punctuation is baked into the text so questions and
 * statements both read correctly (no appended period turning "Still up?" into
 * "Still up?."). Ranges may overlap — e.g. "You're up early." (5–8) sits inside
 * "Good morning." (5–12) — so a given hour can surface more than one timed line.
 *
 * Flags:
 * - `personalize` — when the user has set a display name, insert ", {name}"
 *   before the trailing punctuation (only the lines hand-picked for it).
 * - `requiresHistory` — only eligible once the user has prior conversations
 *   (so a brand-new user never sees "Welcome back.").
 * - `returningBoost` — weighted heavier when the last activity is >24h old.
 */
interface Greeting {
  text: string
  hours?: [start: number, end: number]
  personalize?: boolean
  requiresHistory?: boolean
  returningBoost?: boolean
}

const GREETINGS: readonly Greeting[] = [
  // Time-agnostic.
  { text: "What's on your mind?" },
  { text: 'Where should we start?' },
  { text: 'Speak freely.' },
  { text: 'Welcome back.', personalize: true, requiresHistory: true, returningBoost: true },
  { text: 'Ready when you are.' },
  { text: 'A private place to think.' },
  { text: 'What are you working on?' },
  // Time-specific.
  { text: "You're up early.", hours: [5, 8] },
  { text: 'Good morning.', hours: [5, 12], personalize: true },
  { text: 'Good afternoon.', hours: [12, 17], personalize: true },
  { text: 'Good evening.', hours: [17, 21], personalize: true },
  { text: 'Working late?', hours: [21, 24] },
  { text: 'Burning the midnight oil?', hours: [0, 5] },
  { text: 'Still up?', hours: [0, 5] },
  { text: 'Late-night thoughts?', hours: [0, 5] },
]

/**
 * Share of picks that favor a time-appropriate greeting when one exists. Kept
 * low so the result is variety-forward — at a single-match hour the timed line
 * is still the most-likely single greeting, but most refreshes show one of the
 * agnostic lines. Tune as the timed/agnostic mix grows.
 */
const GREETING_TIME_BIAS = 0.25

/** How much heavier a `returningBoost` line weighs after a >24h absence. */
const GREETING_RETURNING_WEIGHT = 4

/** Absence (since last activity) that flips a returning user into the boost. */
export const RETURNING_AFTER_MS = 24 * 60 * 60 * 1000

export interface GreetingContext {
  /** Local hour 0–23. */
  hour: number
  /** Trimmed display name, or '' when unset. */
  name: string
  /** Whether the user has any prior conversations. */
  hasHistory: boolean
  /** Whether the last activity is older than RETURNING_AFTER_MS. */
  isReturning: boolean
  /** True only on a freshly-created account's first session (the onboarding
   * welcome latch) — forces the dedicated welcome greeting below. */
  isFirstRun: boolean
}

/**
 * Shown deterministically on a brand-new account's first run, instead of a
 * random line — a calm, on-brand first impression to pair with the one-time
 * welcome modal. It's the brand line (also in the rotation, so returning users
 * still see it occasionally); swap here for a welcome unique to first-timers.
 */
export const FIRST_RUN_GREETING = 'A private place to think.'

/** Insert ", {name}" before any trailing .?! so questions read correctly. */
function personalizeGreeting(text: string, name: string): string {
  if (!name) return text
  const m = /^(.*?)([.?!]+)$/.exec(text)
  return m ? `${m[1]}, ${name}${m[2]}` : `${text}, ${name}`
}

function isEligible(g: Greeting, ctx: GreetingContext): boolean {
  if (g.hours && !(ctx.hour >= g.hours[0] && ctx.hour < g.hours[1])) return false
  if (g.requiresHistory && !ctx.hasHistory) return false
  return true
}

function weightFor(g: Greeting, ctx: GreetingContext): number {
  return g.returningBoost && ctx.isReturning ? GREETING_RETURNING_WEIGHT : 1
}

/** Weighted-random sample from a non-empty pool, rendered with personalization. */
function sampleGreeting(pool: Greeting[], ctx: GreetingContext): string {
  const total = pool.reduce((sum, g) => sum + weightFor(g, ctx), 0)
  let r = Math.random() * total
  let chosen = pool[pool.length - 1]
  for (const g of pool) {
    r -= weightFor(g, ctx)
    if (r < 0) {
      chosen = g
      break
    }
  }
  return personalizeGreeting(chosen.text, chosen.personalize ? ctx.name : '')
}

/**
 * Pick a greeting, with a soft lean toward the time of day: when any timed line
 * matches the current hour, choose from that pool ~25% of the time and the
 * agnostic pool otherwise (and always fall back to agnostic when nothing
 * matches). The chosen pool is then sampled by weight (so the returning-user
 * "Welcome back." can lean heavier after a long absence).
 */
export function pickGreeting(ctx: GreetingContext): string {
  if (ctx.isFirstRun) return FIRST_RUN_GREETING
  const eligible = GREETINGS.filter((g) => isEligible(g, ctx))
  const timed = eligible.filter((g) => g.hours !== undefined)
  const agnostic = eligible.filter((g) => g.hours === undefined)
  const pool = timed.length > 0 && Math.random() < GREETING_TIME_BIAS ? timed : agnostic
  return sampleGreeting(pool, ctx)
}
