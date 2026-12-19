import { useQuery } from '@tanstack/react-query'

import { type Rail, useRail } from '../rail/rail'
import { solanaProgramConfig } from '../rail/solana-reader'
import { resolveEscrowGlobals } from './escrow'

const STALE_TIME_MS = 60_000

export interface UseProtocolFeeBpsResult {
  /** Protocol fee in basis points. `null` while loading or after a fetch error. */
  feeBps: number | null
}

/**
 * Address-independent read of the contract's `protocolFeeBps` global — the
 * effective protocol-fee rate for every payer (the HAY fee discount is retired,
 * so there is no per-payer rate to resolve via a simulate). Both the per-turn
 * cost meter (payer-net headline = `amountCharged + netFee`, plus the
 * operator/fee tooltip split) and the model picker's projection-side rate
 * gross-up read this. Wraps `resolveEscrowGlobals`, which is already
 * process-cached behind a one-shot algod read. On the Solana rail it is the
 * program Config's `fee_bps`, cached the same way.
 *
 * Returns `null` while loading or on error; the caller falls back to the
 * operator-net display (no payer-net gross-up, no tooltip) — a graceful
 * degrade rather than surfacing a transient algod failure the user can't act
 * on.
 *
 * `paidOn` names the rail a past turn paid on, whose fee its cost line adds;
 * without it, the rail the passkey pays on now.
 */
export function useProtocolFeeBps(paidOn?: Rail): UseProtocolFeeBpsResult {
  const current = useRail()
  const rail = paidOn ?? current
  const { data } = useQuery({
    queryKey: ['escrow-protocol-fee-bps', rail],
    queryFn: async () =>
      rail === 'solana'
        ? (await solanaProgramConfig()).feeBps
        : (await resolveEscrowGlobals()).protocolFeeBps,
    staleTime: STALE_TIME_MS,
  })

  return { feeBps: typeof data === 'number' ? data : null }
}
