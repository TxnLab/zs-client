/**
 * Everything that touches `@unifold/connect-react` lives in this module, and
 * this module is only ever reached through the dynamic `import()` in
 * `unifold-card.tsx`.
 *
 * That boundary is load-bearing. The SDK drags in `@solana/web3.js` (a
 * required, non-optional peer) for roughly 700 KB of JS that the card lane
 * alone needs. A *static* import anywhere in the chat graph — even one buried
 * under a `React.lazy` — makes Rollup hoist the whole chunk into chat-view's
 * eager dependencies, and every chat visit pays for it. Keep the SDK imports
 * here; keep this file out of every static import graph.
 *
 * `vite.config.ts` also lists the SDK under `optimizeDeps.include`: a lazy
 * main-thread dynamic import isn't crawled at dev-server start, and a
 * mid-session re-optimize forces a reload that wipes the in-memory PRF
 * session — which, for the onboarding card lane, would land mid-signup.
 */
import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { UnifoldProvider, useUnifold } from '@unifold/connect-react'
import '@unifold/connect-react/styles.css'

import { Button } from '@/components/ui/button'
import { UNIFOLD_PROVIDER_CONFIG, buildDepositConfig } from './unifold-config'
import { repairBodyPointerEvents } from './body-pointer-events'
import { resolveOnrampDestination } from './destination'
import type { OnrampAsset } from './types'

export interface UnifoldLaneProps {
  /** The user's 58-char Algorand address — receives the funds. */
  address: string
  asset: OnrampAsset
  onError: (message: string) => void
  onCancel?: () => void
  /** Open as soon as the lazy SDK chunk mounts, without a second app-level click. */
  autoOpen?: boolean
  /** Called after the SDK flow resolves, fails, or is dismissed. */
  onFinished?: () => void
  /** Suppress the standard Add funds button when another control launched the flow. */
  hideTrigger?: boolean
  className?: string
  size?: React.ComponentProps<typeof Button>['size']
}

/** The "Add funds" trigger. Must be a descendant of `UnifoldProvider`. */
function BuyButton({
  address,
  asset,
  onError,
  onCancel,
  autoOpen = false,
  onFinished,
  hideTrigger = false,
  className,
  size,
}: UnifoldLaneProps) {
  const { beginDeposit, closeDeposit } = useUnifold()
  const [opening, setOpening] = useState(false)

  // `useUnifold()` returns a fresh object each render, so capture the closer in
  // a ref rather than putting it in the effect's dep array (which would tear
  // the modal down on every re-render).
  const closeRef = useRef(closeDeposit)
  closeRef.current = closeDeposit
  useEffect(
    () => () => {
      closeRef.current()
      // The SDK's Radix layer unmounts below us, after this cleanup — see
      // `repairBodyPointerEvents`. Defer past the commit so we observe the
      // `<body>` it leaves behind, not the one it is about to write.
      queueMicrotask(repairBodyPointerEvents)
    },
    [],
  )

  const onClick = async () => {
    setOpening(true)

    // Building the config can fail before the modal ever opens — resolving the
    // USDC asset id is a chain read, and deriving the user ref rejects a
    // malformed address. Nothing has reported those yet, so report them here.
    let config
    try {
      const destination = await resolveOnrampDestination(asset)
      config = buildDepositConfig({ address, destination, onError, onCancel })
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Could not start the deposit.')
      setOpening(false)
      onFinished?.()
      return
    }

    try {
      // Resolves when the deposit lands, rejects on failure *and* on user
      // cancel. Both already went through `buildDepositConfig`'s `onError`,
      // which deliberately swallows DEPOSIT_CANCELLED — so this rejection is
      // caught only to keep it from becoming an unhandled rejection.
      await beginDeposit(config)
    } catch {
      // Already surfaced (or intentionally ignored) via onError.
    } finally {
      setOpening(false)
      onFinished?.()
    }
  }

  // The recurring Balance & funds entry launches this lazy chunk from its own
  // lane card. Once mounted, continue that same action straight into Unifold.
  // The ref prevents React Strict Mode from opening it twice in development.
  const autoOpenedRef = useRef(false)
  useEffect(() => {
    if (!autoOpen || autoOpenedRef.current) return
    autoOpenedRef.current = true
    void onClick()
  }, [autoOpen])

  if (hideTrigger) return null

  return (
    <Button
      type="button"
      size={size}
      className={className}
      onClick={() => void onClick()}
      disabled={opening}
    >
      {opening ? 'Opening…' : 'Add funds'}
    </Button>
  )
}

/**
 * Mounts Unifold's React context around the buy button.
 *
 * Handing the SDK our own `QueryClient` makes it reuse the app's cache instead
 * of stacking a second `QueryClientProvider` that would shadow it. The client
 * comes from `AppQueryClientProvider`, which `__root.tsx` mounts above every
 * funding surface.
 */
export default function UnifoldLane(props: UnifoldLaneProps) {
  const queryClient = useQueryClient()
  const publishableKey = import.meta.env.VITE_UNIFOLD_PUBLISHABLE_KEY

  return (
    <UnifoldProvider
      publishableKey={publishableKey}
      queryClient={queryClient}
      config={UNIFOLD_PROVIDER_CONFIG}
    >
      <BuyButton {...props} />
    </UnifoldProvider>
  )
}
