import { createFileRoute, notFound } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'

import { connectEnabled } from '../lib/build-target'

// `/connect`: the ZeroSignal Connect popup (../connect/ui/connect-page).
//
// The page loads behind the literal, as Settings loads the Connectors section:
// the bundler folds it and a build without the flag carries none of the page.
// `connectEnabled()` alone would keep the import, since the fold does not see
// through the call.
const ConnectPage =
  import.meta.env.VITE_ZS_CONNECT === '1'
    ? lazy(() => import('../connect/ui/connect-page').then((m) => ({ default: m.ConnectPage })))
    : null

export const Route = createFileRoute('/connect')({
  beforeLoad: () => {
    if (!connectEnabled()) throw notFound()
  },
  component: ConnectRoute,
})

function ConnectRoute() {
  if (ConnectPage === null) return null
  return (
    <Suspense fallback={null}>
      <ConnectPage />
    </Suspense>
  )
}
