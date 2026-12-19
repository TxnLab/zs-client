import { useQuery } from '@tanstack/react-query'
import { useSelector } from 'react-redux'

import { resolveFreeTicketAllowance } from '../algorand/escrow.ts'
import { selectAnySettlementWindowOpen } from '../state/conversation/slice.ts'

const POLL_INTERVAL_MS = 30_000

export interface FreeQuota {
  /** Free messages left in the current window. */
  remaining: number
  /** The per-window cap (contract-owned). */
  limit: number
  /** Absolute wall-clock (ms) when the window resets. Only meaningful as a
   *  deadline while `remaining < limit`; see resolveFreeTicketAllowance. */
  resetAtMs: number
}

/**
 * Reads the account's remaining FREE-message allowance from the escrow
 * contract's `freeTicketAllowance` readonly, for proactive display in the
 * profile menu and composer.
 *
 * Mirrors {@link useAccountBalance}'s cadence: a 30s visible-tab poll plus a
 * focus refetch, both suppressed while any settlement window is open. The
 * `used` counter increments when a free ticket's `open()` confirms, so the
 * Redux listener middleware also invalidates `['freeQuota']` (via
 * {@link requestFreeQuotaRefresh}) after a turn settles for an immediate
 * re-read without waiting for the next tick.
 *
 * Returns `null` whenever the allowance is unknown — the underlying resolver
 * fails soft to `null` on a stale/absent method or a read error, and the UI
 * hides the line rather than showing a wrong count.
 */
export function useFreeQuota(address: string | null): FreeQuota | null {
  const anyWindowOpen = useSelector(selectAnySettlementWindowOpen)
  const { data } = useQuery({
    queryKey: ['freeQuota', address],
    queryFn: () => resolveFreeTicketAllowance(address!),
    enabled: !!address,
    refetchInterval: anyWindowOpen ? false : POLL_INTERVAL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: !anyWindowOpen,
    staleTime: 0,
  })

  if (!data) return null
  // Counts are tiny; narrow the bigints to number for display arithmetic.
  return {
    remaining: Number(data.remaining),
    limit: Number(data.limit),
    resetAtMs: data.resetAtMs,
  }
}
