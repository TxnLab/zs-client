/**
 * TanStack Query hook resolving an operator to its NFD record, by either of
 * two on-chain routes. The query is skipped entirely when neither route has an
 * input, or the network has no registry (resolver is `null`).
 *
 * The reverse route exists because `nfdAppId` is optional at registration: an
 * operator can own an NFD verified against its payout address and simply never
 * have written the app id into its operator box. The registry indexes that
 * link on-chain in the other direction too, so the name is one box read away —
 * showing a truncated address instead is a self-inflicted blank.
 *
 * The reverse route is deliberately reachable ONLY from `nfdAppId === 0n`. A
 * set-but-unresolvable app id means the operator named an NFD and that name is
 * wrong (deleted, expired); substituting a different name the operator did not
 * choose would paper over the operator's own broken claim.
 *
 * Decorative-only surface: resolution failures (deleted NFD, transport error,
 * malformed address) collapse to `null` rather than propagating, as does the
 * reverse route's legitimate "this address has no NFD" — so a nameless
 * operator costs one reverse-index read per stale window, not one per render.
 * Long stale/gc times — NFD records change rarely, and a `/dev/analytics`
 * refresh shouldn't re-resolve unchanged operators.
 */

import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import { getNfdResolver } from '../algorand/nfd-resolver.ts'

export function useOperatorNfd(nfdAppId: bigint, ownerAddr?: string): UseQueryResult<Nfd | null> {
  const resolver = getNfdResolver()
  // Carries the address rather than a boolean so the narrowing survives into
  // the query fn's closure.
  const reverseAddr = nfdAppId === 0n && ownerAddr ? ownerAddr : null
  const enabled = resolver !== null && (nfdAppId > 0n || reverseAddr !== null)
  return useQuery({
    // Namespaced by route so an app id and an address can never collide.
    queryKey:
      reverseAddr !== null ? ['nfd', 'addr', reverseAddr] : ['nfd', 'app', String(nfdAppId)],
    queryFn: async () => {
      if (!resolver) return null
      try {
        // `full` is required on both routes: the `brief` view only decodes the
        // avatar / caAlgo / url boxes, so the hover-card's bio and banner come
        // back empty under anything narrower. Reverse defaults to `tiny`,
        // which is narrower still.
        return reverseAddr !== null
          ? await resolver.resolveAddress(reverseAddr, { view: 'full' })
          : await resolver.resolve(nfdAppId, { view: 'full' })
      } catch {
        return null
      }
    },
    enabled,
    staleTime: 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    retry: false,
  })
}
