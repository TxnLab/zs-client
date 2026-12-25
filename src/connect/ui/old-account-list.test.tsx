/* @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppEntry, AppRow } from '../app-rows'
import { ConnectWrongNetworkError } from '../chain'
import { AccountChangedError } from '../fund'
import type { RevokeDeps, RevokeOutcome } from '../revoke'
import type { RevokeRowState } from '../revoke-plan'
import type { GrantListProps } from './grant-list'

const CARD_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const CARD_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
const CARD_C = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
const TITLE = 'Accounts from an earlier version'
const READING = 'Reading these accounts…'
const UNREAD = 'Couldn’t read this account.'

let props: GrantListProps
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
vi.mock('../op-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../op-lock')>()),
  withConnectLock: async (_main: string, fn: () => Promise<unknown>) => fn(),
}))
vi.mock('../../state/balance-refresh', () => ({ requestBalanceRefresh: () => {} }))

const { OldAccountList } = await import('./old-account-list')
const { RevokeDialog } = await import('./revoke-dialog')
const { resetRevokeStoreForTests } = await import('../revoke-store')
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
const readyToFinish = () => row('finishing-ready', { backNow: { usdc: 0n, algo: 720_000n } })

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
const A = (mismatch = false, unread = false) => entry('https://a.example', CARD_A, mismatch, unread)
const B = () => entry('https://b.example', CARD_B)
const C = () => entry('https://c.example', CARD_C)

const tree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <OldAccountList {...props} />
  </QueryClientProvider>
)
// One whose cache outlives the block, as the app's own does.
const keeping = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const show = (
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
) => render(tree(client))

const SLOW = { timeout: 4000 }
const rowOf = (card: string) => screen.findByTestId(`app-account-row-${card}`, undefined, SLOW)
const noRow = (card: string) => expect(screen.queryByTestId(`app-account-row-${card}`)).toBeNull()
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const soon = () => new Promise((r) => setTimeout(r, 20))
/** The block has read its accounts and draws nothing for them. */
const drawsNothing = () =>
  waitFor(() => {
    expect(readAppRow).toHaveBeenCalled()
    expect(document.body.textContent).toBe('')
  })
const readAgain = (client: QueryClient, queryKey: string) =>
  act(async () => {
    void client.invalidateQueries({ queryKey: [queryKey] })
    await soon()
  })
const switchOff = async (name = 'a.example') => {
  fireEvent.click(await screen.findByRole('button', { name: `Switch off ${name}` }))
  return screen.findByTestId('revoke-dialog')
}
const confirm = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }))
const settle = async (outcome: unknown) => {
  await waitFor(() => expect(runs).toHaveLength(1))
  await act(async () => runs[0].resolve(outcome))
}
const DONE: RevokeOutcome = {
  kind: 'done',
  state: 'off-empty',
  returned: { usdc: 2_500_000n, algo: 730_000n },
}

beforeEach(() => {
  vi.clearAllMocks()
  // The cards read as off and empty (../off-empty-cards) outlive a test otherwise.
  localStorage.clear()
  props = {
    client: {} as never,
    mainAddress: 'MAIN',
    credentialId: 'cred',
    sign: vi.fn(),
    network: 'mainnet',
  }
  runs.length = 0
  chainArgs.length = 0
})
afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  resetRevokeStoreForTests()
})

describe('OldAccountList', () => {
  it('shows a live row with its origin and balance, under what these are', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    const el = await rowOf(CARD_A)
    expect(el.textContent).toContain('$2.50')
    expect(el.textContent).toContain('a.example')
    expect(screen.getByText(TITLE)).toBeTruthy()
    expect(screen.getByText(/An app that still uses one keeps working\./)).toBeTruthy()
  })

  // No new ones are made, so a device without any must not be told of them.
  it('draws nothing for no records at all', async () => {
    loadAppEntries.mockResolvedValue([])
    const { container } = show()
    await waitFor(() => expect(loadAppEntries).toHaveBeenCalled())
    await act(soon)
    expect(container.innerHTML).toBe('')
  })

  it.each(['hidden', 'off-empty'] as const)('draws nothing once every row is %s', async (state) => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(row(state))
    show()
    await drawsNothing()
  })

  // The app itself is told to connect again, and gets a grant then.
  it('offers a live row no Top up', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    const buttons = within(await rowOf(CARD_A)).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual(['Switch off'])
  })

  it('shows a switched-off row with what is left in it and why it cannot move', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(row('off-leftover', { usdc: 1_000_000n }))
    show()
    const el = await rowOf(CARD_A)
    expect(el.textContent).toContain('Switched off')
    expect(el.textContent).toContain('What is left in its account cannot be moved.')
    expect(el.querySelector('button')).toBeNull()
  })

  it('shows a foreign row', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(row('foreign', { foreign: true, usdc: 5n }))
    show()
    expect(await screen.findByText('Under a key ZeroSignal did not issue')).toBeTruthy()
    expect(button('Switch off a.example')).toBeTruthy()
  })

  it('shows only the live row beside a hidden one', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? row('hidden') : live(1_000_000n),
    )
    show()
    expect((await rowOf(CARD_B)).textContent).toContain('$1.00')
    noRow(CARD_A)
  })

  it('keeps one row’s failed read to that row, and its retry too', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_B) throw new Error('boom')
      return live(3_000_000n)
    })
    show()
    const rowB = await rowOf(CARD_B)
    expect(rowB.textContent).toContain(UNREAD)
    expect((await rowOf(CARD_A)).textContent).toContain('$3.00')

    readAppRow.mockClear()
    readAppRow.mockResolvedValue(live(1_000_000n))
    fireEvent.click(within(rowB).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(rowB.textContent).toContain('$1.00'))
    expect(readAppRow.mock.calls.map(([a]) => a.cardAddress)).toEqual([CARD_B])
  })

  it('uses the approval popup’s sentence for a wrong-network read, without retrying it', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    await screen.findByText(/Your Algorand node setting points at another network/)
    await new Promise((r) => setTimeout(r, 700))
    expect(readAppRow).toHaveBeenCalledTimes(1)
  })

  it('reads a failing row three times, then shows the error', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    expect((await rowOf(CARD_A)).textContent).toContain(UNREAD)
    expect(readAppRow).toHaveBeenCalledTimes(3)
  })

  it('does not read the chain for a mismatched entry', async () => {
    loadAppEntries.mockResolvedValue([A(true)])
    show()
    expect(await screen.findByText('Couldn’t check this app’s account.')).toBeTruthy()
    expect(readAppRow).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
  })

  // The keys could not be derived: whose card it is, and what it holds, is
  // unknown. Deriving again is reading the list again.
  it('offers to read again an entry whose keys could not be derived', async () => {
    loadAppEntries.mockResolvedValue([A(false, true)])
    show()
    const el = await rowOf(CARD_A)
    expect(el.textContent).toContain(UNREAD)
    expect(el.textContent).not.toContain('Couldn’t check')
    expect(readAppRow).not.toHaveBeenCalled()

    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(1_000_000n))
    fireEvent.click(within(el).getByRole('button', { name: 'Try again' }))
    // Readable now, the entry's first read is a new row's.
    await waitFor(async () => expect((await rowOf(CARD_A)).textContent).toContain('$1.00'))
    expect(loadAppEntries).toHaveBeenCalledTimes(2)
  })

  // Unknown, so not to be left out as an empty one is.
  it('draws an entry whose keys failed, over a hidden row read before', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(row('hidden'))
    show(client)
    await drawsNothing()
    loadAppEntries.mockResolvedValue([A(false, true)])
    await readAgain(client, 'connect-apps')
    expect((await rowOf(CARD_A)).textContent).toContain(UNREAD)
  })

  it('offers a retry when the list cannot be read', async () => {
    loadAppEntries.mockRejectedValueOnce(new Error('idb'))
    show()
    expect(await screen.findByText('Could not read the apps saved on this device.')).toBeTruthy()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(1_000_000n))
    fireEvent.click(button('Try again'))
    expect((await rowOf(CARD_A)).textContent).toContain('$1.00')
  })

  // The list of apps above says it, and once is enough.
  it('draws nothing when the worker was switched to another account', async () => {
    loadAppEntries.mockRejectedValue(new AccountChangedError())
    const { container } = show()
    await waitFor(() => expect(loadAppEntries).toHaveBeenCalled())
    await act(soon)
    expect(container.innerHTML).toBe('')
  })
})

describe('OldAccountList, its cache', () => {
  it('reads the list and a row again on a remount', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(1_000_000n))
    const first = show(client)
    expect((await rowOf(CARD_A)).textContent).toContain('$1.00')
    first.unmount()

    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockResolvedValue(live(4_000_000n))
    show(client)
    await waitFor(async () => expect((await rowOf(CARD_A)).textContent).toContain('$4.00'))
    expect((await rowOf(CARD_B)).textContent).toContain('$4.00')
  })

  it('does not show one account’s cached balance to another', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const first = show(client)
    expect((await rowOf(CARD_A)).textContent).toContain('$2.50')
    first.unmount()

    // Same card and tombstone; the signed-in account is the one that changed. Its
    // read never answers, so anything on screen is what the cache handed over.
    props = { ...props, mainAddress: 'OTHER_MAIN' }
    readAppRow.mockReturnValue(new Promise(() => {}))
    show(client)
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(2))
    expect(screen.getByText(READING)).toBeTruthy()
    noRow(CARD_A)
    expect(screen.queryByText('$2.50')).toBeNull()
  })
})

describe('OldAccountList offline', () => {
  it('loads the list and shows its rows', async () => {
    onlineManager.setOnline(false)
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(1_000_000n))
    show()
    await rowOf(CARD_A)
    expect(screen.queryByText(READING)).toBeNull()
  })

  it('ends a failing row in its error with a retry', async () => {
    onlineManager.setOnline(false)
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new Error('offline'))
    show()
    expect((await rowOf(CARD_A)).textContent).toContain(UNREAD)
    expect(button('Try again')).toBeTruthy()
  })
})

describe('OldAccountList row structure', () => {
  // jsdom cannot measure layout; this pins what the layout depends on: only
  // short status shares the origin's flex line, sentences sit outside it.
  it('keeps a wrong-network sentence out of the origin’s line', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    const sentence = await screen.findByText(/Your Algorand node setting points at another network/)
    const head = screen.getByTestId(`app-account-row-head-${CARD_A}`)
    expect(head.contains(sentence)).toBe(false)
    expect(head.textContent).toContain('a.example')
    expect((await rowOf(CARD_A)).contains(sentence)).toBe(true)
  })

  it('keeps a live balance in the origin’s line', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(500_000n))
    show()
    const balance = await screen.findByText('$0.50')
    expect(screen.getByTestId(`app-account-row-head-${CARD_A}`).contains(balance)).toBe(true)
  })
})

describe('OldAccountList switching an app off', () => {
  it('asks first, with the figures and the cost, and Cancel sends nothing', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    const dialog = await switchOff()
    expect(dialog.textContent).toContain('Switch off a.example?')
    expect(dialog.textContent).toContain(
      'The key this app holds stops working at once, and what is in its account comes back to your balance: $2.50 and about 0.63 ALGO.',
    )
    expect(dialog.textContent).toContain(
      'Recording this costs 0.016 ALGO, which does not come back.',
    )
    fireEvent.click(button('Cancel'))
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())
    await soon()
    expect(runs).toHaveLength(0)
  })

  it('offers no Switch off in the dialog when the account is short of ALGO, and says how much', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(
      live(2_500_000n, { kill: { shortfall: 11_001n, record: 15_700n } }),
    )
    show()
    const dialog = await switchOff()
    expect(dialog.textContent).toContain(
      'Your account needs 0.012 more ALGO to switch this app off. Add some, then try again.',
    )
    expect(
      within(dialog)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Cancel'])
  })

  it('runs on Switch off, shows each stage, and holds every row’s control meanwhile', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(2_500_000n) : row('held'),
    )
    show()
    const rowA = await rowOf(CARD_A)
    confirm(await switchOff())
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    expect(chainArgs[0]).toMatchObject({
      origin: 'https://a.example',
      generation: 0,
      cardAddress: CARD_A,
      mainAddress: 'MAIN',
      network: 'mainnet',
    })
    expect(within(rowA).getByRole('status').textContent).toBe('Checking…')
    for (const [stage, label] of [
      ['switching-off', 'Switching off…'],
      ['confirming', 'Confirming…'],
      ['returning', 'Getting your money back…'],
    ] as const) {
      act(() => runs[0].deps.onStage?.(stage))
      expect(within(rowA).getByRole('status').textContent).toBe(label)
    }
    expect(button('Switch off b.example').disabled).toBe(true)
  })

  it('switches off the generation the device recorded for the app', async () => {
    const e = A()
    loadAppEntries.mockResolvedValue([{ ...e, app: { ...e.app, generation: 2 } }])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    confirm(await switchOff())
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(chainArgs[0]).toMatchObject({ origin: 'https://a.example', generation: 2 })
  })

  it('says what came back, and reads the row again, once the run is done', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    confirm(await switchOff())
    readAppRow.mockClear()
    readAppRow.mockResolvedValue(row('off-empty'))
    await settle(DONE)
    const el = await rowOf(CARD_A)
    await waitFor(() =>
      expect(el.textContent).toContain('$2.50 and 0.73 ALGO came back to your balance.'),
    )
    expect(el.textContent).toContain('Switched off')
    await waitFor(() => expect(readAppRow).toHaveBeenCalled())
    await act(soon)
    // Shown though the chain now reads it off and empty.
    expect(await rowOf(CARD_A)).toBe(el)
    expect(el.querySelector('button')).toBeNull()
  })

  it('offers nothing beside a finished run until the row has been read again', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    confirm(await switchOff())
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
    const el = await rowOf(CARD_A)
    await waitFor(() => expect(el.textContent).toContain('$2.50 came back to your balance.'))
    expect(within(el).queryByRole('button')).toBeNull()
    // Read again, and the ticket has settled meanwhile: now the row may offer.
    await act(async () => land(readyToFinish()))
    await waitFor(() => expect(button('Get the rest back a.example').disabled).toBe(false))
  })

  it('shows the failure on the row, and keeps the button when trying again can help', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(readyToFinish())
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await settle({ kind: 'refused', reason: 'needs-algo', shortfall: 5_000n })
    const el = await rowOf(CARD_A)
    await waitFor(() =>
      expect(within(el).getByRole('alert').textContent).toBe(
        'Your account needs 0.005 more ALGO to do this. Add some, then try again.',
      ),
    )
    await waitFor(() => expect(button('Get the rest back a.example').disabled).toBe(false))
  })

  // The record is written: they move only the user's own money to the user.
  it.each<[string, AppRow]>([
    ['finishing-ready', readyToFinish()],
    ['exposed', row('exposed', { usdc: 500_000n })],
  ])('runs Get the rest back on a %s row without a dialog', async (_n, r) => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(r)
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
  })

  // Held: the card is under the user's key, the record unwritten, and the run
  // would pay for it. The app may have put it there; the user never started.
  it('asks first for a held row, saying the account is already under your key', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(
      row('held', {
        usdc: 500_000n,
        backNow: { usdc: 500_000n, algo: 630_000n },
        kill: { shortfall: 0n, record: 15_700n },
      }),
    )
    show()
    expect((await rowOf(CARD_A)).textContent).toContain(
      'This app’s account is now under your key. Switch it off to get back what is in it.',
    )
    const dialog = await switchOff()
    expect(dialog.textContent).toContain('This app’s account is already under your key.')
    expect(dialog.textContent).toContain('$0.50 and about 0.63 ALGO.')
    expect(dialog.textContent).toContain(
      'Recording this costs 0.016 ALGO, which does not come back.',
    )
    await soon()
    expect(runs).toHaveLength(0)
    confirm(dialog)
    await waitFor(() => expect(runs).toHaveLength(1))
  })

  it('names each row’s button by its app, keeping the words it shows', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(1_000_000n) : readyToFinish(),
    )
    show()
    expect((await screen.findByRole('button', { name: 'Switch off a.example' })).textContent).toBe(
      'Switch off',
    )
    expect(
      (await screen.findByRole('button', { name: 'Get the rest back b.example' })).textContent,
    ).toBe('Get the rest back')
    expect(screen.queryByRole('button', { name: 'Switch off' })).toBeNull()
  })

  it('shows a row waiting on a request with no button', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(row('finishing-waiting', { backLater: 720_000n }))
    show()
    const el = await rowOf(CARD_A)
    expect(el.textContent).toContain(
      'Waiting for a request the app started. About 0.72 ALGO is still to come back.',
    )
    expect(el.textContent).toContain('Switched off')
    expect(el.querySelector('button')).toBeNull()
  })

  it('shows a run under way after the block is closed and opened again, and starts no second', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(readyToFinish())
    const first = show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    act(() => runs[0].deps.onStage?.('confirming'))
    first.unmount()

    show(client)
    const el = await rowOf(CARD_A)
    expect(within(el).getByRole('status').textContent).toBe('Confirming…')
    expect(within(el).queryByRole('button')).toBeNull()
    expect(runs).toHaveLength(1)
  })

  it('shows only the chain after Settings is closed on a finished run', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(readyToFinish())
    const first = show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    readAppRow.mockResolvedValue(row('off-empty'))
    await settle(DONE)
    await screen.findByText('$2.50 and 0.73 ALGO came back to your balance.')
    first.unmount()

    show(client)
    await act(soon)
    await drawsNothing()
  })

  // What a row read a moment ago offers may already be out of date.
  it('holds the row’s control while the row is being read again', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await rowOf(CARD_A)
    expect(button('Switch off a.example').disabled).toBe(false)
    readAppRow.mockReturnValueOnce(new Promise(() => {}))
    await readAgain(client, 'connect-app-row')
    expect(button('Switch off a.example').disabled).toBe(true)
  })
})

describe('OldAccountList while rows are first read', () => {
  // Each card's read is held until the test lands it.
  function holdReads() {
    const held: Record<string, { resolve: (r: AppRow) => void; reject: (e: unknown) => void }> = {}
    loadAppEntries.mockResolvedValue([A(), B(), C()])
    readAppRow.mockImplementation(
      ({ cardAddress }) =>
        new Promise<AppRow>((resolve, reject) => (held[cardAddress] = { resolve, reject })),
    )
    return held
  }
  const ROWS = '[data-testid^="app-account-row-"]'
  const anyRow = () => document.querySelector(ROWS)
  // The line sits right after the list box, as its next sibling.
  const readingUnder = () =>
    screen.getByTestId('app-accounts-list').nextElementSibling?.textContent === READING

  // An account holding money must not be missing from a section that looks
  // complete.
  it('renders no row while no read has landed, and says they are being read', async () => {
    holdReads()
    show()
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    expect(screen.getByText(READING)).toBeTruthy()
    expect(anyRow()).toBeNull()
    expect(screen.queryByTestId('app-accounts-list')).toBeNull()
  })

  it('shows a row as its read lands live, and drops the line once the last one has', async () => {
    const held = holdReads()
    show()
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    await act(async () => held[CARD_B].resolve(live(1_000_000n)))
    expect((await rowOf(CARD_B)).textContent).toContain('$1.00')
    noRow(CARD_A)
    noRow(CARD_C)
    expect(screen.getByTestId('app-accounts-list').children).toHaveLength(1)
    // More is coming, said under the list, not inside it.
    expect(readingUnder()).toBe(true)
    await act(async () => held[CARD_A].resolve(row('hidden')))
    expect(readingUnder()).toBe(true)
    await act(async () => held[CARD_C].resolve(live(2_000_000n)))
    await screen.findByText('$2.00')
    expect(screen.queryByText(READING)).toBeNull()
    expect(screen.getByTestId('app-accounts-list').children).toHaveLength(2)
  })

  // Most records are of apps long switched off: a row for each would flash
  // the whole history past.
  it('never renders a row for reads that all land hidden, then draws nothing', async () => {
    const held = holdReads()
    const { container } = show()
    // Any row added at any moment, however briefly.
    let rowsAdded = 0
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        for (const node of r.addedNodes) {
          if (!(node instanceof Element)) continue
          if (node.matches(ROWS)) rowsAdded++
          rowsAdded += node.querySelectorAll(ROWS).length
        }
      }
    })
    observer.observe(container, { childList: true, subtree: true })
    await waitFor(() => expect(readAppRow).toHaveBeenCalledTimes(3))
    for (const [card, state] of [
      [CARD_A, 'hidden'],
      [CARD_B, 'off-empty'],
    ] as const) {
      await act(async () => held[card].resolve(row(state)))
      expect(screen.getByText(READING)).toBeTruthy()
    }
    await act(async () => held[CARD_C].resolve(row('hidden')))
    await drawsNothing()
    observer.disconnect()
    expect(rowsAdded).toBe(0)
  })

  it('shows a failed read’s row with Try again while the others are still out', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(({ cardAddress }) =>
      cardAddress === CARD_A ? Promise.reject(new Error('boom')) : new Promise<AppRow>(() => {}),
    )
    show()
    const rowA = await rowOf(CARD_A)
    expect(rowA.textContent).toContain(UNREAD)
    expect(within(rowA).getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(readingUnder()).toBe(true)
    noRow(CARD_B)
  })

  // Neither is ever read: its query is disabled, so a line waiting on it would
  // stay for good.
  it.each([
    ['mismatched', true, false],
    ['unread', false, true],
  ])('says nothing is still being read beside a %s entry', async (_n, mismatch, unread) => {
    loadAppEntries.mockResolvedValue([A(), entry('https://b.example', CARD_B, mismatch, unread)])
    readAppRow.mockResolvedValue(live(1_000_000n))
    show()
    await screen.findByText('$1.00')
    await rowOf(CARD_B)
    await soon()
    expect(screen.queryByText(READING)).toBeNull()
  })

  it('says nothing is still being read once the only read out has failed', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_B) throw new Error('boom')
      return live(1_000_000n)
    })
    show()
    await screen.findByText('$1.00')
    expect((await rowOf(CARD_B)).textContent).toContain(UNREAD)
    expect(screen.queryByText(READING)).toBeNull()
  })

  it('keeps a row that has data showing while it is read again', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await screen.findByText('$2.50')
    readAppRow.mockReturnValue(new Promise(() => {}))
    await readAgain(client, 'connect-app-row')
    expect(readAppRow).toHaveBeenCalledTimes(2)
    expect((await rowOf(CARD_A)).textContent).toContain('$2.50')
    expect(screen.queryByText(READING)).toBeNull()
  })
})

// A failed read again says only that: what the row read before, and a run's
// line, may no longer hold, and must not stand beside "Couldn’t read".
describe('OldAccountList, a row whose read again fails', () => {
  it('shows the failure and Try again, not its old balance', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await screen.findByText('$2.50')
    readAppRow.mockRejectedValue(new Error('boom'))
    await readAgain(client, 'connect-app-row')
    const el = await rowOf(CARD_A)
    await waitFor(() => expect(el.textContent).toContain(UNREAD), SLOW)
    expect(
      within(el)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Try again'])
    expect(el.textContent).not.toContain('$2.50')
  })

  it('shows the failure and Try again, not a run’s line or its side status', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(readyToFinish())
    show()
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    // The read after the run fails.
    readAppRow.mockRejectedValue(new Error('boom'))
    await settle(DONE)
    const el = await rowOf(CARD_A)
    await waitFor(() => expect(el.textContent).toContain(UNREAD), SLOW)
    expect(within(el).getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(el.textContent).not.toContain('came back to your balance')
    expect(el.textContent).not.toContain('Switched off')
  })
})

// Most records on a device are of apps switched off and emptied. A failed read
// cannot say so, but this device's last read did (../off-empty-cards): those are
// counted in one line, and only what may hold something draws a row.
describe('OldAccountList, accounts that were switched off and empty when last read', () => {
  const LINE = 'app-accounts-unread-off-empty'
  const remembered = () => [...readOffEmptyCards('mainnet', 'MAIN')].sort()
  const line = () => screen.findByTestId(LINE, undefined, SLOW)
  const noLine = () => expect(screen.queryByTestId(LINE)).toBeNull()

  it('remembers a card read as switched off and empty', async () => {
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(row('off-empty'))
    show()
    await drawsNothing()
    expect(remembered()).toEqual([CARD_A])
  })

  // Empty but not switched off: the app still holds a key that works, so its
  // failed read must keep the row that names it.
  it('draws the row of a card last read as empty but not switched off', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(2_500_000n) : row('hidden'),
    )
    show(client)
    await screen.findByText('$2.50')
    expect(remembered()).toEqual([])
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_B) throw new Error('boom')
      return live(2_500_000n)
    })
    await readAgain(client, 'connect-app-row')
    expect((await rowOf(CARD_B)).textContent).toContain(UNREAD)
    noLine()
  })

  it('does not look the list up while no read has failed', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    loadAppEntries.mockResolvedValue([A()])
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
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show()
    expect((await rowOf(CARD_A)).textContent).toContain('$2.50')
    expect(remembered()).toEqual([])
    noLine()
  })

  it('counts them in one line under the rows when their first read fails', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty')
    noteCardRead('mainnet', 'MAIN', CARD_C, 'off-empty')
    loadAppEntries.mockResolvedValue([A(), B(), C()])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const el = await line()
    await waitFor(
      () =>
        expect(el.textContent).toContain(
          'Couldn’t read 2 app accounts that are switched off. They were empty the last time this device read them.',
        ),
      SLOW,
    )
    // The one that was never read as empty keeps its own row.
    expect((await rowOf(CARD_A)).textContent).toContain(UNREAD)
    noRow(CARD_B)
    noRow(CARD_C)
    // A failed read says nothing of the card, so the list keeps both.
    expect(remembered()).toEqual([CARD_B, CARD_C])
  })

  it('shows the line alone when no row is left', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    expect((await line()).textContent).toContain(
      'Couldn’t read 1 app account that is switched off. It was empty the last time this device read it.',
    )
    expect(screen.queryByTestId('app-accounts-list')).toBeNull()
    expect(screen.queryByText(READING)).toBeNull()
  })

  it('keeps Reading… beside the line while another first read is out', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(({ cardAddress }) =>
      cardAddress === CARD_A ? Promise.reject(new Error('boom')) : new Promise(() => {}),
    )
    show()
    await line()
    expect(screen.getByText(READING)).toBeTruthy()
  })

  it('says why, with no row to say it: the node is on another network', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    const el = await line()
    expect(el.textContent).toContain(
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
    )
    expect(el.textContent).not.toContain('empty the last time')
  })

  it('leaves the reason to the row above when there is one', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty')
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockRejectedValue(new ConnectWrongNetworkError('mainnet'))
    show()
    const el = await line()
    expect(el.textContent).toContain('Couldn’t read 1 app account that is switched off.')
    expect(el.textContent).not.toContain('node setting')
    expect((await rowOf(CARD_A)).textContent).toContain(
      'Your Algorand node setting points at another network.',
    )
  })

  it('reads only those accounts again on its Try again, and drops the line when they read', async () => {
    noteCardRead('mainnet', 'MAIN', CARD_B, 'off-empty')
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    const el = await line()
    const rowA = await rowOf(CARD_A)
    readAppRow.mockClear()
    readAppRow.mockResolvedValue(row('off-empty'))
    fireEvent.click(within(el).getByRole('button', { name: 'Try again' }))
    await waitFor(noLine)
    expect(readAppRow.mock.calls.map(([a]) => a.cardAddress)).toEqual([CARD_B])
    expect(rowA.textContent).toContain(UNREAD)
  })

  it('takes a row read as empty in this session out of the list when its next read fails', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      cardAddress === CARD_A ? live(2_500_000n) : row('off-empty'),
    )
    show(client)
    await screen.findByText('$2.50')
    readAppRow.mockImplementation(async ({ cardAddress }) => {
      if (cardAddress === CARD_B) throw new Error('boom')
      return live(2_500_000n)
    })
    await readAgain(client, 'connect-app-row')
    expect((await line()).textContent).toContain(
      'Couldn’t read 1 app account that is switched off.',
    )
    noRow(CARD_B)
    expect((await rowOf(CARD_A)).textContent).toContain('$2.50')
  })

  // The row a run just finished on stays where the user saw it: its failed
  // read shows on the row, though the card is now remembered.
  it('keeps the row of a run finished in this session, its failed read on it', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(readyToFinish())
    show(client)
    fireEvent.click(await screen.findByRole('button', { name: 'Get the rest back a.example' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    readAppRow.mockResolvedValue(row('off-empty'))
    await settle(DONE)
    await waitFor(() => expect(remembered()).toEqual([CARD_A]))
    const el = await rowOf(CARD_A)
    await waitFor(() => expect(el.textContent).toContain('came back to your balance'))
    readAppRow.mockRejectedValue(new Error('boom'))
    await readAgain(client, 'connect-app-row')
    await waitFor(() => expect(el.textContent).toContain(UNREAD), SLOW)
    noLine()
  })

  // Keys that no longer match, or could not be derived, say the card may not
  // be this account's at all: that outranks what an old read remembered.
  it.each([
    ['do not match', true, false, 'Couldn’t check this app’s account.'],
    ['could not be derived', false, true, UNREAD],
  ])('draws the row of a card whose keys %s', async (_what, mismatch, unread, sentence) => {
    const client = keeping()
    noteCardRead('mainnet', 'MAIN', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new Error('boom'))
    show(client)
    await line()
    loadAppEntries.mockResolvedValue([A(mismatch, unread)])
    await readAgain(client, 'connect-apps')
    expect((await rowOf(CARD_A)).textContent).toContain(sentence)
    noLine()
  })

  it('goes by this account’s list and this network’s only', async () => {
    noteCardRead('testnet', 'MAIN', CARD_A, 'off-empty')
    noteCardRead('mainnet', 'OTHER', CARD_A, 'off-empty')
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockRejectedValue(new Error('boom'))
    show()
    expect((await rowOf(CARD_A)).textContent).toContain(UNREAD)
    noLine()
  })
})

describe('RevokeDialog', () => {
  // Nothing to say, so nothing to confirm: an open with no row shows no dialog.
  it('renders nothing for no row, even when asked to open', () => {
    render(<RevokeDialog open onOpenChange={() => {}} copy={null} onConfirm={() => {}} />)
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  })
})

// The dialog is opened on one row, one network and one account. The twin row
// in another network's list, and the row read again for another account, are
// not what it was opened for: either move closes it for good.
describe('OldAccountList’s switch-off dialog, when what is under it moves', () => {
  const noDialog = () => expect(screen.queryByTestId('revoke-dialog')).toBeNull()

  it('shows the figures of the row Switch off was pressed on', async () => {
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockImplementation(async ({ cardAddress }) =>
      live(cardAddress === CARD_A ? 2_500_000n : 1_000_000n),
    )
    show()
    const dialog = await switchOff('b.example')
    expect(dialog.textContent).toContain('Switch off b.example?')
    expect(dialog.textContent).toContain('$1.00 and about 0.63 ALGO')
    expect(dialog.textContent).not.toContain('$2.50')
  })

  it('stays open when the list is read again under it with a record changed', async () => {
    const client = keeping()
    let seen = 0
    // A changed record (another tab saw the app again) is a new object, which
    // the query's structural sharing cannot keep.
    loadAppEntries.mockImplementation(async () => {
      const e = A()
      return [{ ...e, app: { ...e.app, seenAt: ++seen } }]
    })
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await switchOff()
    await readAgain(client, 'connect-apps')
    expect(loadAppEntries).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('revoke-dialog').textContent).toContain('Switch off a.example?')
  })

  // Hidden while its entry is gone, the dialog would otherwise come back by
  // itself when a later read brought the entry back.
  it('stays closed once a read drops its entry, though a later read brings it back', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A(), B()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    show(client)
    await switchOff()
    loadAppEntries.mockResolvedValue([B()])
    await readAgain(client, 'connect-apps')
    await waitFor(noDialog)
    loadAppEntries.mockResolvedValue([A(), B()])
    await readAgain(client, 'connect-apps')
    await screen.findByRole('button', { name: 'Switch off a.example' })
    await soon()
    noDialog()
    expect(runs).toHaveLength(0)
  })

  it.each([
    ['the network', () => ({ network: 'testnet' as const })],
    ['the session’s account', () => ({ mainAddress: 'OTHER_MAIN' })],
  ])('closes for good when %s moves, and does not reopen when it moves back', async (_n, moved) => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const view = render(tree(client))
    await switchOff()

    // The same card is in the other list too, read with its own figures.
    const before = props
    readAppRow.mockResolvedValue(live(9_000_000n))
    props = { ...props, ...moved() }
    view.rerender(tree(client))
    await waitFor(noDialog)
    await screen.findByText('$9.00')
    await soon()
    noDialog()

    readAppRow.mockResolvedValue(live(2_500_000n))
    props = before
    view.rerender(tree(client))
    await screen.findByText('$2.50')
    await soon()
    noDialog()
    expect(runs).toHaveLength(0)
  })

  // Same account and network, a new session object (the worker client and
  // signer handed out again): the run gets what Switch off was pressed with.
  it('runs with the arguments captured when Switch off was pressed', async () => {
    const client = keeping()
    loadAppEntries.mockResolvedValue([A()])
    readAppRow.mockResolvedValue(live(2_500_000n))
    const view = render(tree(client))
    await switchOff()
    const opened = props
    props = { ...props, client: {} as never, sign: vi.fn() }
    view.rerender(tree(client))
    confirm(screen.getByTestId('revoke-dialog'))
    await waitFor(() => expect(runs).toHaveLength(1))
    const ran = chainArgs[0] as { client: unknown; sign: unknown }
    expect(ran.client).toBe(opened.client)
    expect(ran.sign).toBe(opened.sign)
  })
})
