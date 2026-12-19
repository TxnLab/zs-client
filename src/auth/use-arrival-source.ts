import { useCallback, useState } from 'react'

import { isCoarsePointer } from '@/lib/is-coarse-pointer'
import { isLikelyStandaloneBrowser } from '@/lib/is-likely-standalone-browser'
import { clearArrivalSource, readArrivalSource, type ArrivalSource } from '@/lib/arrival-source'

/**
 * Owns the tagged-arrival stash for a route.
 *
 * Lifted out of InAppBrowserNotice because two surfaces now depend on the same
 * answer: the band compacts when a failure tile is showing, and the tile drops
 * its sentence while the band is showing. Two components reading sessionStorage
 * independently would be two sources of truth for one fact — and dismissing the
 * band has to restore the tile's sentence, which it cannot do from inside the
 * band.
 *
 * `readArrivalSource` is a lazy initializer, not an effect: the stash is written
 * before the router is built, so the value must be in the FIRST render. Read it
 * in an effect and /login paints the card without the band, then shoves the
 * buttons down a frame later.
 *
 * The pointer is a plain render-time read with no MQL subscription, per the note
 * on the render-time consumer in is-coarse-pointer.ts. Desktop arrivals from the
 * same link get nothing: their browser is fine.
 *
 * The standalone-browser read beside it is a SUPPRESSOR, never a trigger. The
 * tag stays the only thing that can produce the notice; it proves a link we
 * posted was opened in THIS tab, which is not the same as the tab being a
 * WebView — paste a tagged link into Safari and the band would tell a user whose
 * passkeys work to go find a ⋮ menu that is not there. A misfire the other way
 * hides the band from a real WebView user, who is still caught after the failure
 * by the reactive steer.
 */
export function useArrivalSource(): {
  source: ArrivalSource | null
  dismiss: () => void
} {
  const [stashed, setStashed] = useState(readArrivalSource)

  const dismiss = useCallback(() => {
    // Cleared, not merely hidden: a remount re-reads the stash. Deliberately not
    // persisted beyond the tab — inside a WebView the problem is still there
    // next visit, so the user should see it again.
    clearArrivalSource()
    setStashed(null)
  }, [])

  const visible = isCoarsePointer() && !isLikelyStandaloneBrowser()

  return { source: visible ? stashed : null, dismiss }
}
