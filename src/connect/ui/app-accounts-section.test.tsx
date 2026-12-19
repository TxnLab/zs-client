/* @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../../funding/convert'
import type { AppEntry, AppRow } from '../app-rows'
import { ConnectWrongNetworkError } from '../chain'
import {
  AccountChangedError,
  PinnedCardError,
  QuoteFailedError,
  priceFunding,
  type FundSnapshot,
} from '../fund'
import type { RevokeDeps, RevokeOutcome } from '../revoke'
import type { RevokeRowState } from '../revoke-plan'
import type { RunTopUpArgs, TopUpOutcome } from '../top-up'
import { costSummary } from './cost-summary'

const CARD_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const CARD_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

type Session = {
  client: object | null
  address: string | null
  credentialId: string | null
  sign?: unknown
}
let session: Session
let rail: 'algorand' | 'solana'
// The node setting, which another tab can change under an open Settings.
let algodNetwork: 'mainnet' | 'testnet'
const loadAppEntries = vi.fn(async (_args: unknown): Promise<AppEntry[]> => [])
const readAppRow = vi.fn(async (_args: { cardAddress: string }): Promise<AppRow> => {
  throw new Error('unset')
})

const runs = vi.hoisted(
  () =>
    [] as Array<{
      deps: RevokeDeps
      resolve: (o: unknown) => void
      reject: (e: unknown) => void
    }>,
)
const chainArgs = vi.hoisted(() => [] as unknown[])
const topUps = vi.hoisted(
  () =>
    [] as Array<{
      args: RunTopUpArgs
      resolve: (o: TopUpOutcome) => void
      reject: (e: unknown) => void
    }>,
)
const fundArgs = vi.hoisted(() => [] as unknown[])
const readSnapshot = vi.fn(async (): Promise<FundSnapshot> => {
  throw new Error('unset')
})
const quoteSwap = vi.fn(async (_algo: bigint): Promise<bigint> => {
  throw new Error('no quote in these tests')
})

vi.mock('../../auth/session-provider', () => ({ useSession: () => session }))
vi.mock('../../rail/rail', () => ({ getRail: () => rail }))
vi.mock('../../algorand/algod', () => ({
  resolveAlgodConfig: () => ({ network: algodNetwork, endpoint: '', token: '' }),
}))
vi.mock('../app-rows', () => ({
  loadAppEntries: (a: unknown) => loadAppEntries(a),
  readAppRow: (a: { cardAddress: string }) => readAppRow(a),
}))
vi.mock('../revoke-chain', () => ({
  revokeChainDeps: (args: unknown) => {
    chainArgs.push(args)
    return {}
  },
}))
vi.mock('../revoke', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../revoke')>()),
  runRevoke: (deps: RevokeDeps) =>
    new Promise((resolve, reject) => runs.push({ deps, resolve, reject })),
}))
// The chain under the dialog's read and the run's deps; priceFunding and the
// allowance it applies stay real, so the limit shown is the real one.
vi.mock('../fund-chain', () => ({
  fundChainDeps: (args: unknown) => {
    fundArgs.push(args)
    return { readSnapshot: () => readSnapshot(), quoteSwap: (a: bigint) => quoteSwap(a) }
  },
}))
vi.mock('../top-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../top-up')>()),
  runTopUp: (args: RunTopUpArgs) =>
    new Promise<TopUpOutcome>((resolve, reject) => topUps.push({ args, resolve, reject })),
}))
vi.mock('../op-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../op-lock')>()),
  withConnectLock: async (_main: string, fn: () => Promise<unknown>) => fn(),
}))
vi.mock('../../state/balance-refresh', () => ({ requestBalanceRefresh: () => {} }))

const { AppAccountsSection } = await import('./app-accounts-section')
const { RevokeDialog } = await import('./revoke-dialog')
const { TopUpDialog } = await import('./top-up-dialog')
const { resetRevokeStoreForTests } = await import('../revoke-store')
const { resetTopUpStoreForTests } = await import('../top-up-store')
const { noteCardRead, readOffEmptyCards } = await import('../off-empty-cards')

function row(state: RevokeRowState, over: Partial<AppRow> = {}): AppRow {
  return {
    state,
    usdc: 0n,
    openTickets: 0n,
    backNow: { usdc: 0n, algo: 0n },
    backLater: 0n,
    foreign: false,
    usdcStuck: false,
    kill: null,
    ...over,
  }
}
const live = (usdc: bigint, over: Partial<AppRow> = {}) =>
  row('live', {
    usdc,
    backNow: { usdc, algo: 630_000n },
    kill: { shortfall: 0n, record: 15_700n },
    ...over,
  })

function entry(origin: string, cardAddress: string, mismatch = false, unread = false): AppEntry {
  return {
    app: {
      id: cardAddress,
      network: 'mainnet',
      origin,
      rail: 'algorand',
      generation: 0,
      cardAddress,
      addedAt: 1,
      seenAt: 1,
    },
    tombstoneAddress: `T${cardAddress}`,
    mismatch,
    unread,
  }
}

function show(
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
) {
  return render(
    <QueryClientProvider client={client}>
      <AppAccountsSection />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  // The cards read as off and empty (../off-empty-cards) outlive a test otherwise.
  localStorage.clear()
  session = { client: {}, address: 'MAIN', credentialId: 'cred', sign: vi.fn() }
  rail = 'algorand'
  algodNetwork = 'mainnet'
  runs.length = 0
  chainArgs.length = 0
  topUps.length = 0
  fundArgs.length = 0
})
afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  resetRevokeStoreForTests()
  resetTopUpStoreForTests()
  vi.unstubAllEnvs()
})

describe('AppAccountsSection', () => {
  it('renders nothing without a session', () => {
    session = { client: null, address: null, credentialId: null }
    const { container } = show()
    expect(container.innerHTML).toBe('')
    expect(loadAppEntries).not.toHaveBeenCalled()
  })

  it('says so on the Solana rail and never reads the list', () => {
    rail = 'solana'
    show()
    expect(
      screen.getByText(
        'This passkey pays on Solana. Apps can only connect to an account that pays on Algorand.',
      ),
    ).toBeTruthy()
    expect(loadAppEntries).not.toHaveBeenCalled()
  })

  it('shows a live row with its origin and balance', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    const row = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(row.textContent).toContain('$2.50'))
    expect(row.textContent).toContain('a.example')
  })

  it('shows a switched-off row with what is left in it and why it cannot move', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('off-leftover', { usdc: 1_000_000n }))
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('Switched off'))
    expect(el.textContent).toContain('What is left in its account cannot be moved.')
    expect(el.querySelector('button')).toBeNull()
  })

  it('shows a foreign row', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('foreign', { foreign: true, usdc: 5n }))
    show()
    expect(await screen.findByText('Under a key ZeroSignal did not issue')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Switch off a.example' })).toBeTruthy()
  })

  it('shows only the live row beside a hidden one, and no empty state', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? row('hidden') : live(1_000_000n),
    )
    show()
    await waitFor(() =>
      expect(screen.getByTestId(`app-account-row-${CARD_B}`).textContent).toContain('$1.00'),
    )
    expect(screen.queryByTestId(`app-account-row-${CARD_A}`)).toBeNull()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
  })

  // True both for a device that never connected an app and for one whose apps
  // were all switched off and emptied: no "yet".
  it('shows the empty state once every row is hidden', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('hidden'))
    show()
    expect((await screen.findByTestId('app-accounts-empty')).textContent).toBe(
      'No apps have an account. An app asks for one when you connect it to ZeroSignal.',
    )
  })

  it('shows the empty state for no records at all', async () => {
    loadAppEntries.mockResolvedValue([])
    show()
    expect(await screen.findByTestId('app-accounts-empty')).toBeTruthy()
  })

  it('shows no row and no empty state while a row is still being read', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockReturnValue(new Promise(() => {}))
    show()
    await waitFor(() => expect(readAppRow).toHaveBeenCalled())
    expect(screen.getByText('Reading your apps…')).toBeTruthy()
    expect(screen.queryByTestId(`app-account-row-${CARD_A}`)).toBeNull()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
  })

  it('keeps one row’s failed read to that row, with a retry', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_A) throw new Error('boom')
      return live(3_000_000n)
    })
    show()
    await waitFor(
      () => expect(screen.getByTestId(`app-account-row-${CARD_B}`).textContent).toContain('$3.00'),
      {
        timeout: 4000,
      },
    )
    const rowA = await screen.findByTestId(`app-account-row-${CARD_A}`, undefined, {
      timeout: 4000,
    })
    await waitFor(() => expect(rowA.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()

    readAppRow.mockResolvedValue(live(1_000_000n))
    fireEvent.click(rowA.querySelector('button')!)
    await waitFor(() => expect(rowA.textContent).toContain('$1.00'))
  })

  it('uses the approval popup’s sentence for a wrong-network read, without retrying it', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    expect(
      await screen.findByText(/Your Algorand node setting points at another network/),
    ).toBeTruthy()
    expect(readAppRow).toHaveBeenCalledTimes(1)
  })

  it('does not read the chain for a mismatched entry', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A, true)])
    show()
    expect(await screen.findByText('Couldn’t check this app’s account.')).toBeTruthy()
    expect(readAppRow).not.toHaveBeenCalled()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  // The keys could not be derived: whose card it is, and what it holds, is
  // unknown. Deriving again is reading the list again.
  it('offers to read again an entry whose keys could not be derived', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A, false, true)])
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('Couldn’t read this account.'))
    expect(el.textContent).not.toContain('Couldn’t check')
    expect(readAppRow).not.toHaveBeenCalled()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()

    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(1_000_000n))
    fireEvent.click(within(el).getByRole('button', { name: 'Try again' }))
    // Readable now, the entry's first read is a new row's.
    await waitFor(() =>
      expect(screen.getByTestId(`app-account-row-${CARD_A}`).textContent).toContain('$1.00'),
    )
    expect(loadAppEntries).toHaveBeenCalledTimes(2)
  })

  it('offers a retry when the list cannot be read', async () => {
    loadAppEntries.mockRejectedValueOnce(new Error('idb'))
    show()
    expect(await screen.findByText('Could not read the apps saved on this device.')).toBeTruthy()
    loadAppEntries.mockResolvedValue([])
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('app-accounts-empty')).toBeTruthy()
  })

  it('says the account changed when the worker was switched', async () => {
    loadAppEntries.mockRejectedValue(new AccountChangedError())
    show()
    expect(
      await screen.findByText(
        'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      ),
    ).toBeTruthy()
  })

  // Top up is on the row now: the note sending the user back to the app is gone.
  it('carries the device note under a list, and no note about adding from the app', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(0n))
    show()
    expect(await screen.findByText(/This list is kept on this device\./)).toBeTruthy()
    expect(screen.queryByText(/To add to an app’s account/)).toBeNull()
    expect(screen.queryByText(/connect to ZeroSignal from that app again/)).toBeNull()
  })
})

describe('AppAccountsSection reads', () => {
  // The cache outlives the section here (the app's own client does), so what a
  // remount shows is the staleness rules, not an emptied cache.
  const keeping = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

  it('retries the row that failed, not the first row', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_B) throw new Error('boom')
      return live(1_000_000n)
    })
    show()
    const rowB = await screen.findByTestId(`app-account-row-${CARD_B}`, undefined, {
      timeout: 4000,
    })
    await waitFor(() => expect(rowB.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    readAppRow.mockClear()

    fireEvent.click(rowB.querySelector('button')!)
    await waitFor(() => expect(readAppRow).toHaveBeenCalled())
    expect(readAppRow.mock.calls.map((c) => c[0].cardAddress)).not.toContain(CARD_A)
    expect(readAppRow.mock.calls[0][0].cardAddress).toBe(CARD_B)
  })

  it('reads the list again on a remount', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(1_000_000n))
    const first = show(client)
    await screen.findByText('a.example')
    first.unmount()

    loadAppEntries.mockResolvedValue([entry('https://c.example', CARD_B)])
    show(client)
    expect(await screen.findByText('c.example')).toBeTruthy()
  })

  it('reads a row again on a remount', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(1_000_000n))
    const first = show(client)
    const row = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(row.textContent).toContain('$1.00'))
    first.unmount()

    readAppRow.mockResolvedValue(live(4_000_000n))
    show(client)
    await waitFor(() =>
      expect(screen.getByTestId(`app-account-row-${CARD_A}`).textContent).toContain('$4.00'),
    )
  })

  it('does not show one account’s cached balance to another', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const first = show(client)
    const row = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(row.textContent).toContain('$2.50'))
    first.unmount()

    // Same card and tombstone; the signed-in account is the one that changed. Its
    // read never answers, so anything on screen is what the cache handed over.
    session = { client: {}, address: 'OTHER_MAIN', credentialId: 'cred' }
    readAppRow.mockReturnValue(new Promise(() => {}))
    show(client)
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(2))
    expect(screen.getByText('Reading your apps…')).toBeTruthy()
    expect(screen.queryByTestId(`app-account-row-${CARD_A}`)).toBeNull()
    expect(screen.queryByText('$2.50')).toBeNull()
  })

  it('reads a failing row three times, then shows the error', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const row = await screen.findByTestId(`app-account-row-${CARD_A}`, undefined, {
      timeout: 4000,
    })
    await waitFor(() => expect(row.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    expect(readAppRow).toHaveBeenCalledTimes(3)
  })

  it('does not retry a wrong-network read', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    await screen.findByText(/Your Algorand node setting points at another network/)
    await new Promise((r) => setTimeout(r, 700))
    expect(readAppRow).toHaveBeenCalledTimes(1)
  })
})

describe('AppAccountsSection list errors and notes', () => {
  it('offers no retry when the account changed', async () => {
    loadAppEntries.mockRejectedValue(new AccountChangedError())
    show()
    await screen.findByText(/Your ZeroSignal account changed in another tab/)
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('offers a retry for any other list error', async () => {
    loadAppEntries.mockRejectedValue(new Error('idb'))
    show()
    await screen.findByText('Could not read the apps saved on this device.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('keeps the device sentence in the empty state', async () => {
    loadAppEntries.mockResolvedValue([])
    show()
    await screen.findByTestId('app-accounts-empty')
    expect(screen.getByText(/This list is kept on this device\./)).toBeTruthy()
  })

  it('keeps the device sentence when a row shows', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(1_000_000n))
    show()
    await screen.findByTestId(`app-account-row-${CARD_A}`)
    expect(screen.getByText(/This list is kept on this device\./)).toBeTruthy()
  })
})

describe('AppAccountsSection offline', () => {
  const SHORT = { timeout: 2000 }

  it('loads the list and shows its rows', async () => {
    onlineManager.setOnline(false)
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(1_000_000n))
    show()
    expect(await screen.findByText('a.example', undefined, SHORT)).toBeTruthy()
    expect(screen.queryByText('Reading your apps…')).toBeNull()
  })

  it('ends a failing row in its error with a retry', async () => {
    onlineManager.setOnline(false)
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new Error('offline'))
    show()
    const row = await screen.findByTestId(`app-account-row-${CARD_A}`, undefined, SHORT)
    await waitFor(() => expect(row.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('shows the empty state for no records', async () => {
    onlineManager.setOnline(false)
    loadAppEntries.mockResolvedValue([])
    show()
    expect(await screen.findByTestId('app-accounts-empty', undefined, SHORT)).toBeTruthy()
  })
})

describe('AppAccountsSection row structure', () => {
  // jsdom cannot measure layout; this pins what the layout depends on: only
  // short status shares the origin's flex line, sentences sit outside it.
  it('keeps a wrong-network sentence out of the origin’s line', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    const sentence = await screen.findByText(/Your Algorand node setting points at another network/)
    const head = screen.getByTestId(`app-account-row-head-${CARD_A}`)
    expect(head.contains(sentence)).toBe(false)
    expect(head.textContent).toContain('a.example')
    expect(screen.getByTestId(`app-account-row-${CARD_A}`).contains(sentence)).toBe(true)
  })

  it('keeps a live balance in the origin’s line', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(500_000n))
    show()
    const balance = await screen.findByText('$0.50')
    expect(screen.getByTestId(`app-account-row-head-${CARD_A}`).contains(balance)).toBe(true)
  })
})

describe('AppAccountsSection switching an app off', () => {
  const DONE: RevokeOutcome = {
    kind: 'done',
    state: 'off-empty',
    returned: { usdc: 2_500_000n, algo: 730_000n },
  }
  const settle = async (outcome: unknown) => {
    await waitFor(() => expect(runs).toHaveLength(1))
    runs[0].resolve(outcome)
  }

  it('asks first, with the figures and the cost, and Cancel sends nothing', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    const dialog = await screen.findByTestId('revoke-dialog')
    expect(dialog.textContent).toContain('Switch off a.example?')
    expect(dialog.textContent).toContain(
      'The key this app holds stops working at once, and what is in its account comes back to your balance: $2.50 and about 0.63 ALGO.',
    )
    expect(dialog.textContent).toContain(
      'Recording this costs 0.016 ALGO, which does not come back.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 20))
    expect(runs).toHaveLength(0)
  })

  it('offers no Switch off in the dialog when the account is short of ALGO, and says how much', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(
      live(2_500_000n, { kill: { shortfall: 11_001n, record: 15_700n } }),
    )
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    const dialog = await screen.findByTestId('revoke-dialog')
    expect(dialog.textContent).toContain(
      'Your account needs 0.012 more ALGO to switch this app off. Add some, then try again.',
    )
    expect(dialog.querySelectorAll('button')).toHaveLength(1)
    expect(dialog.querySelector('button')?.textContent).toBe('Cancel')
  })

  it('runs on Switch off, shows each stage, and holds every row’s control meanwhile', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(2_500_000n) : row('held'),
    )
    show()
    const rowA = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(rowA.textContent).toContain('Switch off'))
    fireEvent.click(screen.getByRole('button', { name: 'Switch off a.example' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off', hidden: false }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(chainArgs[0]).toMatchObject({
      origin: 'https://a.example',
      generation: 0,
      cardAddress: CARD_A,
      mainAddress: 'MAIN',
      network: 'mainnet',
    })
    expect(within(rowA).getByRole('status').textContent).toBe('Checking…')
    act(() => runs[0].deps.onStage?.('switching-off'))
    expect(within(rowA).getByRole('status').textContent).toBe('Switching off…')
    act(() => runs[0].deps.onStage?.('confirming'))
    expect(within(rowA).getByRole('status').textContent).toBe('Confirming…')
    act(() => runs[0].deps.onStage?.('returning'))
    expect(within(rowA).getByRole('status').textContent).toBe('Getting your money back…')
    const other = screen.getByRole('button', { name: 'Switch off b.example' }) as HTMLButtonElement
    expect(other.disabled).toBe(true)
  })

  it('says what came back, and reads the row again, once the run is done', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    fireEvent.click(
      await within(await screen.findByTestId('revoke-dialog')).findByRole('button', {
        name: 'Switch off',
      }),
    )
    readAppRow.mockClear()
    readAppRow.mockResolvedValue(row('off-empty'))
    await settle(DONE)
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(el.textContent).toContain('$2.50 and 0.73 ALGO came back to your balance.'),
    )
    expect(el.textContent).toContain('Switched off')
    await waitFor(() => expect(readAppRow).toHaveBeenCalled())
    // Shown though the chain now reads it off and empty, and no empty state.
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    expect(el.querySelector('button')).toBeNull()
  })

  it('offers nothing beside a finished run until the row has been read again', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    fireEvent.click(
      await within(await screen.findByTestId('revoke-dialog')).findByRole('button', {
        name: 'Switch off',
      }),
    )
    // The read after the run is held open: until it lands the row's data is
    // the live card from before the run, whose control is Switch off.
    let land: (r: AppRow) => void = () => {}
    readAppRow.mockImplementation(() => new Promise<AppRow>((resolve) => (land = resolve)))
    // A run takes seconds; the test's must not settle in the first read's millisecond.
    await new Promise((r) => setTimeout(r, 5))
    await settle({
      kind: 'finishing',
      state: 'finishing-waiting',
      returned: { usdc: 2_500_000n, algo: 0n },
    } satisfies RevokeOutcome)
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('$2.50 came back to your balance.'))
    expect(within(el).queryByRole('button')).toBeNull()
    // Read again, and the ticket has settled meanwhile: now the row may offer.
    await act(async () => {
      land(row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }))
    })
    await waitFor(() =>
      expect(
        (
          within(el).getByRole('button', {
            name: 'Get the rest back a.example',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    )
  })

  it('shows the failure on the row, and keeps the button when trying again can help', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    runs[0].resolve({ kind: 'refused', reason: 'needs-algo', shortfall: 5_000n })
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(within(el).getByRole('alert').textContent).toBe(
        'Your account needs 0.005 more ALGO to do this. Add some, then try again.',
      ),
    )
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Get the rest back a.example' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    )
  })

  // The record is written: they move only the user's own money to the user.
  it.each<[string, AppRow]>([
    ['finishing-ready', row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } })],
    ['exposed', row('exposed', { usdc: 500_000n })],
  ])('runs Get the rest back on a %s row without a dialog', async (_n, r) => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(r)
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
  })

  // Held: the card is under the user's key, the record unwritten, and the run
  // would pay for it. The app may have put it there; the user never started.
  it('asks first for a held row, saying the account is already under your key', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(
      row('held', {
        usdc: 500_000n,
        backNow: { usdc: 500_000n, algo: 630_000n },
        kill: { shortfall: 0n, record: 15_700n },
      }),
    )
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(el.textContent).toContain(
        'This app’s account is now under your key. Switch it off to get back what is in it.',
      ),
    )
    fireEvent.click(within(el).getByRole('button', { name: 'Switch off a.example' }))
    const dialog = await screen.findByTestId('revoke-dialog')
    expect(dialog.textContent).toContain(
      'This app’s account is already under your key. Switching it off records that, so a new connection from this app gets a new account. What is in its account comes back to your balance: $0.50 and about 0.63 ALGO.',
    )
    expect(dialog.textContent).toContain(
      'Recording this costs 0.016 ALGO, which does not come back.',
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(runs).toHaveLength(0)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }))
    await waitFor(() => expect(runs).toHaveLength(1))
  })

  it('names each row’s button by its app, keeping the words it shows', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A
        ? live(1_000_000n)
        : row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }),
    )
    show()
    const a = await screen.findByRole('button', { name: 'Switch off a.example' })
    const b = await screen.findByRole('button', { name: 'Get the rest back b.example' })
    expect(a.textContent).toBe('Switch off')
    expect(b.textContent).toBe('Get the rest back')
    expect(screen.queryByRole('button', { name: 'Switch off' })).toBeNull()
  })

  it('shows a row waiting on a request with no button', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('finishing-waiting', { backLater: 720_000n }))
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(el.textContent).toContain(
        'Waiting for a request the app started. About 0.72 ALGO is still to come back.',
      ),
    )
    expect(el.textContent).toContain('Switched off')
    expect(el.querySelector('button')).toBeNull()
  })

  it('hides an off-and-empty row, and shows the empty state when it is the only one', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('off-empty'))
    show()
    expect(await screen.findByTestId('app-accounts-empty')).toBeTruthy()
    expect(screen.queryByTestId(`app-account-row-${CARD_A}`)).toBeNull()
  })

  it('shows a run under way after the section is closed and opened again, and starts no second', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }))
    const first = show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    act(() => runs[0].deps.onStage?.('confirming'))
    first.unmount()

    show(client)
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(within(el).getByRole('status').textContent).toBe('Confirming…'))
    expect(within(el).queryByRole('button')).toBeNull()
    expect(runs).toHaveLength(1)
  })

  it('shows only the chain after Settings is closed on a finished run', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }))
    const first = show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    readAppRow.mockResolvedValue(row('off-empty'))
    await settle(DONE)
    await screen.findByText('$2.50 and 0.73 ALGO came back to your balance.')
    first.unmount()

    show(client)
    expect(await screen.findByTestId('app-accounts-empty')).toBeTruthy()
    expect(screen.queryByText(/came back to your balance/)).toBeNull()
  })
})

describe('AppAccountsSection, what a row offers while it is read again', () => {
  it('switches off the generation the device recorded for the app', async () => {
    const e = entry('https://a.example', CARD_A)
    loadAppEntries.mockResolvedValue([{ ...e, app: { ...e.app, generation: 2 } }])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off', hidden: false }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(chainArgs[0]).toMatchObject({ origin: 'https://a.example', generation: 2 })
  })

  // What a row read a moment ago offers may already be out of date.
  it('holds the row’s control while the row is being read again', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    const button = (await screen.findByRole('button', {
      name: 'Switch off a.example',
    })) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    readAppRow.mockReturnValueOnce(new Promise(() => {}))
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-app-row'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(
      (screen.getByRole('button', { name: 'Switch off a.example' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  // The row read hidden once; then the keys could not be derived. Whose card
  // it is, and what it holds, is now unknown, and unknown is never "no apps".
  it('shows no empty state for an entry whose keys failed, over a hidden row read before', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('hidden'))
    show(client)
    await screen.findByTestId('app-accounts-empty')

    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A, false, true)])
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['connect-apps'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    expect(el.textContent).toContain('Couldn’t read this account.')
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
  })
})

describe('AppAccountsSection while rows are first read', () => {
  const CARD_C = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
  const three = () => [
    entry('https://a.example', CARD_A),
    entry('https://b.example', CARD_B),
    entry('https://c.example', CARD_C),
  ]
  // Each card's read is held until the test lands it.
  function holdReads() {
    const held: Record<string, { resolve: (r: AppRow) => void; reject: (e: unknown) => void }> = {}
    readAppRow.mockImplementation(
      ({ cardAddress }) =>
        new Promise<AppRow>((resolve, reject) => (held[cardAddress] = { resolve, reject })),
    )
    return held
  }
  const anyRow = () => document.querySelector('[data-testid^="app-account-row-"]')
  const READING = 'Reading your apps…'
  // The line sits right after the list box, as its next sibling.
  const readingUnder = (box: HTMLElement) => box.nextElementSibling?.textContent === READING

  it('renders no row while no read has landed, and says the apps are being read', async () => {
    loadAppEntries.mockResolvedValue(three())
    holdReads()
    show()
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    expect(screen.getByText(READING)).toBeTruthy()
    expect(anyRow()).toBeNull()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    expect(screen.queryByTestId('app-accounts-list')).toBeNull()
  })

  it('shows a row as its read lands live, and nothing for the reads still out', async () => {
    loadAppEntries.mockResolvedValue(three())
    const held = holdReads()
    show()
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    await act(async () => held[CARD_B].resolve(live(1_000_000n)))
    await waitFor(() =>
      expect(screen.getByTestId(`app-account-row-${CARD_B}`).textContent).toContain('$1.00'),
    )
    expect(screen.queryByTestId(`app-account-row-${CARD_A}`)).toBeNull()
    expect(screen.queryByTestId(`app-account-row-${CARD_C}`)).toBeNull()
    const box = screen.getByTestId('app-accounts-list')
    expect(box.children).toHaveLength(1)
    // More is coming, said under the list, not inside it.
    expect(readingUnder(box)).toBe(true)
    expect(screen.getAllByText(READING)).toHaveLength(1)
  })

  it('drops the line under the list once the last read still out lands', async () => {
    loadAppEntries.mockResolvedValue(three())
    const held = holdReads()
    show()
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    await act(async () => held[CARD_A].resolve(live(1_000_000n)))
    await screen.findByText('$1.00')
    expect(readingUnder(screen.getByTestId('app-accounts-list'))).toBe(true)
    await act(async () => held[CARD_B].resolve(row('hidden')))
    expect(readingUnder(screen.getByTestId('app-accounts-list'))).toBe(true)
    await act(async () => held[CARD_C].resolve(live(2_000_000n)))
    await screen.findByText('$2.00')
    expect(screen.queryByText(READING)).toBeNull()
    expect(screen.getByTestId('app-accounts-list').children).toHaveLength(2)
  })

  it('never shows the line together with the empty state', async () => {
    loadAppEntries.mockResolvedValue(three())
    const held = holdReads()
    const { container } = show()
    let together = 0
    const check = () => {
      if (
        container.querySelector('[data-testid="app-accounts-empty"]') &&
        container.textContent?.includes(READING)
      )
        together++
    }
    const observer = new MutationObserver(check)
    observer.observe(container, { childList: true, subtree: true, characterData: true })
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    for (const card of [CARD_A, CARD_B, CARD_C]) {
      await act(async () => held[card].resolve(row('hidden')))
      check()
    }
    await screen.findByTestId('app-accounts-empty')
    observer.disconnect()
    expect(together).toBe(0)
  })

  it('never renders a row for reads that all land hidden, then shows the empty state', async () => {
    loadAppEntries.mockResolvedValue(three())
    const held = holdReads()
    const { container } = show()
    // Any row added at any moment, however briefly.
    let rowsAdded = 0
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        for (const node of r.addedNodes) {
          if (!(node instanceof Element)) continue
          if (node.matches('[data-testid^="app-account-row-"]')) rowsAdded++
          rowsAdded += node.querySelectorAll('[data-testid^="app-account-row-"]').length
        }
      }
    })
    observer.observe(container, { childList: true, subtree: true })
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    await act(async () => held[CARD_A].resolve(row('hidden')))
    expect(anyRow()).toBeNull()
    expect(screen.getByText(READING)).toBeTruthy()
    expect(screen.queryByTestId('app-accounts-list')).toBeNull()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    await act(async () => held[CARD_B].resolve(row('off-empty')))
    expect(anyRow()).toBeNull()
    expect(screen.getByText(READING)).toBeTruthy()
    expect(screen.queryByTestId('app-accounts-list')).toBeNull()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    await act(async () => held[CARD_C].resolve(row('hidden')))
    expect(await screen.findByTestId('app-accounts-empty')).toBeTruthy()
    expect(screen.queryByText(READING)).toBeNull()
    observer.disconnect()
    expect(rowsAdded).toBe(0)
  })

  it('shows a failed read’s row with Try again while the others are still out', async () => {
    loadAppEntries.mockResolvedValue(three())
    readAppRow.mockImplementation(({ cardAddress }) =>
      cardAddress === CARD_A ? Promise.reject(new Error('boom')) : new Promise<AppRow>(() => {}),
    )
    show()
    const rowA = await screen.findByTestId(`app-account-row-${CARD_A}`, undefined, {
      timeout: 4000,
    })
    expect(rowA.textContent).toContain('Couldn’t read this account.')
    expect(within(rowA).getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(readingUnder(screen.getByTestId('app-accounts-list'))).toBe(true)
    expect(screen.queryByTestId(`app-account-row-${CARD_B}`)).toBeNull()
    expect(screen.queryByTestId(`app-account-row-${CARD_C}`)).toBeNull()
  })

  // Neither is ever read: its query is disabled, so a line waiting on it would
  // stay for good.
  it.each([
    ['mismatched', entry('https://b.example', CARD_B, true)],
    ['unread', entry('https://b.example', CARD_B, false, true)],
  ])('says nothing is still being read beside a %s entry', async (_n, other) => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A), other])
    readAppRow.mockResolvedValue(live(1_000_000n))
    show()
    await screen.findByText('$1.00')
    expect(screen.getByTestId(`app-account-row-${CARD_B}`)).toBeTruthy()
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByText(READING)).toBeNull()
  })

  it('says nothing is still being read once the only read out has failed', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_B) throw new Error('boom')
      return live(1_000_000n)
    })
    show()
    await screen.findByText('$1.00')
    const rowB = await screen.findByTestId(`app-account-row-${CARD_B}`, undefined, {
      timeout: 4000,
    })
    expect(rowB.textContent).toContain('Couldn’t read this account.')
    expect(screen.queryByText(READING)).toBeNull()
  })

  it('keeps a row that has data showing while it is read again', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await screen.findByText('$2.50')
    readAppRow.mockReturnValue(new Promise(() => {}))
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-app-row'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(readAppRow).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId(`app-account-row-${CARD_A}`).textContent).toContain('$2.50')
    expect(screen.queryByText(READING)).toBeNull()
  })
})

// A failed read again says only that: what the row read before, and a run's
// line, may no longer hold, and must not stand beside "Couldn’t read".
describe('AppAccountsSection, a row whose read again fails', () => {
  it('shows the failure and Try again, not its old balance', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await screen.findByText('$2.50')
    readAppRow.mockRejectedValue(new Error('boom'))
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-app-row'] })
    })
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    expect(within(el).getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(el.textContent).not.toContain('$2.50')
    expect(within(el).queryByRole('button', { name: 'Switch off a.example' })).toBeNull()
  })

  it('shows the failure and Try again, not a run’s line or its side status', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    // The read after the run fails.
    readAppRow.mockRejectedValue(new Error('boom'))
    await act(async () =>
      runs[0].resolve({
        kind: 'done',
        state: 'off-empty',
        returned: { usdc: 2_500_000n, algo: 730_000n },
      } satisfies RevokeOutcome),
    )
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    expect(within(el).getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(el.textContent).not.toContain('came back to your balance')
    expect(el.textContent).not.toContain('Switched off')
  })
})

// Most records on a device are of apps switched off and emptied. A failed read
// cannot say so, but this device's last read did (../off-empty-cards): those are
// counted in one line, and only what may hold something draws a row.
describe('AppAccountsSection, accounts that were switched off and empty when last read', () => {
  const CARD_C = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
  const LINE = 'app-accounts-unread-off-empty'
  const remembered = () => [...readOffEmptyCards('mainnet', 'MAIN')].sort()
  const failReads = (...cards: string[]) =>
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cards.includes(cardAddress)) throw new Error('boom')
      return live(2_500_000n)
    })

  it('remembers a card read as switched off and empty', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('off-empty'))
    show()
    await screen.findByTestId('app-accounts-empty')
    expect(remembered()).toEqual([CARD_A])
  })

  // Empty but not switched off: an approval can fund it again, so its failed
  // read must keep the row that names the app.
  it('draws the row of a card last read as empty but not switched off', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(2_500_000n) : row('hidden'),
    )
    show(client)
    await screen.findByText('$2.50')
    expect(remembered()).toEqual([])
    failReads(CARD_B)
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-app-row'] })
    })
    const rowB = await screen.findByTestId(`app-account-row-${CARD_B}`, {}, { timeout: 4000 })
    expect(rowB.textContent).toContain('b.example')
    expect(rowB.textContent).toContain('Couldn’t read this account.')
    expect(screen.queryByTestId(LINE)).toBeNull()
  })

  it('does not look the list up while no read has failed', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    await screen.findByText('$2.50')
    // Once, for the write after the read that succeeded; never for a render.
    expect(
      getItem.mock.calls.filter(([key]) => key.startsWith('zs-connect-off-empty')),
    ).toHaveLength(1)
    getItem.mockRestore()
  })

  it('forgets a card that reads as holding something, and shows its row', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('$2.50'))
    expect(remembered()).toEqual([])
    expect(screen.queryByTestId(LINE)).toBeNull()
  })

  it('counts them in one line under the rows when their first read fails', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty')
    noteCardRead('mainnet', 'MAIN', CARD_C, 'off-empty')
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
      entry('https://c.example', CARD_C),
    ])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const line = await screen.findByTestId(LINE, {}, { timeout: 4000 })
    await waitFor(
      () =>
        expect(line.textContent).toContain(
          'Couldn’t read 2 app accounts that are switched off. They were empty the last time this device read them.',
        ),
      { timeout: 4000 },
    )
    // The one that was never read as empty keeps its own row.
    const rowA = screen.getByTestId(`app-account-row-${CARD_A}`)
    expect(rowA.textContent).toContain('Couldn’t read this account.')
    expect(screen.queryByTestId(`app-account-row-${CARD_B}`)).toBeNull()
    expect(screen.queryByTestId(`app-account-row-${CARD_C}`)).toBeNull()
    // A failed read says nothing of the card, so the list keeps both.
    expect(remembered()).toEqual([CARD_B, CARD_C])
  })

  it('shows the line alone, never the empty state, when no row is left', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const line = await screen.findByTestId(LINE, {}, { timeout: 4000 })
    expect(line.textContent).toContain(
      'Couldn’t read 1 app account that is switched off. It was empty the last time this device read it.',
    )
    expect(screen.queryByTestId('app-accounts-list')).toBeNull()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    expect(screen.queryByText('Reading your apps…')).toBeNull()
  })

  it('keeps Reading… beside the line while another first read is out', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(({ cardAddress }) =>
      cardAddress === CARD_A ? Promise.reject(new Error('boom')) : new Promise(() => {}),
    )
    show()
    await screen.findByTestId(LINE, {}, { timeout: 4000 })
    expect(screen.getByText('Reading your apps…')).toBeTruthy()
  })

  it('says why, with no row to say it: the node is on another network', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    const line = await screen.findByTestId(LINE)
    expect(line.textContent).toContain(
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
    )
    expect(line.textContent).not.toContain('empty the last time')
  })

  it('leaves the reason to the row above when there is one', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty')
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    const line = await screen.findByTestId(LINE)
    expect(line.textContent).toContain('Couldn’t read 1 app account that is switched off.')
    expect(line.textContent).not.toContain('node setting')
    expect(screen.getByTestId(`app-account-row-${CARD_A}`).textContent).toContain(
      'Your Algorand node setting points at another network.',
    )
  })

  it('reads only those accounts again on its Try again, and drops the line when they read', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty')
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const line = await screen.findByTestId(LINE, {}, { timeout: 4000 })
    await screen.findByTestId(`app-account-row-${CARD_A}`, {}, { timeout: 4000 })
    readAppRow.mockClear()
    readAppRow.mockResolvedValue(row('off-empty'))
    fireEvent.click(within(line).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByTestId(LINE)).toBeNull())
    expect(readAppRow.mock.calls.map(([a]) => a.cardAddress)).toEqual([CARD_B])
    expect(screen.getByTestId(`app-account-row-${CARD_A}`).textContent).toContain(
      'Couldn’t read this account.',
    )
  })

  it('takes a row read as empty in this session out of the list when its next read fails', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(2_500_000n) : row('off-empty'),
    )
    show(client)
    await screen.findByText('$2.50')
    failReads(CARD_B)
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-app-row'] })
    })
    const line = await screen.findByTestId(LINE, {}, { timeout: 4000 })
    expect(line.textContent).toContain('Couldn’t read 1 app account that is switched off.')
    expect(screen.queryByTestId(`app-account-row-${CARD_B}`)).toBeNull()
    expect(screen.getByTestId(`app-account-row-${CARD_A}`).textContent).toContain('$2.50')
  })

  // The row a run just finished on stays where the user saw it: its failed
  // read shows on the row, as before, though the card is now remembered.
  it('keeps the row of a run finished in this session, its failed read on it', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } }))
    show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    readAppRow.mockResolvedValue(row('off-empty'))
    await act(async () =>
      runs[0].resolve({
        kind: 'done',
        state: 'off-empty',
        returned: { usdc: 0n, algo: 730_000n },
      } satisfies RevokeOutcome),
    )
    await waitFor(() => expect(remembered()).toEqual([CARD_A]))
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('came back to your balance'))
    readAppRow.mockRejectedValue(new Error('boom'))
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-app-row'] })
    })
    await waitFor(() => expect(el.textContent).toContain('Couldn’t read this account.'), {
      timeout: 4000,
    })
    expect(screen.queryByTestId(LINE)).toBeNull()
  })

  // Keys that no longer match, or could not be derived, say the card may not
  // be this account's at all: that outranks what an old read remembered.
  it.each([
    ['do not match', true, false, 'Couldn’t check this app’s account.'],
    ['could not be derived', false, true, 'Couldn’t read this account.'],
  ])('draws the row of a card whose keys %s', async (_what, mismatch, unread, sentence) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new Error('boom'))
    show(client)
    await screen.findByTestId(LINE, {}, { timeout: 4000 })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A, mismatch, unread)])
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['connect-apps'] })
    })
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    expect(el.textContent).toContain(sentence)
    expect(screen.queryByTestId(LINE)).toBeNull()
  })

  it('goes by this account’s list and this network’s only', async () => {
    noteCardRead('testnet', 'MAIN', CARD_A, 'off-empty')
    noteCardRead('mainnet', 'OTHER', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`, {}, { timeout: 4000 })
    expect(el.textContent).toContain('Couldn’t read this account.')
    expect(screen.queryByTestId(LINE)).toBeNull()
  })
})

describe('RevokeDialog', () => {
  // Nothing to say, so nothing to confirm: an open with no row shows no dialog.
  it('renders nothing for no row, even when asked to open', () => {
    render(
      <RevokeDialog
        open
        onOpenChange={() => {}}
        originLabel="a.example"
        row={null}
        onConfirm={() => {}}
      />,
    )
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })
})

describe('AppAccountsSection switch-off dialog and a list read again', () => {
  it('stays open when the list is read again under it with a record changed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let seen = 0
    // A changed record (another tab saw the app again) is a new object, which
    // the query's structural sharing cannot keep.
    loadAppEntries.mockImplementation(async () => {
      const e = entry('https://a.example', CARD_A)
      return [{ ...e, app: { ...e.app, seenAt: ++seen } }]
    })
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    await screen.findByTestId('revoke-dialog')
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['connect-apps'] })
      // The query tells its observers on a later tick.
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(loadAppEntries).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('revoke-dialog').textContent).toContain('Switch off a.example?')
  })

  // Hidden while its entry is gone, the dialog would otherwise come back by
  // itself when a later read brought the entry back.
  it('stays closed once a read drops its entry, though a later read brings it back', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    await screen.findByTestId('revoke-dialog')

    loadAppEntries.mockResolvedValue([])
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['connect-apps'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())

    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['connect-apps'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    await screen.findByRole('button', { name: 'Switch off a.example' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    expect(runs).toHaveLength(0)
  })
})

// The dialog is opened on one network and one account. The twin row in another
// network's list, and the row read again for another account, are not what it
// was opened for: either move closes it for good.
describe('AppAccountsSection switch-off dialog and the node setting or session moving', () => {
  const tree = (client: QueryClient) => (
    <QueryClientProvider client={client}>
      <AppAccountsSection />
    </QueryClientProvider>
  )

  it('shows the figures of the row Switch off was pressed on', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      live(cardAddress === CARD_A ? 2_500_000n : 1_000_000n),
    )
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off b.example' }))
    const dialog = await screen.findByTestId('revoke-dialog')
    expect(dialog.textContent).toContain('Switch off b.example?')
    expect(dialog.textContent).toContain('$1.00 and about 0.63 ALGO')
    expect(dialog.textContent).not.toContain('$2.50')
  })

  it('is gone once Switch off is confirmed', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    const dialog = await screen.findByTestId('revoke-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())
  })

  it('closes for good when the node setting moves to another network with a twin entry, and starts nothing', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const view = render(tree(client))
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    await screen.findByTestId('revoke-dialog')

    const twin = entry('https://a.example', CARD_A)
    loadAppEntries.mockResolvedValue([{ ...twin, app: { ...twin.app, network: 'testnet' } }])
    readAppRow.mockResolvedValue(live(9_000_000n))
    algodNetwork = 'testnet'
    view.rerender(tree(client))
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())
    // The twin row is there, and the dialog is not opened over it.
    await screen.findByText('$9.00')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()

    algodNetwork = 'mainnet'
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    view.rerender(tree(client))
    await screen.findByText('$2.50')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    expect(runs).toHaveLength(0)
  })

  it('closes for good when the session’s account changes, and does not reopen when it changes back', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const view = render(tree(client))
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    await screen.findByTestId('revoke-dialog')

    // The other account's list still holds the card, read with its figures.
    readAppRow.mockResolvedValue(live(9_000_000n))
    session = { ...session, address: 'OTHER_MAIN' }
    view.rerender(tree(client))
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())
    await waitFor(() =>
      expect(loadAppEntries).toHaveBeenLastCalledWith(
        expect.objectContaining({ mainAddress: 'OTHER_MAIN' }),
      ),
    )
    await screen.findByText('$9.00')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()

    readAppRow.mockResolvedValue(live(2_500_000n))
    session = { ...session, address: 'MAIN' }
    view.rerender(tree(client))
    await screen.findByText('$2.50')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    expect(runs).toHaveLength(0)
  })

  // Same account and network, a new session object (the worker client and
  // signer handed out again): the run gets what Switch off was pressed with.
  it('runs with the arguments captured when Switch off was pressed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const view = render(tree(client))
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    await screen.findByTestId('revoke-dialog')

    const opened = { client: session.client, sign: session.sign }
    session = { ...session, client: {}, sign: vi.fn() }
    view.rerender(tree(client))
    const dialog = await screen.findByTestId('revoke-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(chainArgs[0]).toMatchObject({
      origin: 'https://a.example',
      generation: 0,
      cardAddress: CARD_A,
      mainAddress: 'MAIN',
      network: 'mainnet',
    })
    const ran = chainArgs[0] as { client: unknown; sign: unknown }
    expect(ran.client).toBe(opened.client)
    expect(ran.sign).toBe(opened.sign)
  })
})

const HELD = 370_000n
// $12.00 the account can spend, past its emergency reserve, and ALGO enough
// that no conversion is needed.
const SNAPSHOT: FundSnapshot = {
  network: 'mainnet',
  generation: 0,
  main: {
    address: 'MAIN',
    balance: 2_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: FIXED_MIN_USDC_RESERVE_MICROUSDC + 12_000_000n,
    escrowOptedIn: true,
    round: 50_000n,
  },
  card: {
    address: CARD_A,
    balance: 481_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: HELD,
    escrowOptedIn: true,
    round: 50_000n,
  },
  cardClass: 'live',
  deposit: { algoBalance: 483_700n, openTickets: 0n },
  ticketMbr: 115_300n,
  quotaDue: 0n,
  minFee: 1_000n,
  algoUsdPrice: null,
}

describe('AppAccountsSection topping an app up', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
    readSnapshot.mockResolvedValue(SNAPSHOT)
  })

  async function openDialog(over: { rows?: AppEntry[]; read?: AppRow } = {}) {
    loadAppEntries.mockResolvedValue(over.rows ?? [entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(over.read ?? live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    return dialog
  }

  const amountField = (dialog: HTMLElement) =>
    within(dialog).getByLabelText('Add') as HTMLInputElement
  const topUpButton = (dialog: HTMLElement) =>
    within(dialog).getByRole('button', { name: 'Top up' }) as HTMLButtonElement

  it('opens from a live row, showing the balance, an empty field and the limit', async () => {
    const dialog = await openDialog()
    expect(within(dialog).getByText('Top up a.example')).toBeTruthy()
    expect(amountField(dialog).value).toBe('')
    expect(within(dialog).getByText('Up to $12.00')).toBeTruthy()
    expect(topUpButton(dialog).disabled).toBe(true)
    // Read through the run's own pinned deps, for the row's card.
    expect(fundArgs[0]).toMatchObject({
      origin: 'https://a.example',
      mainAddress: 'MAIN',
      pin: { network: 'mainnet', generation: 0, cardAddress: CARD_A },
    })
  })

  it('refuses an amount past the limit, and says so', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '12.01' } })
    expect(
      within(dialog).getByText('That is more than your account can give this app.'),
    ).toBeTruthy()
    expect(topUpButton(dialog).disabled).toBe(true)
    // The limit itself is allowed.
    fireEvent.change(amountField(dialog), { target: { value: '12' } })
    expect(within(dialog).queryByText(/more than your account can give/)).toBeNull()
    expect(topUpButton(dialog).disabled).toBe(false)
  })

  it('says when what is typed is not an amount', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: 'five' } })
    expect(within(dialog).getByText('Enter an amount in dollars.')).toBeTruthy()
    expect(topUpButton(dialog).disabled).toBe(true)
  })

  it('starts nothing on Cancel', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())
    await new Promise((r) => setTimeout(r, 20))
    expect(topUps).toHaveLength(0)
  })

  // The cost card sits inside the amount's form, where a button with no type
  // is a submit button: Details would start a top-up nobody confirmed.
  it('opens Details without starting the top-up', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Details' }))
    expect(await within(dialog).findByText('To the app')).toBeTruthy()
    // A started run closes the dialog and reaches the store a tick later.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByTestId('top-up-dialog')).not.toBeNull()
    expect(topUpButton(dialog).disabled).toBe(false)
    expect(topUps).toHaveLength(0)
  })

  it('tops up with the amount typed and the figures shown as its ceiling, then shows the run on the row', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '5' } })
    const price = priceFunding(SNAPSHOT, null, HELD + 5_000_000n)
    expect(within(dialog).getByText(costSummary(price, null).total)).toBeTruthy()
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())
    await waitFor(() => expect(topUps).toHaveLength(1))
    const { args } = topUps[0]
    expect(args.addUsdc).toBe(5_000_000n)
    expect(args.ceiling).toEqual({
      algoFromMain: price.plan.algoFromMain,
      usdcToCard: price.plan.usdcFromMain,
      swapUsdc: price.swapUsdc,
    })
    expect(args.ceiling.usdcToCard).toBe(5_000_000n)
    expect(args).toMatchObject({
      origin: 'https://a.example',
      network: 'mainnet',
      rail: 'algorand',
    })

    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    expect(within(el).getByRole('status').textContent).toBe('Checking…')
    expect(within(el).queryByRole('button')).toBeNull()
    for (const [stage, label] of [
      ['swapping', 'Getting ALGO…'],
      ['confirming', 'Confirming…'],
      ['funding', 'Sending…'],
    ] as const) {
      act(() => args.onStage?.(stage))
      expect(within(el).getByRole('status').textContent).toBe(label)
    }

    readAppRow.mockClear()
    readAppRow.mockResolvedValue(live(HELD + 5_000_000n))
    await act(async () => topUps[0].resolve({ kind: 'added', usdc: 5_000_000n, converted: false }))
    await waitFor(() => expect(el.textContent).toContain('Added $5.00.'))
    await waitFor(() => expect(readAppRow).toHaveBeenCalled())
    await waitFor(() => expect(el.textContent).toContain('$5.37'))
  })

  // Its quota box paid for, a card funded for two slots is short two slots'
  // ALGO: the total says so before Top up, and the run is held to it.
  it('shows a card funded for two slots the ALGO its pool lacks, and holds the run to it', async () => {
    readSnapshot.mockResolvedValue({
      ...SNAPSHOT,
      deposit: { algoBalance: 2n * 115_300n, openTickets: 0n },
    })
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '5' } })
    // 230,600 to the card and four fees: 234,600 µALGO, rounded up.
    expect(within(dialog).getByText('$5.00 and 0.235 ALGO')).toBeTruthy()
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    expect(topUps[0].args.addUsdc).toBe(5_000_000n)
    expect(topUps[0].args.ceiling).toEqual({
      algoFromMain: 234_600n,
      usdcToCard: 5_000_000n,
      swapUsdc: 0n,
    })
  })

  it('shows a failure on the row, with Top up back once the row is read again', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    await act(async () =>
      topUps[0].resolve({ kind: 'refused', reason: 'costs-more', converted: false }),
    )
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(within(el).getByRole('alert').textContent).toBe(
        'The cost changed before this was sent, so nothing was sent. Check it and try again.',
      ),
    )
    await waitFor(() =>
      expect(
        (within(el).getByRole('button', { name: 'Top up a.example' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    )
  })

  it('holds every row’s controls while a top-up runs, Switch off included', async () => {
    const dialog = await openDialog({
      rows: [entry('https://a.example', CARD_A), entry('https://b.example', CARD_B)],
    })
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    const rowB = screen.getByTestId(`app-account-row-${CARD_B}`)
    const buttons = within(rowB).getAllByRole('button') as HTMLButtonElement[]
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Top up b.example',
      'Switch off b.example',
    ])
    expect(buttons.every((b) => b.disabled)).toBe(true)
    // The other row's Switch off would start nothing either.
    fireEvent.click(buttons[1])
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
  })

  it('holds every row’s Top up while a switch-off runs', async () => {
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      entry('https://b.example', CARD_B),
    ])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(HELD) : row('held'),
    )
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off b.example' }))
    fireEvent.click(
      await within(await screen.findByTestId('revoke-dialog')).findByRole('button', {
        name: 'Switch off',
      }),
    )
    await waitFor(() => expect(runs).toHaveLength(1))
    const top = screen.getByRole('button', { name: 'Top up a.example' }) as HTMLButtonElement
    expect(top.disabled).toBe(true)
    fireEvent.click(top)
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()
  })

  it('offers nothing beside a settled top-up until the row has been read again', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    let land: (r: AppRow) => void = () => {}
    readAppRow.mockImplementation(() => new Promise<AppRow>((resolve) => (land = resolve)))
    // A run takes seconds; the test's must not settle in the first read's millisecond.
    await new Promise((r) => setTimeout(r, 5))
    await act(async () => topUps[0].resolve({ kind: 'added', usdc: 1_000_000n, converted: false }))
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(el.textContent).toContain('Added $1.00.'))
    // The balance beside it is still the one from before the top-up.
    expect(within(el).queryByRole('button')).toBeNull()
    await act(async () => land(live(HELD + 1_000_000n)))
    await waitFor(() =>
      expect(
        (within(el).getByRole('button', { name: 'Top up a.example' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    )
  })

  it('shows a pinned read’s refusal in the dialog, with no form and no retry', async () => {
    readSnapshot.mockRejectedValue(new PinnedCardError('switched-off'))
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    expect(
      await within(dialog).findByText(
        'This app has been switched off, so its account can’t be topped up.',
      ),
    ).toBeTruthy()
    expect(within(dialog).queryByLabelText('Add')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Top up' })).toBeNull()
  })

  // No retry gets past a node on another network: the setting has to change.
  it('says a node on another network is the cause, in the dialog, with no retry', async () => {
    readSnapshot.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    expect(
      await within(dialog).findByText(
        'Your Algorand node setting points at another network. Change it in Settings, then try again.',
      ),
    ).toBeTruthy()
    expect(within(dialog).queryByText('Could not read this app’s account.')).toBeNull()
    expect(within(dialog).queryByLabelText('Add')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('offers Try again for a read that failed for no known reason, and reads again', async () => {
    readSnapshot.mockRejectedValueOnce(new Error('blink'))
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Could not read this app’s account.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByText('Its account has $0.37 in it.')).toBeTruthy()
  })

  it('reads again on each open, and keeps an earlier open’s late answer out', async () => {
    let late: (s: FundSnapshot) => void = () => {}
    readSnapshot.mockImplementationOnce(() => new Promise<FundSnapshot>((r) => (late = r)))
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    let dialog = await screen.findByTestId('top-up-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Top up a.example' }))
    dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    await act(async () => late({ ...SNAPSHOT, card: { ...SNAPSHOT.card, usdc: 9_000_000n } }))
    expect(within(dialog).getByText('Its account has $0.37 in it.')).toBeTruthy()
  })

  it('offers no Top up to an origin off the list, says why, and keeps Switch off', async () => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://other.example')
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(el.textContent).toContain(
        'This app can no longer connect to ZeroSignal, so its account can’t be topped up.',
      ),
    )
    expect(within(el).queryByRole('button', { name: 'Top up a.example' })).toBeNull()
    expect(within(el).getByRole('button', { name: 'Switch off a.example' })).toBeTruthy()
  })

  // A card's address is the same on every network. The dialog priced the
  // mainnet card; the twin in the testnet list is not that card.
  it('closes for good when the node setting moves to another network, and starts nothing', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const tree = () => (
      <QueryClientProvider client={client}>
        <AppAccountsSection />
      </QueryClientProvider>
    )
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    const view = render(tree())
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    fireEvent.change(amountField(dialog), { target: { value: '5' } })

    const twin = entry('https://a.example', CARD_A)
    loadAppEntries.mockResolvedValue([{ ...twin, app: { ...twin.app, network: 'testnet' } }])
    algodNetwork = 'testnet'
    view.rerender(tree())
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())
    // The twin row is there, and its own dialog is not opened in place of this one.
    await screen.findByRole('button', { name: 'Top up a.example' })
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()

    algodNetwork = 'mainnet'
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    view.rerender(tree())
    await screen.findByRole('button', { name: 'Top up a.example' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()
    expect(topUps).toHaveLength(0)
  })

  it('opens the dialog for the row clicked, and runs for that row’s card', async () => {
    const b = entry('https://b.example', CARD_B)
    loadAppEntries.mockResolvedValue([
      entry('https://a.example', CARD_A),
      { ...b, app: { ...b.app, generation: 2 } },
    ])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Top up b.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    expect(within(dialog).getByText('Top up b.example')).toBeTruthy()
    await within(dialog).findByText('Its account has $0.37 in it.')
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    expect(topUps[0].args.origin).toBe('https://b.example')
    const pinnedToB = {
      origin: 'https://b.example',
      pin: { network: 'mainnet', generation: 2, cardAddress: CARD_B },
    }
    // The dialog's read, and the run's deps.
    expect(fundArgs[0]).toMatchObject(pinnedToB)
    expect(fundArgs.at(-1)).toMatchObject(pinnedToB)
    expect(
      within(screen.getByTestId(`app-account-row-${CARD_B}`)).getByRole('status').textContent,
    ).toBe('Checking…')
  })

  // The section renders a Solana passkey nothing to top up, but the rail can
  // change between that render and the click: the run is told the rail as it
  // is then, and refuses a Solana one itself.
  it('runs with the rail the passkey pays on when Top up is pressed', async () => {
    const dialog = await openDialog()
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    rail = 'solana'
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    expect(topUps[0].args.rail).toBe('solana')
  })

  it('shows a top-up’s result over an older switch-off failure on the same card', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off a.example' }))
    fireEvent.click(
      await within(await screen.findByTestId('revoke-dialog')).findByRole('button', {
        name: 'Switch off',
      }),
    )
    await waitFor(() => expect(runs).toHaveLength(1))
    await act(async () =>
      runs[0].resolve({ kind: 'refused', reason: 'needs-algo', shortfall: 5_000n }),
    )
    const el = screen.getByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() => expect(within(el).getByRole('alert').textContent).toContain('more ALGO'))
    await waitFor(() =>
      expect(
        (within(el).getByRole('button', { name: 'Top up a.example' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    )
    fireEvent.click(within(el).getByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))
    // Settled a few ms after the switch-off, as any real run is.
    await new Promise((r) => setTimeout(r, 5))
    await act(async () => topUps[0].resolve({ kind: 'added', usdc: 1_000_000n, converted: false }))
    await waitFor(() => expect(el.textContent).toContain('Added $1.00.'))
    expect(within(el).queryByRole('alert')).toBeNull()
  })

  // One origin on the machine is every app run on that port: never on mainnet,
  // whatever the list says.
  it('offers no Top up to a local origin on mainnet, under a list allowing any', async () => {
    loadAppEntries.mockResolvedValue([entry('http://localhost:5173', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show()
    const el = await screen.findByTestId(`app-account-row-${CARD_A}`)
    await waitFor(() =>
      expect(el.textContent).toContain(
        'This app can no longer connect to ZeroSignal, so its account can’t be topped up.',
      ),
    )
    expect(within(el).queryByRole('button', { name: /^Top up/ })).toBeNull()
    expect(
      within(el).getByRole('button', { name: 'Switch off http://localhost:5173' }),
    ).toBeTruthy()
  })

  // Moved away and back before the other network's list loads: nothing on
  // the way said the entry was gone, yet the dialog priced a card on a node
  // setting that has since changed under it.
  it('stays closed once the setting moves, though it moves back before the other list loads', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => (
      <QueryClientProvider client={client}>
        <AppAccountsSection />
      </QueryClientProvider>
    )
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    const view = render(tree())
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    await within(await screen.findByTestId('top-up-dialog')).findByText(
      'Its account has $0.37 in it.',
    )

    loadAppEntries.mockReturnValue(new Promise(() => {}))
    algodNetwork = 'testnet'
    view.rerender(tree())
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())

    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    algodNetwork = 'mainnet'
    view.rerender(tree())
    await screen.findByRole('button', { name: 'Top up a.example' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()
    expect(topUps).toHaveLength(0)
  })

  // Hidden while its entry is gone, the dialog would otherwise come back by
  // itself when a later read brought the entry back.
  it('stays closed once a read drops its entry, though a later read brings it back', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    await screen.findByTestId('top-up-dialog')

    loadAppEntries.mockResolvedValue([])
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['connect-apps'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())

    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['connect-apps'] })
      await new Promise((r) => setTimeout(r, 20))
    })
    await screen.findByRole('button', { name: 'Top up a.example' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()
    expect(topUps).toHaveLength(0)
  })

  it('reads the run’s network’s row again when it settles, though the setting has moved since', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => (
      <QueryClientProvider client={client}>
        <AppAccountsSection />
      </QueryClientProvider>
    )
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    const view = render(tree())
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    fireEvent.change(amountField(dialog), { target: { value: '1' } })
    fireEvent.click(topUpButton(dialog))
    await waitFor(() => expect(topUps).toHaveLength(1))

    algodNetwork = 'testnet'
    view.rerender(tree())
    const invalidated = vi.spyOn(client, 'invalidateQueries')
    await act(async () => topUps[0].resolve({ kind: 'added', usdc: 1_000_000n, converted: false }))
    await waitFor(() =>
      expect(invalidated).toHaveBeenCalledWith({
        queryKey: ['connect-app-row', 'mainnet', CARD_A],
      }),
    )
    expect(invalidated).not.toHaveBeenCalledWith({
      queryKey: ['connect-app-row', 'testnet', CARD_A],
    })
  })

  // Another tab signs in as another account under an open dialog. The list
  // read again for that account still holds the card, but the dialog priced
  // the first account's: it closes for good, whichever way the session moves.
  it('closes for good when the session’s account changes, and does not reopen when it changes back', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = () => (
      <QueryClientProvider client={client}>
        <AppAccountsSection />
      </QueryClientProvider>
    )
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(live(HELD))
    const view = render(tree())
    fireEvent.click(await screen.findByRole('button', { name: 'Top up a.example' }))
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    fireEvent.change(amountField(dialog), { target: { value: '1' } })

    session = { ...session, address: 'OTHER_MAIN' }
    view.rerender(tree())
    await waitFor(() => expect(screen.queryByTestId('top-up-dialog')).toBeNull())
    await waitFor(() =>
      expect(loadAppEntries).toHaveBeenLastCalledWith(
        expect.objectContaining({ mainAddress: 'OTHER_MAIN' }),
      ),
    )
    await screen.findByRole('button', { name: 'Top up a.example' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()

    session = { ...session, address: 'MAIN' }
    view.rerender(tree())
    await screen.findByRole('button', { name: 'Top up a.example' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()
    expect(topUps).toHaveLength(0)
  })

  it('offers no Top up on a row that is not live', async () => {
    loadAppEntries.mockResolvedValue([entry('https://a.example', CARD_A)])
    readAppRow.mockResolvedValue(row('held'))
    show()
    await screen.findByRole('button', { name: 'Switch off a.example' })
    expect(screen.queryByRole('button', { name: 'Top up a.example' })).toBeNull()
  })
})

interface Deferred {
  resolve: (s: FundSnapshot) => void
  reject: (e: unknown) => void
}

describe('TopUpDialog', () => {
  const ARGS = {
    origin: 'https://a.example',
    generation: 0,
    cardAddress: CARD_A,
    mainAddress: 'MAIN',
    credentialId: 'cred',
    network: 'mainnet' as const,
    client: {} as never,
    sign: async () => new Uint8Array(64),
  }

  // What it priced is what the run gets: args handed in by a later render
  // (another network, another session) must not reach the run.
  it('confirms with the card and session it read with, not with later props', async () => {
    readSnapshot.mockResolvedValue(SNAPSHOT)
    const onConfirm = vi.fn()
    const view = render(
      <TopUpDialog
        open
        onOpenChange={() => {}}
        originLabel="a.example"
        fund={ARGS}
        onConfirm={onConfirm}
      />,
    )
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Its account has $0.37 in it.')
    view.rerender(
      <TopUpDialog
        open
        onOpenChange={() => {}}
        originLabel="a.example"
        fund={{ ...ARGS, network: 'testnet', mainAddress: 'OTHER', credentialId: 'other' }}
        onConfirm={onConfirm}
      />,
    )
    fireEvent.change(within(dialog).getByLabelText('Add'), { target: { value: '5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Top up' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm.mock.calls[0][0].fund).toBe(ARGS)
    expect(onConfirm.mock.calls[0][0].addUsdc).toBe(5_000_000n)
    expect(readSnapshot).toHaveBeenCalledTimes(1)
  })

  function renderDialog(onConfirm = vi.fn(), strict = false) {
    const dialog = (
      <TopUpDialog
        open
        onOpenChange={() => {}}
        originLabel="a.example"
        fund={ARGS}
        onConfirm={onConfirm}
      />
    )
    render(strict ? <StrictMode>{dialog}</StrictMode> : dialog)
    return onConfirm
  }
  const field = () => screen.getByLabelText('Add') as HTMLInputElement
  const topUp = () => screen.getByRole('button', { name: 'Top up' }) as HTMLButtonElement

  // Mainnet, and an account short of ALGO: the group needs a conversion first.
  it('hands the run the conversion it showed, with the rest of the ceiling', async () => {
    const short = { ...SNAPSHOT, main: { ...SNAPSHOT.main, balance: 480_000n } }
    readSnapshot.mockResolvedValue(short)
    quoteSwap.mockResolvedValue(200_000n)
    const onConfirm = renderDialog()
    await screen.findByText('Its account has $0.37 in it.')
    fireEvent.change(field(), { target: { value: '1' } })
    const price = priceFunding(short, 200_000n, HELD + 1_000_000n)
    expect(price.swapUsdc > 0n).toBe(true)
    expect(price.refusal).toBeNull()
    expect(screen.getByText(costSummary(price, null).total)).toBeTruthy()
    fireEvent.click(topUp())
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm.mock.calls[0][0].ceiling).toEqual({
      algoFromMain: price.plan.algoFromMain,
      usdcToCard: price.plan.usdcFromMain,
      swapUsdc: price.swapUsdc,
    })
  })

  it('confirms nothing for an amount of nothing, by button or by Enter', async () => {
    readSnapshot.mockResolvedValue(SNAPSHOT)
    const onConfirm = renderDialog()
    await screen.findByText('Its account has $0.37 in it.')
    fireEvent.change(field(), { target: { value: '0' } })
    expect(topUp().disabled).toBe(true)
    fireEvent.submit(field().closest('form')!)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('confirms nothing for an amount past the limit submitted with Enter', async () => {
    readSnapshot.mockResolvedValue(SNAPSHOT)
    const onConfirm = renderDialog()
    await screen.findByText('Its account has $0.37 in it.')
    fireEvent.change(field(), { target: { value: '12.01' } })
    expect(screen.getByText('That is more than your account can give this app.')).toBeTruthy()
    fireEvent.submit(field().closest('form')!)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  // StrictMode mounts, unmounts and mounts again: two reads, the first one
  // dropped. It answering last must not replace the second's answer.
  it.each([
    [
      'an answer',
      (late: Deferred) =>
        late.resolve({ ...SNAPSHOT, card: { ...SNAPSHOT.card, usdc: 9_000_000n } }),
    ],
    ['a failure', (late: Deferred) => late.reject(new Error('blink'))],
  ] as const)('keeps the newer read when an older one ends late with %s', async (_n, end) => {
    let late: Deferred = { resolve: () => {}, reject: () => {} }
    readSnapshot
      .mockImplementationOnce(
        () => new Promise<FundSnapshot>((resolve, reject) => (late = { resolve, reject })),
      )
      .mockResolvedValue(SNAPSHOT)
    renderDialog(vi.fn(), true)
    await screen.findByText('Its account has $0.37 in it.')
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    await act(async () => end(late))
    expect(screen.getByText('Its account has $0.37 in it.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('offers Try again when the price could not be had', async () => {
    readSnapshot.mockRejectedValue(new QuoteFailedError(new Error('router 503')))
    renderDialog()
    expect(
      await screen.findByText('Could not get a price for converting USDC to ALGO. Try again.'),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('offers no Try again when the session is another account’s', async () => {
    readSnapshot.mockRejectedValue(new AccountChangedError())
    renderDialog()
    expect(
      await screen.findByText(
        'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      ),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })
})
