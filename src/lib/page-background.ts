// Whether a turn's connection broke because the page was in the background.
//
// A phone suspends a backgrounded browser within seconds and closes its
// sockets. The page learns of it only when it runs again, so the failure
// arrives just after the return, not during the absence. No web API keeps the
// stream alive through that, and the protocol has no way to pick a reply back
// up, so all the app can do is say what happened.

/**
 * How long after the page comes back a break still counts as the absence's.
 * The dead socket is reported in the first tasks after the page resumes; a
 * break later than this is the network's own and gets the ordinary copy.
 */
export const BACKGROUND_GRACE_MS = 5_000

let hiddenAt: number | null = null
let shownAt: number | null = null

function onVisibilityChange(): void {
  if (document.visibilityState === 'hidden') hiddenAt = Date.now()
  else shownAt = Date.now()
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', onVisibilityChange)
}

/**
 * True when a failure at `now`, in a turn begun at `turnStartedAt`, happened
 * while the page was hidden or within the grace after it came back from an
 * absence that turn sat through.
 */
export function brokeInBackground(turnStartedAt: number, now: number = Date.now()): boolean {
  if (typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden') return true
  if (hiddenAt === null) return false
  // A resumed page can run the failed read before its visibilitychange event,
  // so the page is visible with no return on record yet: it came back now.
  // Only for a turn that was running when the page left; a later turn seeing
  // the same gap means the event was lost, and the absence is not its own.
  if (shownAt === null || shownAt < hiddenAt) {
    if (hiddenAt < turnStartedAt) return false
    shownAt = now
  }
  // An absence that ended before the turn began is not this turn's.
  return shownAt >= turnStartedAt && now - shownAt <= BACKGROUND_GRACE_MS
}

export function __resetPageBackgroundForTests(): void {
  hiddenAt = null
  shownAt = null
}
