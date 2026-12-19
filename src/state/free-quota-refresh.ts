import { getActiveQueryClient } from '../operators/active-query-client.ts'

/**
 * Single funnel for `['freeQuota']` invalidations.
 *
 * The contract's `used` counter increments when a free (`max_price 0`) ticket's
 * `open()` confirms, so the proactive allowance display goes stale after every
 * free turn. Routing through here after a ticket settles re-reads it within
 * seconds; the hook's 30s poll + focus refetch are the backstop.
 *
 * Unlike {@link requestBalanceRefresh} this does NOT suppress while a settlement
 * window is open: the allowance has no mid-window over-debit to hide (the count
 * is already incremented at open and never refunded), so an immediate refresh is
 * always correct.
 *
 * No-op when the React tree hasn't mounted the QueryClient yet (early-boot or
 * post-logout) — `getActiveQueryClient()` returns null.
 */
export function requestFreeQuotaRefresh(): void {
  void getActiveQueryClient()?.invalidateQueries({ queryKey: ['freeQuota'] })
}
