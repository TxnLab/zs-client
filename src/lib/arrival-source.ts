// The source tag on links ZeroSignal posts, read once on arrival and stashed
// per-tab so `/login` can tell an in-app-browser visitor what their browser
// cannot do — before they tap anything.
//
// The tag rides the FRAGMENT (`#src=x`) so it never reaches the server and
// there is nothing to log; `?src=x` is read as a fallback only, because t.co's
// handling of fragments is unverified. Nothing here is measured, sent or
// counted: the value goes to sessionStorage and nowhere else, and the URL is
// stripped so it cannot propagate through "Open in browser", Copy link or
// share. That strip is the mechanism, not tidiness — leave the tag in the
// address and the notice follows the user into the real browser they were just
// told to open.

// A literal tuple rather than a Set: it gives `ArrivalSource` its union type,
// so the predicate below narrows without a cast and `discord` is a one-token
// addition.
const ARRIVAL_SOURCES = ['x'] as const

export type ArrivalSource = (typeof ARRIVAL_SOURCES)[number]

const STASH_KEY = 'hayai:arrival-src'

/** The URL key, in both the fragment and the query string. */
const TAG_KEY = 'src'

function isArrivalSource(value: string): value is ArrivalSource {
  return (ARRIVAL_SOURCES as readonly string[]).includes(value)
}

/**
 * Split a `&`-joined parameter body (a fragment or a query string, minus its
 * leading marker) into its raw segments.
 *
 * Both are treated as OPAQUE — neither is ever round-tripped through
 * `URLSearchParams`. /sync's connection deep link deliberately carries a raw
 * colon (`#c=zsmirror1:…`, see connection-string.ts) that re-serializing would
 * percent-encode into the `%253A` double-escape that comment exists to
 * prevent, and a query string round-trips `a b` into `a+b` and `/` into `%2F`
 * just as destructively. A plain anchor (`#how-it-works`) has no `=`, so it
 * yields one segment with no key match and is left byte-identical.
 */
function segmentsOf(body: string): string[] {
  return body === '' ? [] : body.split('&')
}

function segmentKey(segment: string): string {
  const eq = segment.indexOf('=')
  return eq === -1 ? segment : segment.slice(0, eq)
}

function segmentValue(segment: string): string | null {
  const eq = segment.indexOf('=')
  if (eq === -1) return null
  try {
    return decodeURIComponent(segment.slice(eq + 1))
  } catch {
    // A malformed escape (`%zz`) throws. Nothing on the allowlist can be
    // spelled that way, so answer "not ours" — the caller still strips it.
    return null
  }
}

/** The tag as it appears in the address, fragment winning over query. */
function tagFromLocation(search: string, hash: string): string | null {
  for (const segment of segmentsOf(stripMarker(hash, '#'))) {
    if (segmentKey(segment) === TAG_KEY) return segmentValue(segment)
  }
  return new URLSearchParams(search).get(TAG_KEY)
}

function stripMarker(value: string, marker: string): string {
  return value.startsWith(marker) ? value.slice(1) : value
}

/**
 * The body with every `src` segment removed, or null when there was none — the
 * caller then leaves that part of the address untouched rather than rewriting
 * a URL we have no business touching.
 *
 * The emptiness test is on the JOINED result, not the segment count: a
 * trailing separator (`src=x&`) leaves an empty segment behind, and counting
 * segments would emit a bare `#`, which parseHref reads as hash '#' rather
 * than ''.
 */
function withoutTag(body: string): string | null {
  const parts = segmentsOf(body)
  if (!parts.some((segment) => segmentKey(segment) === TAG_KEY)) return null
  return parts.filter((segment) => segmentKey(segment) !== TAG_KEY).join('&')
}

/** The address with every `src` removed, or null when there was nothing to strip. */
function strippedUrl(pathname: string, search: string, hash: string): string | null {
  const nextSearchBody = withoutTag(stripMarker(search, '?'))
  const nextHashBody = withoutTag(stripMarker(hash, '#'))
  if (nextSearchBody === null && nextHashBody === null) return null

  const nextSearch =
    nextSearchBody === null ? search : nextSearchBody === '' ? '' : `?${nextSearchBody}`
  const nextHash = nextHashBody === null ? hash : nextHashBody === '' ? '' : `#${nextHashBody}`
  return `${pathname}${nextSearch}${nextHash}`
}

/**
 * Read the tag off the address, stash a recognised value, and strip it.
 *
 * Called once from `getRouter()` (src/router.tsx) — deliberately NOT from a
 * React effect. It has to run before anything else reads `window.location`:
 * the router's history wrapper patches `replaceState` to notify subscribers
 * and throttles its own writes through a microtask that can re-write a
 * pre-strip href. Running before `createTanStackRouter` exists removes that
 * rather than racing it.
 *
 * Idempotent, and strictly additive: a second call finds a stripped URL and
 * does nothing, and a call with no tag never clears an existing stash. That is
 * what makes it safe under HydrationGate's unmount/remount and what keeps a
 * dismissal dismissed.
 */
export function captureArrivalSource(): void {
  if (typeof window === 'undefined') return

  const { pathname, search, hash } = window.location
  const raw = tagFromLocation(search, hash)

  if (raw !== null && isArrivalSource(raw)) {
    try {
      sessionStorage.setItem(STASH_KEY, raw)
    } catch {
      // sessionStorage can throw outright in a WebView or a locked-down
      // private mode. The notice is then simply never shown; a throw here must
      // not take the app shell down with it.
    }
  }

  // Strip whether or not the value was recognised: an unrecognised `?src=…`
  // has no meaning to us, and leaving it in place would let it ride through
  // every share of this URL forever.
  const url = strippedUrl(pathname, search, hash)
  if (url === null) return
  // Pass the existing state through rather than hardcoding null: this runs
  // before createBrowserHistory seeds its own key, so the state here is
  // normally null already — but clobbering one we did not set is how a caller
  // that runs later would reset __TSR_index and the router's pop-delta
  // arithmetic (parseHref mints a fresh index-0 entry for a falsy state).
  // replaceState, never pushState: no history entry may hold the tag.
  window.history.replaceState(window.history.state, '', url)
}

/** The stashed source for this tab, if it is one we recognise. */
export function readArrivalSource(): ArrivalSource | null {
  if (typeof window === 'undefined') return null
  try {
    const stashed = sessionStorage.getItem(STASH_KEY)
    return stashed !== null && isArrivalSource(stashed) ? stashed : null
  } catch {
    return null
  }
}

/** Drop the stash: on dismissal, and between tests. */
export function clearArrivalSource(): void {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.removeItem(STASH_KEY)
  } catch {
    // As above — a storage that throws just means the notice stays up for this
    // page view.
  }
}
