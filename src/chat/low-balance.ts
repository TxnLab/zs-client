/**
 * Pure tier predicate for the model-relative low-balance gate. Mirrors the
 * shape of context-window.ts (`decideContextAction`) — a pure decision the
 * composer hook feeds live inputs into.
 *
 * Both bands measure worst-case *turns of escrow headroom* remaining —
 * `spendable ÷ estimate`, where the estimate is the next turn's worst-case
 * max-spend:
 *   - `gate` → spendable < 1× estimate. Fewer than one worst-case turn left; the
 *              send is disabled (a smaller/cheaper model may still be usable). The
 *              exact post-reserve check backstops estimate drift.
 *   - `warn` → 1× ≤ spendable < `WARN_HEADROOM_TURNS`× estimate. Fewer than
 *              `WARN_HEADROOM_TURNS − 1` worst-case turns of headroom left; warn
 *              but don't block.
 *   - `ok`   → spendable ≥ `WARN_HEADROOM_TURNS`× estimate.
 *
 * The trigger NEVER depends on cost history — only the warning copy does (the
 * runway EMA lives in the composer hook). A zero/negative estimate (no model
 * rates yet, bootstrap) yields `ok`: with no basis to gate on, upstream stays
 * authoritative and the post-reserve check remains the backstop.
 */

export type LowBalanceTier = 'ok' | 'warn' | 'gate'

/** Warn when fewer than this many worst-case turns of escrow headroom remain.
 *  `5×` ⇒ "fewer than four worst-case turns left". The gate stays at `1×` (fewer
 *  than one worst-case turn). Model-relative by construction — one multiplier over
 *  the per-model worst-case estimate, no per-model tuning. */
export const WARN_HEADROOM_TURNS = 5n

export interface LowBalanceInput {
  /** Suppressed USDC balance minus the emergency reserve, microUSDC. */
  spendable: bigint
  /** Worst-case max-spend for the next turn, microUSDC. */
  estimatedMaxSpend: bigint
}

export function decideLowBalance(input: LowBalanceInput): LowBalanceTier {
  const { spendable, estimatedMaxSpend } = input
  // No usable estimate → nothing to gate against; let it through.
  if (estimatedMaxSpend <= 0n) return 'ok'
  if (spendable < estimatedMaxSpend) return 'gate'
  if (spendable < estimatedMaxSpend * WARN_HEADROOM_TURNS) return 'warn'
  return 'ok'
}
