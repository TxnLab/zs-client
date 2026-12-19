import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SolanaFunding } from './solana-funding'
import { serializableCheck } from '../state/serializable'

const { readFunding } = vi.hoisted(() => ({ readFunding: vi.fn() }))
vi.mock('./solana-funding', () => ({ readSolanaFunding: readFunding }))

import conversationReducer, { settlementWindowOpened } from '../state/conversation/slice'
import { useSolanaSendBlock } from './use-solana-send-block'

const NO_SOL = 'Add SOL. No payment slot is funded, and there isn’t enough SOL to fund one.'

function funding(rentPool: 'pass' | 'fail', poolErr?: string): SolanaFunding {
  return {
    readings: {
      network: 'devnet',
      address: 'SOLPAYER',
      slots: 10n,
      relayRequired: false,
      allowStaging: false,
      blockHeight: 1n,
      genesis: 'G',
      program: 'P',
      configGenesis: 'G',
      mint: 'M',
      configPaused: false,
      ticketRent: 2_000_000n,
      poolRent: 1_000_000n,
      lamports: 0n,
      usdcAccount: true,
      usdcFrozen: false,
      usdcBalance: 5_000_000n,
      poolExists: false,
      poolLamports: 0n,
      openTickets: 0n,
      nodes: [],
      ...(poolErr ? { poolErr } : {}),
    },
    checks: { rent_pool: { id: 'rent_pool', status: rentPool, message: '' } },
  }
}

function setup(address: string | null, onSolana: boolean) {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  )
  const hook = renderHook(
    (p: { address: string | null; onSolana: boolean }) => useSolanaSendBlock(p.address, p.onSolana),
    { wrapper, initialProps: { address, onSolana } },
  )
  return { store, ...hook }
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  readFunding.mockReset()
})
// Unmounted, since a hook left over polls the shared mock in later tests.
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useSolanaSendBlock', () => {
  it('blocks a Solana payer with no SOL for the rent pool, and clears once it has some', async () => {
    readFunding.mockResolvedValueOnce(funding('fail'))
    const { result } = setup('SOLPAYER', true)
    await waitFor(() => expect(result.current).toBe(NO_SOL))
    readFunding.mockResolvedValueOnce(funding('pass'))
    await act(async () => vi.advanceTimersByTime(30_000))
    await waitFor(() => expect(result.current).toBeNull())
  })

  it('reads nothing for a payer on Algorand', async () => {
    const { result } = setup('ALGOPAYER', false)
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(readFunding).not.toHaveBeenCalled()
    expect(result.current).toBeNull()
  })

  // A flaky RPC must never flip Send off, nor clear a real block.
  it('keeps its verdict through a read that failed', async () => {
    readFunding.mockResolvedValueOnce(funding('fail'))
    const { result } = setup('SOLPAYER', true)
    await waitFor(() => expect(result.current).toBe(NO_SOL))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    readFunding.mockRejectedValueOnce(new Error('rpc down'))
    await act(async () => vi.advanceTimersByTime(30_000))
    expect(result.current).toBe(NO_SOL)
    warn.mockRestore()
    // The usual failure: the read resolves, with the pool read failed inside it.
    readFunding.mockResolvedValueOnce(funding('fail', 'timeout'))
    await act(async () => vi.advanceTimersByTime(30_000))
    expect(readFunding).toHaveBeenCalledTimes(3)
    expect(result.current).toBe(NO_SOL)
  })

  it('shows no other address’s verdict after a switch', async () => {
    readFunding.mockResolvedValueOnce(funding('fail'))
    const { result, rerender } = setup('SOLPAYER', true)
    await waitFor(() => expect(result.current).toBe(NO_SOL))
    readFunding.mockReturnValueOnce(new Promise(() => {}))
    rerender({ address: 'OTHER', onSolana: true })
    expect(result.current).toBeNull()
  })

  // The Solana address survives a switch to Algorand and back, and so did the
  // verdict: a payer who funded SOL while away saw "Add SOL" until the next
  // read answered.
  it('shows no verdict from before a switch away and back', async () => {
    readFunding.mockResolvedValueOnce(funding('fail'))
    const { result, rerender } = setup('SOLPAYER', true)
    await waitFor(() => expect(result.current).toBe(NO_SOL))
    rerender({ address: 'SOLPAYER', onSolana: false })
    expect(result.current).toBeNull()
    let resolve!: (f: SolanaFunding) => void
    readFunding.mockReturnValueOnce(new Promise<SolanaFunding>((r) => (resolve = r)))
    rerender({ address: 'SOLPAYER', onSolana: true })
    expect(result.current).toBeNull()
    await act(async () => resolve(funding('fail')))
    expect(result.current).toBe(NO_SOL)
  })

  it('runs one read at a time', async () => {
    let resolve!: (f: SolanaFunding) => void
    readFunding.mockReturnValueOnce(new Promise<SolanaFunding>((r) => (resolve = r)))
    const { result } = setup('SOLPAYER', true)
    await act(async () => vi.advanceTimersByTime(30_000))
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(readFunding).toHaveBeenCalledTimes(1)
    await act(async () => resolve(funding('fail')))
    expect(result.current).toBe(NO_SOL)
  })

  // A read that outlives its effect (the address changed, or a settlement
  // window opened) decides nothing: it may predate a deposit.
  it('drops the answer of a read its effect no longer owns', async () => {
    let resolve!: (f: SolanaFunding) => void
    readFunding.mockReturnValueOnce(new Promise<SolanaFunding>((r) => (resolve = r)))
    const { result, store } = setup('SOLPAYER', true)
    await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(1))
    act(() => {
      store.dispatch(settlementWindowOpened({ ticketId: 't1' }))
    })
    await act(async () => resolve(funding('fail')))
    expect(result.current).toBeNull()
  })

  it('starts no read while a settlement window is open', async () => {
    readFunding.mockResolvedValue(funding('pass'))
    const { store } = setup('SOLPAYER', true)
    await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(1))
    act(() => {
      store.dispatch(settlementWindowOpened({ ticketId: 't1' }))
    })
    await act(async () => vi.advanceTimersByTime(90_000))
    expect(readFunding).toHaveBeenCalledTimes(1)
  })
})
