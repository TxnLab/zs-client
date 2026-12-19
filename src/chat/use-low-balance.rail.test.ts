// The hook's rail wiring: it reads the balance of the account it's handed on
// that account's rail, and holds the swap-fuel reserve back on Algorand only.

import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const { balance } = vi.hoisted(() => ({
  balance: { usdc: 0n, reads: [] as Array<[string | null, string | undefined]> },
}))
vi.mock('../connectors/use-connector-tools', () => ({
  useConnectorToolDefinitionBytes: () => 0,
}))
vi.mock('../funding/use-account-balance', () => ({
  useAccountBalance: (address: string | null, rail?: string) => {
    balance.reads.push([address, rail])
    return { usdcBaseUnits: balance.usdc }
  },
}))
vi.mock('../algorand/use-settlement-fee', () => ({ useProtocolFeeBps: () => ({ feeBps: 200 }) }))
vi.mock('../funding/algo-price', () => ({ getLastSeenAlgoUSDPrice: () => null }))

import { deriveEmergencyReserveMicroUsdc } from '../funding/spendable'
import type { ModelInfo } from '../stream/operator-details'
import { WARN_HEADROOM_TURNS } from './low-balance'
import { useLowBalance } from './use-low-balance'

const model: ModelInfo = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  inputUsdPer1m: 1,
  outputUsdPer1m: 5,
  contextWindow: 128_000,
  maxOutputTokens: 4096,
}

const params = {
  modelInfo: model,
  builtinTools: [],
  inputTokens: 10_000,
  maxOutputTokens: 4096,
}

describe('useLowBalance on each rail', () => {
  it('counts all of a Solana balance, and Algorand’s less the reserve', () => {
    const estimate = renderHook(() => useLowBalance({ ...params, address: 'X' })).result.current
      .estimatedMaxSpendMicroUsdc
    // Exactly clear of the warning band when all of it counts, inside it once
    // the reserve is held back.
    balance.usdc = WARN_HEADROOM_TURNS * BigInt(estimate)
    expect(deriveEmergencyReserveMicroUsdc(null)).toBeGreaterThan(0n)

    balance.reads.length = 0
    const solana = renderHook(() =>
      useLowBalance({ ...params, address: 'SOLPAYER', rail: 'solana' }),
    ).result.current
    expect(balance.reads.at(-1)).toEqual(['SOLPAYER', 'solana'])
    expect(solana.lowBalanceWarning).toBe(false)
    expect(solana.lowBalanceGate).toBe(false)

    const algorand = renderHook(() => useLowBalance({ ...params, address: 'ALGOPAYER' })).result
      .current
    expect(balance.reads.at(-1)).toEqual(['ALGOPAYER', 'algorand'])
    expect(algorand.lowBalanceWarning).toBe(true)
  })
})
