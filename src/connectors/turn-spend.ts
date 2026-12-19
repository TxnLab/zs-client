// The connector turn budget's view of money: what this account can spend right
// now, and what a round of a given size would lock as its max_price. Priced
// with the composer's own estimator (max-spend.ts) and read the way the SDK's
// spend guard reads it (funding/zs-spend-guard.ts), so the loop's "can the
// next round be paid?" and the guard's answer to it agree.

import { isLongContext } from '@txnlab/zs-proto/pricing'

import { resolveEscrowGlobals } from '../algorand/escrow.ts'
import { getActiveSessionTxContext } from '../auth/session-tx-context.ts'
import {
  estimateMaxSpendMicroUsdc,
  type ImageMaxSpendTerm,
  toolLoopSizing,
} from '../chat/max-spend.ts'
import { getLastSeenAlgoUSDPrice } from '../funding/algo-price.ts'
import { readAccountBalances } from '../funding/balances.ts'
import { readSolanaBalances } from '../funding/solana-balances.ts'
import { deriveSpendableMicroUsdc, railSpendableMicroUsdc } from '../funding/spendable.ts'
import { getRail } from '../rail/rail.ts'
import { solanaProgramConfig } from '../rail/solana-reader.ts'
import { getActiveZsSession } from '../stream/zs-client.ts'
import type { ModelInfo } from '../stream/operator-details.ts'
import { RESERVE_MIN_INPUT_COUNT, reserveInputCount } from '../stream/reserve-sizing.ts'
import type { TurnSpend } from './turn-budget.ts'

export interface TurnSpendInput {
  modelInfo: ModelInfo | null
  contextWindow: number | null
  maxOutputTokens: number
  /** The image budget every round of this turn carries on its max_price. */
  image: ImageMaxSpendTerm | null
  /** Whether rounds carry operator built-ins, which add tool-loop headroom. */
  carriesTools: () => boolean
}

export function createTurnSpend(input: TurnSpendInput): TurnSpend {
  const m = input.modelInfo
  // Read with the balance; roundCost is synchronous, so it prices with the
  // last fee seen (none yet: no fee, which errs a few µUSDC low).
  let feeBps: number | null = null
  return {
    async spendable() {
      if (getRail() === 'solana') {
        // The tx context carries the Algorand account; the turn pays from the
        // Solana one the zs session holds.
        const address = getActiveZsSession()?.solana?.address
        if (address === undefined) return null
        try {
          const { usdcBaseUnits } = await readSolanaBalances(address)
          // The balance read has just read the Config, which is cached.
          feeBps = (await solanaProgramConfig()).feeBps
          return railSpendableMicroUsdc('solana', usdcBaseUnits, null)
        } catch {
          return null
        }
      }
      const session = getActiveSessionTxContext()
      if (!session) return null
      try {
        const [{ usdcBaseUnits }, globals] = await Promise.all([
          readAccountBalances(session.payerAddress),
          resolveEscrowGlobals().catch(() => null),
        ])
        if (globals) feeBps = globals.protocolFeeBps
        return deriveSpendableMicroUsdc(usdcBaseUnits, getLastSeenAlgoUSDPrice())
      } catch {
        return null
      }
    },
    roundCost(boundTokens) {
      return estimateMaxSpendMicroUsdc({
        inputTokens: boundTokens,
        maxOutputTokens: input.maxOutputTokens,
        contextWindow: input.contextWindow,
        carriesTools: input.carriesTools(),
        maxToolIterations: m?.maxToolIterations,
        toolHeadroomPerIteration: m?.toolHeadroomPerIteration,
        inputUsdPer1m: m?.inputUsdPer1m,
        outputUsdPer1m: m?.outputUsdPer1m,
        longContextThresholdTokens: m?.longContextThresholdTokens,
        longContextInputUsdPer1m: m?.longContextInputUsdPer1m,
        longContextOutputUsdPer1m: m?.longContextOutputUsdPer1m,
        protocolFeeBps: feeBps,
        image: input.image,
      })
    },
    inputMicroUsdcPerToken(boundTokens) {
      // Tiered as the node tiers: on the sized, clamped reserve input, by the
      // shared boundary (max-spend.ts says why a local `>=` would drift).
      const sized = reserveInputCount({
        bodyBound: boundTokens,
        carriesTools: input.carriesTools(),
        ...toolLoopSizing(m?.maxToolIterations, m?.toolHeadroomPerIteration),
        maxOutput: input.maxOutputTokens,
        contextWindow: input.contextWindow ?? 0,
        floor: RESERVE_MIN_INPUT_COUNT,
      })
      const rate = isLongContext(sized, m?.longContextThresholdTokens ?? 0)
        ? (m?.longContextInputUsdPer1m ?? m?.inputUsdPer1m)
        : m?.inputUsdPer1m
      if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return 0
      // USD per million tokens is µUSD per token.
      return rate * (1 + (feeBps ?? 0) / 10_000)
    },
  }
}
