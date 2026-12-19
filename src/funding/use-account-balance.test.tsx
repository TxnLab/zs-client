import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { algorandRead, solanaRead } = vi.hoisted(() => ({
  algorandRead: vi.fn(),
  solanaRead: vi.fn(),
}))
vi.mock('react-redux', () => ({ useSelector: () => false }))
vi.mock('./balances', () => ({ readAccountBalances: algorandRead }))
vi.mock('./solana-balances.ts', () => ({ readSolanaBalances: solanaRead }))

import { useAccountBalance } from './use-account-balance'

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  algorandRead.mockResolvedValue({ algoMicroalgos: 1n, usdcOptedIn: true, usdcBaseUnits: 7n })
})

describe('useAccountBalance', () => {
  it('reads an Algorand address through algod', async () => {
    const { result } = renderHook(() => useAccountBalance('ALGOPAYER'), { wrapper })
    await waitFor(() => expect(result.current.usdcBaseUnits).toBe(7n))
    expect(result.current.usdcOptedIn).toBe(true)
    expect(algorandRead).toHaveBeenCalledWith('ALGOPAYER')
    expect(solanaRead).not.toHaveBeenCalled()
  })

  it('reads a Solana address’s token account on the Solana rail', async () => {
    solanaRead.mockResolvedValue({ usdcAccount: true, usdcBaseUnits: 9n })
    const { result } = renderHook(() => useAccountBalance('SOLPAYER', 'solana'), { wrapper })
    await waitFor(() => expect(result.current.usdcBaseUnits).toBe(9n))
    expect(result.current.usdcOptedIn).toBe(true)
    expect(solanaRead).toHaveBeenCalledWith('SOLPAYER')
    expect(algorandRead).not.toHaveBeenCalled()
  })

  it('reads no token account as not opted in, holding nothing', async () => {
    solanaRead.mockResolvedValue({ usdcAccount: false, usdcBaseUnits: 0n })
    const { result } = renderHook(() => useAccountBalance('SOLPAYER', 'solana'), { wrapper })
    await waitFor(() => expect(result.current.usdcOptedIn).toBe(false))
    expect(result.current.usdcBaseUnits).toBe(0n)
  })
})
