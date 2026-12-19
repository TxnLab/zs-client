import { type ArrivalSource } from '@/lib/arrival-source'
import { PasskeyTile } from './passkey-tile'

// How each recognised source names itself in the copy. Separate from the
// allowlist so adding `discord` is a label plus a token, not a new sentence.
const SOURCE_LABEL: Record<ArrivalSource, string> = {
  x: 'X',
}

/**
 * The proactive half of the in-app-browser steer: shown on /login BEFORE any
 * passkey ceremony, to an arrival we tagged ourselves.
 *
 * Assertive where webauthn.ts's reactive steer has to hedge, and that is the
 * whole point of the tag — this knows the user came from a link we posted, so
 * it can state that X's browser cannot do this instead of naming an ambiguity.
 * The tag is still the only thing that produces it; useArrivalSource() reads the
 * user agent alongside the pointer, but only ever to WITHHOLD the band from a
 * real browser where the ⋮ menu it names does not exist.
 *
 * It never gates: the reactive steer still fires for untagged arrivals, and for
 * anyone who dismisses this and taps anyway.
 *
 * Presentational — the route owns the stash via useArrivalSource(), because the
 * failure tile below has to know whether this is on screen.
 */
export function InAppBrowserNotice({
  source,
  compact = false,
  onDismiss,
}: {
  source: ArrivalSource
  /** A failure tile is showing: give up the Copy link, keep the remedy. */
  compact?: boolean
  onDismiss: () => void
}) {
  const label = SOURCE_LABEL[source]
  return (
    <PasskeyTile
      register="notice"
      compact={compact}
      onDismiss={onDismiss}
      // The compact band gives up its Copy link to the tile below it, so the
      // action is only ever offered at full density.
      action={compact ? undefined : 'copy-link'}
      sentence={
        compact
          ? `${label}’s browser can’t use passkeys. Tap ⋮ → Open in browser.`
          : `Opened from ${label}? Passkeys don’t work in ${label}’s built-in browser. ` +
            'Tap ⋮ → Open in browser, then sign in here.'
      }
    />
  )
}
