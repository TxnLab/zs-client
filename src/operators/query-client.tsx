import { useEffect, useState, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setActiveQueryClient } from './active-query-client'

/**
 * Default config for the app's server-cached reads (balances, quotas, the
 * per-model drill-in): TanStack Query alongside RTK. The operator catalog is
 * not among them:
 * it is the SDK registry's (operators/discovery.ts).
 *
 * - staleTime 5min, refetchOnWindowFocus true: a backgrounded tab that comes
 *   forward picks up changes without a manual reload.
 * - retry: TQ default (3 retries with backoff).
 */
const DEFAULT_STALE_TIME_MS = 5 * 60_000

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: DEFAULT_STALE_TIME_MS,
        refetchOnWindowFocus: true,
      },
    },
  })
}

export function AppQueryClientProvider({ children }: { children: ReactNode }) {
  // Lazy init: a single QueryClient per provider lifetime, stable across
  // re-renders. Module-scope would persist across Vitest test resets and
  // leak cache state between tests; per-mount keeps the seam clean.
  const [client] = useState(() => createAppQueryClient())
  // Mirror the active client into the module-level slot so out-of-tree
  // consumers (Redux listener middleware) can call
  // `client.invalidateQueries(...)` without subscribing to React context.
  // Cleared on unmount so Vitest test isolation stays intact.
  useEffect(() => {
    setActiveQueryClient(client)
    return () => setActiveQueryClient(null)
  }, [client])
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
