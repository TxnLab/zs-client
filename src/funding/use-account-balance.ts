import { useQuery } from '@tanstack/react-query'
import { useSelector } from 'react-redux'

import type { Rail } from '../rail/rail.ts'
import { selectAnySettlementWindowOpen } from '../state/conversation/slice.ts'
import { readAccountBalances } from './balances'
import { readSolanaBalances } from './solana-balances.ts'

const POLL_INTERVAL_MS = 30_000

export interface UseAccountBalanceResult {
  usdcBaseUnits: bigint | null
  /** Whether the account holds the vUSDC ASA opt-in — i.e. it is provisioned
   * far enough to open a ticket at all. `null` while the first read is in
   * flight. Distinguishes a $0 account that CAN chat on free models from one
   * that has never been provisioned and can't send anything; both read
   * `usdcBaseUnits === 0n`. Same predicate `resolveFundingRequired` uses for
   * `readyForFreeTurn`. On Solana: the USDC token account exists. */
  usdcOptedIn: boolean | null
}

async function readBalance(
  address: string,
  rail: Rail,
): Promise<{ usdcBaseUnits: bigint; usdcOptedIn: boolean }> {
  if (rail === 'solana') {
    const b = await readSolanaBalances(address)
    return { usdcBaseUnits: b.usdcBaseUnits, usdcOptedIn: b.usdcAccount }
  }
  return readAccountBalances(address)
}

/**
 * Sidebar-friendly account balance hook.
 *
 * Polls every 30s while the tab is visible (TanStack Query's
 * `refetchIntervalInBackground: false` defaults to pausing when hidden).
 * Refetches on window focus per the app's QueryClient defaults. A turn's
 * settle submit invalidates `['balance']` from the Redux listener
 * middleware, which triggers an immediate refetch without waiting for the
 * next tick.
 *
 * While any on-chain settlement window is open, both the heartbeat poll and
 * the focus refetch are suppressed: the `open()` reserve is sized to
 * `max_price`, so a balance read taken mid-window shows a deceptive
 * over-debit that `settle()` mostly refunds. TanStack retains the last
 * successful `data`, so the displayed balance freezes at its pre-turn value
 * until the last window closes — then the guarded refresh reveals the true
 * net-of-refund figure.
 *
 * Errors are intentionally surfaced as `null` data — the sidebar should
 * never error out; the next tick retries.
 *
 * `address` is `rail`'s account: the passkey's Solana address on Solana.
 */
export function useAccountBalance(
  address: string | null,
  rail: Rail = 'algorand',
): UseAccountBalanceResult {
  const anyWindowOpen = useSelector(selectAnySettlementWindowOpen)
  const { data } = useQuery({
    queryKey: ['balance', address, rail],
    queryFn: () => readBalance(address!, rail),
    enabled: !!address,
    // Freeze the displayed balance while a settlement window is open; restore
    // the 30s poll + focus refetch (the QueryClient default) once it closes.
    refetchInterval: anyWindowOpen ? false : POLL_INTERVAL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: !anyWindowOpen,
    // Balance is short-lived state — let every consumer trigger a fetch
    // rather than relying on a long staleTime that would mask drift.
    staleTime: 0,
  })

  return { usdcBaseUnits: data?.usdcBaseUnits ?? null, usdcOptedIn: data?.usdcOptedIn ?? null }
}
