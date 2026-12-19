import {
  connectionStringFromFragment,
  decodeConnectionString,
  type ConnectionStringResult,
} from '../persistence/mirror/backends/s3/connection-string'

// Reading the scanned link out of the address, exactly once per page load.
//
// Its own module so the route and the wizard can both reach it without
// importing each other — the wizard needs to drop the captured credential when
// the user moves on, and the route needs to capture it in the first place.

export type LinkResult = ConnectionStringResult | { ok: false; reason: 'no-link' }

// Remembered at module level, not in component state, because the `/sync` route
// gets remounted on exactly the path it exists for. `HydrationGate`
// (state/provider.tsx) unmounts the whole outlet in the window between
// `publicKey` landing and the content codec being derived, then mounts it
// again — so pressing "Sign in with passkey" there, or arriving with a warm
// session that settles, remounts the page after its first mount has already
// stripped the fragment. Read from the address again, there is nothing there,
// and a good link was reported as "not a connection string". The window only
// opens on an authenticated session, which is why a private window (no session)
// never showed it.
//
// The trade: the decoded credential now lives as long as the document rather
// than the component, so it is dropped explicitly when the user moves on after
// connecting. Do not move it back into component state — that is the bug above.
let takenFromAddress: LinkResult | undefined

export function takeLinkFromAddress(): LinkResult {
  const hash = window.location.hash
  if (hash) {
    // Strip BEFORE validating, with `replaceState` rather than `pushState`, so
    // no history entry ever holds the credential.
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    const raw = connectionStringFromFragment(hash)
    takenFromAddress =
      raw === null ? { ok: false, reason: 'not-a-connection-string' } : decodeConnectionString(raw)
    return takenFromAddress
  }
  return takenFromAddress ?? { ok: false, reason: 'no-link' }
}

/** Drop the captured link: on leaving after a connect, and between tests. */
export function forgetLinkFromAddress(): void {
  takenFromAddress = undefined
}
