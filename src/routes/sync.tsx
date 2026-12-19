import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'

import { encodeConnectionString } from '../persistence/mirror/backends/s3/connection-string'
import { SyncShell } from '../sync/sync-shell'
import { SyncWizard, type SyncEntry } from '../sync/sync-wizard'
import { takeLinkFromAddress, type LinkResult } from '../sync/link-capture'

// `/sync` — the one URL that means "set up syncing", for both the device
// starting from nothing and the device joining one that already syncs.
//
// The wizard itself is shared with the dialog opened from Settings → Storage;
// what lives here is only what the ROUTE knows and the dialog cannot: a link in
// the address, and a `?step=` in the query.
//
// A device that is already syncing shows a QR of
// `https://<origin>/sync#c=<connection string>`; the other device's own camera
// opens it here. The credential rides the URL **fragment**, which browsers
// never put in a request line or a referrer — so it reaches this device without
// transiting any server on the way. The fragment is stripped from the address
// bar and history BEFORE anything else happens with it, so a back button or a
// shared screenshot of the URL bar carries nothing.
//
// Deliberately NOT under `/chat`, and this is the reason the route exists at
// all rather than the settings dialog being the only way in: `/chat` bounces a
// visitor with no session to `/`, and a device scanning this QR is by
// definition one that has never signed in here. The redirect would drop the
// fragment on the way out — the credential would be gone before anything could
// read it. Auth is handled in place instead, exactly as `/cli` handles it, and
// nothing navigates away from this URL until the bucket is connected.

/** The steps a link may reopen the wizard on. Anything else falls to the start. */
const ENTRY_STEPS = ['done', 'keys', 'console'] as const
type EntryStep = (typeof ENTRY_STEPS)[number]

export const Route = createFileRoute('/sync')({
  component: SyncPage,
  validateSearch: (search: Record<string, unknown>): { step?: EntryStep } => {
    const step = search.step
    return typeof step === 'string' && (ENTRY_STEPS as readonly string[]).includes(step)
      ? { step: step as EntryStep }
      : {}
  },
  head: () => ({ meta: [{ title: 'ZeroSignal — Set up syncing' }] }),
})

// Re-exported so the capture's lifetime stays addressable from where it is
// tested and from the route that owns the URL it reads.
export { forgetLinkFromAddress } from '../sync/link-capture'

/**
 * Where the wizard opens.
 *
 * A link in the address always wins: someone arriving with one came from a QR
 * and has no interest in the lane choice, whether or not it turned out to be
 * readable. Arriving with NOTHING is not an error in this design — it is the
 * ordinary first visit, and it opens on the choice.
 *
 * `?step=done` is mapped here but not *authorised* here: whether a bucket is
 * actually connected is checked live in `SyncWizard`, because the engine
 * installs asynchronously (a device-id lookup and an IndexedDB read) and at
 * this point a real connection still reads as none. Deciding it here would
 * freeze that answer, so a bookmark to `?step=done` on a connected device would
 * drop to the lane choice and stay there.
 */
function entryFor(link: LinkResult, step: EntryStep | undefined): SyncEntry {
  // Re-encoded rather than held alongside the decode: the codec is
  // deterministic, and the decode has already dropped everything the format
  // does not transport — so this is the string the sender meant, not the one
  // that happened to arrive.
  if (link.ok) {
    return {
      lane: 'device2',
      step: 'paste',
      scannedString: encodeConnectionString(link.config, link.providerId),
    }
  }
  if (link.reason !== 'no-link') {
    return { lane: 'device2', step: 'paste', scannedFailure: link }
  }
  if (step === 'done') return { lane: 'bucket', step: 'done' }
  // Both describe a connection that already exists, so both open the repair
  // lane that matches — the same two beats the Storage card's Fix opens.
  if (step === 'keys') return { lane: 'repair-keys', step: 'keys', seedFromStored: true }
  if (step === 'console') return { lane: 'repair-cors', step: 'cors', seedFromStored: true }
  return { lane: null, step: 'choose' }
}

function SyncPage() {
  // `undefined` while the fragment has not been read yet, so the first paint
  // does not claim there was nothing there.
  const [link, setLink] = useState<LinkResult | undefined>(undefined)
  const { step: searchStep } = Route.useSearch()

  useEffect(() => {
    if (typeof window === 'undefined') return
    setLink(takeLinkFromAddress())
  }, [])

  // Memoised because it re-encodes the whole configuration to base64, and only
  // the paste field's initial value consumes the result.
  const entry = useMemo(
    () => (link === undefined ? null : entryFor(link, searchStep)),
    [link, searchStep],
  )

  if (entry === null) {
    return (
      <SyncShell lane={null} step="choose">
        <p className="text-sm text-muted-foreground">Reading the link…</p>
      </SyncShell>
    )
  }

  // The wizard mounts only once the entry is settled. `useSyncFlow` reads its
  // opening lane and step as initial state, so a component that mounted before
  // the fragment had been read would lock itself onto the lane choice and stay
  // there — with a perfectly good scanned link sitting unused beside it.
  return <SyncWizard entry={entry} container="page" />
}
