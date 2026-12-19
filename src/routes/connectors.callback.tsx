import { createFileRoute, notFound } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { deliverOAuthCallback } from '../connectors/oauth-callback'
import { connectorsEnabled } from '../lib/build-target'

// `/connectors/callback`: the OAuth redirect target, loaded inside the popup
// the connect flow opened (Settings → Connectors, and the /dev probe). Every
// vendor gets it through dynamic client registration, so it needs no
// allowlisting at the vendor; zerosignal.ai needs `/connectors/*` on its
// app-prefix list.
//
// The path is CONNECTOR_CALLBACK_PATH (oauth-callback.ts), spelled out because
// the route generator reads the literal; a test pins that they agree.
//
// Its only job is to hand the authorization response to the opener. It has
// no parent route, so it renders without the app shell and needs no session:
// the popup may boot signed out.

export const Route = createFileRoute('/connectors/callback')({
  beforeLoad: () => {
    if (!connectorsEnabled()) throw notFound()
  },
  component: ConnectorsCallbackPage,
})

// Captured once per page load, at module level. On a signed-in profile the
// HydrationGate unmounts and remounts the outlet while the codec derives, so a
// component that read the query on mount would read it twice — and the second
// time after we have already stripped it. (The same trap that broke `/sync`'s
// fragment capture.)
let delivered: { openerPresent: boolean; hadCode: boolean } | null = null

function deliverOnce(): { openerPresent: boolean; hadCode: boolean } {
  if (delivered) return delivered
  const query = window.location.search
  // The code is single-use and PKCE-bound, but it still should not sit in the
  // address bar or in this entry of the popup's history.
  window.history.replaceState(null, '', window.location.pathname)
  const { openerPresent } = deliverOAuthCallback(query)
  delivered = { openerPresent, hadCode: new URLSearchParams(query).has('code') }
  return delivered
}

function ConnectorsCallbackPage() {
  const [result, setResult] = useState<{ openerPresent: boolean; hadCode: boolean } | null>(null)

  useEffect(() => {
    setResult(deliverOnce())
    // Close only when the opener can be seen to exist; a severed popup stays
    // open, and its copy tells the user they can close it.
    const t = window.setTimeout(() => {
      if (delivered?.openerPresent) window.close()
    }, 600)
    return () => window.clearTimeout(t)
  }, [])

  // Never "Connected": the code is exchanged for a token in the opener, after
  // this page has handed it over, and that can still fail. The opener's
  // Settings row shows the real outcome.
  return (
    <main className="mx-auto flex max-w-md flex-col gap-2 px-4 py-10 text-sm">
      <h1 className="font-heading text-lg font-semibold">Connecting to ZeroSignal</h1>
      {result === null || result.hadCode ? (
        <p className="text-muted-foreground">Returning to ZeroSignal. You can close this window.</p>
      ) : (
        <p>No authorization. Return to ZeroSignal to see why.</p>
      )}
    </main>
  )
}
