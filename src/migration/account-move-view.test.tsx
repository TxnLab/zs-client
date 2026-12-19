import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

import { AccountMoveView } from './account-move-view'
import type { AccountMove, MovePhase } from './use-account-move'
import type { OnChainState } from './onchain'
import type { SolanaAccountState } from '../auth/solana-account-sweep'

afterEach(cleanup)

const A = 'A'.repeat(58)
const B = 'B'.repeat(58)

function moveIn(phase: MovePhase): AccountMove {
  return {
    phase,
    words: [],
    badIndex: -1,
    wordCount: 24,
    phraseError: null,
    onWordsChange: vi.fn(),
    onClearWords: vi.fn(),
    submitPhrase: vi.fn(),
    loadFromCredential: vi.fn(),
    assertionError: null,
    goToEnterSource: vi.fn(),
    retryConnectCheck: vi.fn(),
    connectChecking: false,
    historyChoice: 'on-device',
    setHistoryChoice: vi.fn(),
    backupFileName: null,
    backupError: null,
    setBackupFile: vi.fn(),
    confirm: vi.fn(),
    finish: vi.fn(),
  }
}

function back() {
  return screen.getByText('Back').closest('a, button') as HTMLElement
}

// "Back" leaves the SPA with a document load. During the on-chain commit that
// would kill the in-flight mint/sweep/carry, so it must be inert then — and
// only then.
describe('<AccountMoveView> Back', () => {
  it.each<[string, MovePhase]>([
    ['minting', { kind: 'minting', sourceAddress: A, sourceState: {} as OnChainState }],
    ['sweeping', { kind: 'sweeping', sourceAddress: A, destinationAddress: B }],
    ['carrying', { kind: 'carrying', sourceAddress: A, destinationAddress: B }],
  ])('is a disabled button while %s', (_label, phase) => {
    render(<AccountMoveView move={moveIn(phase)} sourceKeyMode="phrase" intent="recovery" />)
    const el = back()
    expect(el.tagName).toBe('BUTTON')
    expect((el as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryAllByRole('link').filter((a) => a.getAttribute('href') === '/')).toEqual([])
  })

  it('links home outside the commit window', () => {
    render(
      <AccountMoveView
        move={moveIn({ kind: 'empty', sourceAddress: A })}
        sourceKeyMode="phrase"
        intent="recovery"
      />,
    )
    const el = back()
    expect(el.tagName).toBe('A')
    expect(el.getAttribute('href')).toBe('/')
  })
})

const ALGO: OnChainState = { algoMicroalgos: 2_000_000n, holdings: [], usdcAssetId: null }

function solana(over: Partial<SolanaAccountState> = {}): SolanaAccountState {
  return {
    address: 'SOLSRC',
    lamports: 3_000_000n,
    mint: 'MINT',
    decimals: 6,
    usdc: {
      exists: true,
      frozen: false,
      closable: true,
      amount: 12_340_000n,
      lamports: 2_039_280n,
    },
    pool: { exists: true, lamports: 20_000_000n, openTickets: 0n },
    tickets: { endable: [], running: 0, frozen: 0 },
    tokenAccountRent: 2_039_280n,
    accountRent: 890_880n,
    ...over,
  }
}

function preview(
  s: SolanaAccountState | null,
  connectBlocker: { message: string; retryable: boolean } | null = null,
  move?: (phase: MovePhase) => AccountMove,
) {
  const phase: MovePhase = {
    kind: 'preview',
    sourceAddress: A,
    sourceState: ALGO,
    solana: s,
    sourceCredentialId: 'credA',
    connectBlocker,
  }
  render(
    <AccountMoveView move={(move ?? moveIn)(phase)} sourceKeyMode="assertion" intent="migration" />,
  )
}

describe('<AccountMoveView> Solana', () => {
  it('lists what the Solana account holds beside the Algorand one', () => {
    preview(solana())
    expect(screen.getByTestId('recover-source-solana-address').textContent).toBe('SOLSRC')
    expect(
      screen.getAllByTestId('recover-source-solana-holding').map((e) => e.textContent),
    ).toEqual(['12.34 USDC', '0.003 SOL', '0.02 SOL in payment slots'])
    expect((screen.getByTestId('recover-confirm') as HTMLButtonElement).disabled).toBe(false)
  })

  it('holds the confirm, and says why, while a Solana ticket is still running', () => {
    preview(
      solana({
        pool: { exists: true, lamports: 20_000_000n, openTickets: 1n },
        tickets: { endable: [], running: 1, frozen: 0 },
      }),
    )
    expect(screen.getByTestId('recover-solana-blocked').textContent).toMatch(/still open/)
    expect((screen.getByTestId('recover-confirm') as HTMLButtonElement).disabled).toBe(true)
  })

  it('lets the move end the payments whose time is up, and says it will', () => {
    const t = { address: 'T', operatorId: 1n, nodeId: 2n } as never
    preview(
      solana({
        pool: { exists: true, lamports: 20_000_000n, openTickets: 1n },
        tickets: { endable: [t], running: 0, frozen: 0 },
      }),
    )
    expect(screen.getAllByTestId('recover-source-solana-holding').at(-1)?.textContent).toBe(
      '1 unfinished payment to close first',
    )
    expect((screen.getByTestId('recover-confirm') as HTMLButtonElement).disabled).toBe(false)
  })

  it('shows no Solana card in a build without the rail, or for an empty account', () => {
    preview(null)
    expect(screen.queryByTestId('recover-source-solana-address')).toBeNull()
    cleanup()
    preview(
      solana({
        lamports: 0n,
        pool: { exists: false, lamports: 0n, openTickets: 0n },
        usdc: { exists: false, frozen: false, closable: true, amount: 0n, lamports: 0n },
      }),
    )
    expect(screen.queryByTestId('recover-source-solana-address')).toBeNull()
  })

  it('says what already moved, and offers to finish, after a partial move', () => {
    render(
      <AccountMoveView
        move={moveIn({
          kind: 'error',
          message: 'Sweep failed: group refused',
          partial: 'Your Solana funds moved to the new account.',
          canRetry: true,
        })}
        sourceKeyMode="assertion"
        intent="migration"
      />,
    )
    expect(screen.getByText('Your Solana funds moved to the new account.')).toBeTruthy()
    expect(screen.queryByText(/nothing moved/)).toBeNull()
    expect(screen.getByTestId('recover-retry').textContent).toBe('Finish the move')
  })

  it('reports a move with nothing on Algorand: no round, no group', () => {
    render(
      <AccountMoveView
        move={moveIn({
          kind: 'done',
          result: null,
          solana: {
            usdcMoved: 12_340_000n,
            solSent: 21_000_000n,
            ticketsEnded: 0,
            poolClosed: true,
            signatures: ['s'],
          },
          destinationAddress: B,
          sourceState: { algoMicroalgos: 0n, holdings: [], usdcAssetId: null },
          carry: null,
        })}
        sourceKeyMode="assertion"
        intent="migration"
      />,
    )
    expect(screen.getByText('Moved on Solana').nextSibling?.textContent).toBe(
      '12.34 USDC · 0.021 SOL',
    )
    expect(screen.queryByText('Confirmed round')).toBeNull()
    expect(screen.queryByText('Assets moved')).toBeNull()
  })
})

// The app check (connect/move-gate) hands the hook its words; the view shows
// them and holds the confirm, as it does for a Solana blocker.
describe('<AccountMoveView> app check', () => {
  const confirm = () => screen.getByTestId('recover-confirm') as HTMLButtonElement

  it('offers the confirm with nothing holding the move', () => {
    preview(null)
    expect(screen.queryByTestId('recover-move-blocked')).toBeNull()
    expect(confirm().disabled).toBe(false)
  })

  it('shows the message and holds the confirm, without a retry, for apps to switch off', () => {
    preview(null, { message: 'Switch these off first.', retryable: false })
    expect(screen.getByTestId('recover-move-blocked').textContent).toBe('Switch these off first.')
    expect(confirm().disabled).toBe(true)
    expect(screen.queryByTestId('recover-move-blocked-retry')).toBeNull()
  })

  it('offers a retry for a check that could not read, and runs it', () => {
    const retry = vi.fn()
    preview(null, { message: 'Couldn’t check.', retryable: true }, (phase) => ({
      ...moveIn(phase),
      retryConnectCheck: retry,
    }))
    expect(confirm().disabled).toBe(true)
    const button = screen.getByTestId('recover-move-blocked-retry') as HTMLButtonElement
    expect(button.textContent).toBe('Try again')
    expect(button.disabled).toBe(false)
    button.click()
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('disables the retry and says it is checking while the retry runs, and announces the result', () => {
    const retry = vi.fn()
    preview(null, { message: 'Couldn’t check.', retryable: true }, (phase) => ({
      ...moveIn(phase),
      retryConnectCheck: retry,
      connectChecking: true,
    }))
    const button = screen.getByTestId('recover-move-blocked-retry') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe('Checking…')
    button.click()
    expect(retry).not.toHaveBeenCalled()
    expect(screen.getByTestId('recover-move-blocked').getAttribute('aria-live')).toBe('polite')
  })

  it('holds the confirm for both blockers at once, and shows both', () => {
    preview(
      solana({
        pool: { exists: true, lamports: 20_000_000n, openTickets: 1n },
        tickets: { endable: [], running: 1, frozen: 0 },
      }),
      { message: 'Switch these off first.', retryable: false },
    )
    expect(screen.getByTestId('recover-move-blocked')).toBeTruthy()
    expect(screen.getByTestId('recover-solana-blocked')).toBeTruthy()
    expect(confirm().disabled).toBe(true)
  })
})
