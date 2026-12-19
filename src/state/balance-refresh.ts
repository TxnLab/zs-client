import { getActiveQueryClient } from '../operators/active-query-client.ts'
import { selectAnySettlementWindowOpen } from './conversation/slice.ts'
import { store } from './store.ts'

/**
 * Single funnel for `['balance']` invalidations.
 *
 * No-ops while any on-chain settlement window is open: the `open()` reserve is
 * sized to `max_price`, so a balance read taken mid-window shows a deceptive
 * over-debit that `settle()` mostly refunds. Suppressing the refresh lets
 * TanStack hold the last successful balance — the displayed figure freezes at
 * its pre-turn value until the last window closes, then the guarded refresh
 * reveals the true net-of-refund figure in a single update.
 *
 * Both the live ack-settle path (persistence-listeners) and the reconciler's
 * recovery path route through here. Reads `store.getState()` at call time:
 * RTK runs the `ticketSettleConfirmed` reducer (which closes the window)
 * before the listener effect that calls this, so the window-closing confirm
 * sees the count already decremented to zero and the refresh fires once.
 *
 * No-op when the React tree hasn't mounted the QueryClient yet (early-boot or
 * post-logout) — `getActiveQueryClient()` returns null.
 */
export function requestBalanceRefresh(): void {
  if (selectAnySettlementWindowOpen(store.getState())) return
  void getActiveQueryClient()?.invalidateQueries({ queryKey: ['balance'] })
}
