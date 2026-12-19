import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./escrow', () => ({ resolveEscrowGlobals: async () => ({ protocolFeeBps: 250 }) }))
vi.mock('../rail/solana-reader', () => ({ solanaProgramConfig: async () => ({ feeBps: 1000 }) }))

import { setRail } from '../rail/rail'
import { useProtocolFeeBps } from './use-settlement-fee'

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

afterEach(() => {
  localStorage.clear()
  vi.unstubAllEnvs()
})

describe('useProtocolFeeBps', () => {
  it('is the escrow app’s fee on Algorand and the program’s on Solana, following a switch', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    setRail('algorand', null)
    const { result } = renderHook(() => useProtocolFeeBps(), { wrapper })
    await waitFor(() => expect(result.current.feeBps).toBe(250))
    act(() => setRail('solana', null))
    await waitFor(() => expect(result.current.feeBps).toBe(1000))
  })

  // A past turn's cost carries the fee of the rail it paid on, whichever rail
  // the passkey is on now.
  it('reads the named rail’s fee in place of the current one', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    setRail('solana', null)
    const algo = renderHook(() => useProtocolFeeBps('algorand'), { wrapper })
    await waitFor(() => expect(algo.result.current.feeBps).toBe(250))
    setRail('algorand', null)
    const sol = renderHook(() => useProtocolFeeBps('solana'), { wrapper })
    await waitFor(() => expect(sol.result.current.feeBps).toBe(1000))
  })
})
