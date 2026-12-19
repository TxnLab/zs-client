// useAffordability's rail wiring: the picker's locks and the sidebar's
// spendable figure read the paying account's balance, on that account's rail.

import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { reads } = vi.hoisted(() => ({
  reads: [] as Array<[string | null, string | undefined]>,
}))
vi.mock('../auth/session-provider', () => ({
  useSession: () => ({ address: 'ALGOPAYER', solanaAddress: 'SOLPAYER' }),
}))
vi.mock('../funding/use-account-balance', () => ({
  useAccountBalance: (address: string | null, rail?: string) => {
    reads.push([address, rail])
    return { usdcBaseUnits: 50_000n, usdcOptedIn: true }
  },
}))
vi.mock('../algorand/use-settlement-fee', () => ({ useProtocolFeeBps: () => ({ feeBps: 200 }) }))
vi.mock('../connectors/use-connector-tools', () => ({
  useConnectorToolDefinitionBytes: () => 0,
}))
vi.mock('../funding/algo-price', () => ({ getLastSeenAlgoUSDPrice: () => null }))

import { deriveSpendableMicroUsdc } from '../funding/spendable'
import { setRail } from '../rail/rail'
import { useAffordability } from './model-affordability'

afterEach(() => {
  localStorage.clear()
  vi.unstubAllEnvs()
  reads.length = 0
})

describe('useAffordability on each rail', () => {
  it('reads the Algorand account, less the reserve, on Algorand', () => {
    const { result } = renderHook(() => useAffordability())
    expect(reads.at(-1)).toEqual(['ALGOPAYER', 'algorand'])
    expect(result.current.spendableMicroUsdc).toBe(deriveSpendableMicroUsdc(50_000n, null))
  })

  it('reads the Solana account, all of it spendable, on Solana', () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    setRail('solana', null)
    const { result } = renderHook(() => useAffordability())
    expect(reads.at(-1)).toEqual(['SOLPAYER', 'solana'])
    expect(result.current.spendableMicroUsdc).toBe(50_000n)
  })
})
