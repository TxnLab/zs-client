import { configureStore } from '@reduxjs/toolkit'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SolanaFunding } from '../funding/solana-funding'
import { serializableCheck } from '../state/serializable'

const { readFunding, refreshBalance, session } = vi.hoisted(() => ({
  readFunding: vi.fn(),
  refreshBalance: vi.fn(),
  session: { solanaAddress: 'SOLPAYER' },
}))
vi.mock('../auth/session-provider', () => ({
  useSession: () => ({ ...session }),
}))
vi.mock('../funding/solana-funding', () => ({ readSolanaFunding: readFunding }))
vi.mock('../state/balance-refresh', () => ({ requestBalanceRefresh: refreshBalance }))

import conversationReducer, {
  settlementWindowAbandoned as settlementWindowClosed,
  settlementWindowOpened,
} from '../state/conversation/slice'
import { SolanaFundsModal, sendBlockingNotice, UNDECIDED } from './solana-funds-modal'

const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'

function funding(over: Partial<SolanaFunding['readings']> = {}): SolanaFunding {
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
      mint: MINT,
      configPaused: false,
      ticketRent: 2_000_000n,
      poolRent: 1_000_000n,
      lamports: 123_400_000n,
      usdcAccount: true,
      usdcFrozen: false,
      usdcBalance: 12_340_000n,
      poolExists: true,
      poolLamports: 7_000_000n,
      openTickets: 1n,
      nodes: [],
      ...over,
    },
    checks: { sol: { id: 'sol', status: 'pass', message: '' } },
  }
}

function renderModal() {
  const store = configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
  })
  const onOpenChange = vi.fn()
  const ui = () => (
    <Provider store={store}>
      <SolanaFundsModal open onOpenChange={onOpenChange} />
    </Provider>
  )
  const { rerender } = render(ui())
  return { store, onOpenChange, rerender: () => rerender(ui()) }
}

function pending() {
  let answer!: (f: SolanaFunding) => void
  readFunding.mockReturnValueOnce(new Promise((r) => (answer = r)))
  return (f: SolanaFunding) => answer(f)
}

beforeEach(() => {
  vi.clearAllMocks()
  session.solanaAddress = 'SOLPAYER'
  readFunding.mockResolvedValue(funding())
})
afterEach(cleanup)

// What disables Send: a verdict the user must act on. A read that failed
// decides nothing, and a pool still holding funded slots serves.
describe('sendBlockingNotice', () => {
  const failing = (
    id: 'rpc' | 'program' | 'usdc_account' | 'sol' | 'rent_pool',
    over: Partial<SolanaFunding['readings']> = {},
  ): SolanaFunding => ({
    ...funding(over),
    checks: { [id]: { id, status: 'fail', message: '' } },
  })

  it('blocks on no funded slot and too little SOL to fund one', () => {
    expect(sendBlockingNotice(failing('rent_pool'))).toBe(
      'Add SOL. No payment slot is funded, and there isn’t enough SOL to fund one.',
    )
  })

  it('blocks on a missing or frozen USDC account, and a program that can’t take payments', () => {
    expect(sendBlockingNotice(failing('usdc_account', { usdcAccount: false }))).toContain(
      'No USDC account yet',
    )
    expect(sendBlockingNotice(failing('usdc_account', { usdcFrozen: true }))).toContain('frozen')
    expect(sendBlockingNotice(failing('program', { configPaused: true }))).toBe(
      'Payments on Solana are paused right now.',
    )
  })

  it('decides nothing on a read that failed', () => {
    expect(sendBlockingNotice(failing('rpc', { rpcErr: 'down' }))).toBe(UNDECIDED)
    expect(sendBlockingNotice(failing('program', { configErr: 'timeout' }))).toBe(UNDECIDED)
    expect(sendBlockingNotice(failing('usdc_account', { usdcErr: 'timeout' }))).toBe(UNDECIDED)
    expect(sendBlockingNotice(failing('sol'))).toBe(UNDECIDED)
    expect(sendBlockingNotice(failing('rent_pool', { poolErr: 'timeout' }))).toBe(UNDECIDED)
  })

  it('lets a pool with funded slots serve when SOL runs out', () => {
    const f = funding({ lamports: 0n })
    f.checks = {
      sol: { id: 'sol', status: 'warn', message: '' },
      rent_pool: { id: 'rent_pool', status: 'pass', message: '' },
    }
    expect(sendBlockingNotice(f)).toBeNull()
    expect(sendBlockingNotice(funding())).toBeNull()
  })
})

describe('<SolanaFundsModal>', () => {
  it('shows the USDC, the SOL and the funded slots, and where to send', async () => {
    renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34'))
    expect(readFunding).toHaveBeenCalledWith('SOLPAYER')
    expect(screen.getByTestId('solana-funds-sol').textContent).toBe('0.1234 SOL')
    // (7_000_000 − 1_000_000 + 1 open × 2_000_000) / 2_000_000
    expect(screen.getByTestId('solana-funds-slots').textContent).toBe('4 of 10, 1 in use')
    expect(screen.getByText('SOLPAYER')).toBeTruthy()
    expect(screen.getByText(MINT)).toBeTruthy()
    expect(screen.getByText(/Solana devnet address/)).toBeTruthy()
    expect(screen.getByText('faucet.solana.com')).toBeTruthy()
    // Devnet's program pays in Circle's devnet USDC, which a tester gets there.
    expect(screen.getByText('faucet.circle.com').getAttribute('href')).toBe(
      'https://faucet.circle.com',
    )
    expect(screen.queryByTestId('solana-funds-notice')).toBeNull()
  })

  // A Solana address is the same on every cluster, so a mainnet wallet sends to
  // it happily; the funds land where this app never looks.
  it('marks devnet as test money, and warns off real funds', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    try {
      renderModal()
      await waitFor(() =>
        expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34'),
      )
      expect(screen.getByTestId('solana-funds-test-money').textContent).toBe('Devnet · test money')
      expect(screen.getByTestId('solana-funds-real-funds-warning').textContent).toMatch(
        /Don’t send real USDC or SOL/,
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('marks nothing on localnet, which pays on a local validator', async () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    try {
      readFunding.mockResolvedValue(funding({ network: 'localnet' }))
      renderModal()
      await waitFor(() =>
        expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34'),
      )
      expect(screen.queryByTestId('solana-funds-test-money')).toBeNull()
      expect(screen.queryByTestId('solana-funds-real-funds-warning')).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('counts nothing in a frozen USDC account, and says why', async () => {
    readFunding.mockResolvedValue({
      ...funding({ usdcFrozen: true }),
      checks: { usdc_account: { id: 'usdc_account', status: 'fail', message: '' } },
    })
    renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$0.00'))
    expect(screen.getByTestId('solana-funds-notice').textContent).toMatch(/frozen/)
  })

  it('drops a read that lands while a settlement window is open', async () => {
    const answer = pending()
    const { store } = renderModal()
    await waitFor(() => expect(readFunding).toHaveBeenCalled())
    act(() => {
      store.dispatch(settlementWindowOpened({ ticketId: 't1' }))
    })
    await act(async () => answer(funding()))
    expect(screen.getByTestId('solana-funds-usdc').textContent).not.toBe('$12.34')
  })

  it('issues no read while a settlement window is open, and reads again once it closes', async () => {
    const { store } = renderModal()
    await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(1))
    act(() => {
      store.dispatch(settlementWindowOpened({ ticketId: 't1' }))
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(readFunding).toHaveBeenCalledTimes(1)
    act(() => {
      store.dispatch(settlementWindowClosed({ ticketId: 't1' }))
    })
    await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(2))
  })

  it('starts no second read while one is in flight', async () => {
    pending()
    const { store } = renderModal()
    await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(1))
    // Closing a window re-runs the poll, which would read again.
    act(() => {
      store.dispatch(settlementWindowOpened({ ticketId: 't1' }))
    })
    act(() => {
      store.dispatch(settlementWindowClosed({ ticketId: 't1' }))
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(readFunding).toHaveBeenCalledTimes(1)
  })

  it('keeps the last USDC read when a later read can’t see the token account', async () => {
    const { store } = renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34'))
    readFunding.mockResolvedValue(funding({ configErr: 'read config: timed out' }))
    // A window opening and closing is the quickest way to the next read.
    act(() => {
      store.dispatch(settlementWindowOpened({ ticketId: 't1' }))
    })
    act(() => {
      store.dispatch(settlementWindowClosed({ ticketId: 't1' }))
    })
    await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34')
  })

  it('shows no balance figure when the first read can’t see the token account', async () => {
    readFunding.mockResolvedValue(funding({ usdcErr: 'timed out' }))
    renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-sol')).toBeTruthy())
    expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('—')
  })

  it('shows no slot count when the program read failed', async () => {
    readFunding.mockResolvedValue(funding({ configErr: 'read config: timed out', ticketRent: 0n }))
    renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-sol')).toBeTruthy())
    expect(screen.queryByTestId('solana-funds-slots')).toBeNull()
  })

  it('doesn’t carry the previous account’s USDC into a failed first read', async () => {
    const { rerender } = renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34'))
    readFunding.mockResolvedValue(funding({ usdcErr: 'timed out' }))
    session.solanaAddress = 'OTHERPAYER'
    rerender()
    await waitFor(() => expect(readFunding).toHaveBeenLastCalledWith('OTHERPAYER'))
    await waitFor(() => expect(screen.getByTestId('solana-funds-sol')).toBeTruthy())
    expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('—')
  })

  it('doesn’t poll from a hidden tab', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    try {
      renderModal()
      await waitFor(() => expect(readFunding).toHaveBeenCalledTimes(1))
      visibility.mockReturnValue('hidden')
      await act(async () => vi.advanceTimersByTime(4_000))
      expect(readFunding).toHaveBeenCalledTimes(1)
      visibility.mockReturnValue('visible')
      await act(async () => vi.advanceTimersByTime(4_000))
      expect(readFunding).toHaveBeenCalledTimes(2)
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  it('shows nothing of the previous account after a passkey switch', async () => {
    const { rerender } = renderModal()
    await waitFor(() => expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$12.34'))
    const answer = pending()
    session.solanaAddress = 'OTHERPAYER'
    rerender()
    await waitFor(() => expect(readFunding).toHaveBeenLastCalledWith('OTHERPAYER'))
    expect(screen.queryByTestId('solana-funds-sol')).toBeNull()
    expect(screen.getByTestId('solana-funds-usdc').textContent).not.toBe('$12.34')
    await act(async () => answer(funding({ usdcBalance: 1_000_000n })))
    expect(screen.getByTestId('solana-funds-usdc').textContent).toBe('$1.00')
  })

  it('refreshes the app’s balance when it closes', async () => {
    const { onOpenChange } = renderModal()
    await waitFor(() => expect(readFunding).toHaveBeenCalled())
    act(() => screen.getByLabelText('Close').click())
    expect(refreshBalance).toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
