import { Suspense, lazy, type ReactNode } from 'react'

import type { UnifoldLaneProps } from './unifold-lane'

/**
 * The only route to `./unifold-lane` — and therefore to the Unifold SDK and
 * its `@solana/web3.js` peer (~700 KB together).
 *
 * This module must never statically import anything from
 * `@unifold/connect-react`, directly or transitively. Rollup follows static
 * imports through `React.lazy` boundaries, so a single static reference here
 * (or in a module this one imports) would hoist the whole SDK chunk into
 * chat-view's eager dependency list, and every chat visit would download it.
 * A build-time check for this lives in `unifold-card.test.ts`.
 */
const UnifoldLane = lazy(() => import('./unifold-lane'))

/**
 * Renders the Unifold card lane, or `fallback` while its chunk loads.
 *
 * Mount this only where the card lane is actually visible, never at the app
 * root: the SDK reaches out to Unifold's API on mount (IP-based geo checks
 * among them), and a root mount would have every visitor ping a third party
 * whether or not they ever meant to buy anything.
 */
export function UnifoldCard({
  fallback = null,
  ...props
}: UnifoldLaneProps & { fallback?: ReactNode }) {
  // The SDK throws on an empty key, so an inert card lane beats a crashed modal
  // if a deployment accidentally enables card funding without configuring it.
  if (!import.meta.env.VITE_UNIFOLD_PUBLISHABLE_KEY) return <>{fallback}</>

  return (
    <Suspense fallback={fallback}>
      <UnifoldLane {...props} />
    </Suspense>
  )
}
