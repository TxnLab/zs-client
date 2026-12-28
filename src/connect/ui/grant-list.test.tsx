/* @vitest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { OwnedGrantTicket } from '@txnlab/zerosignal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../../funding/convert'
import { fakeOperator } from '../../test/fake-discovery'
import { ownedGrant, testAddress, type OwnedGrantOverrides } from '../../test/grants'
import { ConnectWrongNetworkError } from '../chain'
import { AccountChangedError, type FundSnapshot } from '../fund'
import type { GrantOffDeps } from '../grant-off'
import type { GrantRow } from '../grant-rows'
import type { RunTopUpArgs } from '../top-up'
import type { GrantListProps } from './grant-list'

interface Run {
  kind: 'off' | 'operators' | 'release' | 'top-up'
  args: unknown[]
  resolve(value: unknown): void
}
const m = vi.hoisted(() => ({
  runs: [] as Run[],
  fundArgs: [] as unknown[],
  revokeRunning: false,
  operators: [] as unknown[],
  open(kind: Run['kind'], args: unknown[]) {
    return new Promise((resolve) => m.runs.push({ kind, args, resolve }))
  },
}))
const loadGrantRows = vi.fn(async (_args: unknown): Promise<GrantRow[]> => [])
const readSnapshot = vi.fn(async (): Promise<FundSnapshot> => {
  throw new Error('unset')
})

vi.mock('../grant-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../grant-rows')>()),
  loadGrantRows: (args: unknown) => loadGrantRows(args),
}))
vi.mock('../grant-off', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../grant-off')>()),
  runGrantOff: (deps: unknown) => m.open('off', [deps]),
}))
vi.mock('../grant-owner', () => ({
  grantOffDeps: (args: unknown) => ({ offDepsFor: args }),
  changeOperators: (...args: unknown[]) => m.open('operators', args),
  releaseTickets: (...args: unknown[]) => m.open('release', args),
}))
vi.mock('../fund-chain', () => ({
  fundChainDeps: (args: unknown) => {
    m.fundArgs.push(args)
    return { readSnapshot: () => readSnapshot(), quoteSwap: async () => 0n }
  },
}))
vi.mock('../top-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../top-up')>()),
  runTopUp: (args: unknown) => m.open('top-up', [args]),
}))
vi.mock('../op-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../op-lock')>()),
  withConnectLock: async (_main: string, fn: () => Promise<unknown>) => fn(),
}))
vi.mock('../revoke-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../revoke-store')>()),
  revokeRunning: () => m.revokeRunning,
}))
vi.mock('../../rail/rail', () => ({ getRail: () => 'algorand' }))
vi.mock('../../state/balance-refresh', () => ({ requestBalanceRefresh: () => {} }))
const DISCOVERED = { snapshot: { operators: m.operators }, settled: true }
vi.mock('../../operators/discovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../operators/discovery')>()),
  discoveryState: () => DISCOVERED,
  subscribeDiscovery: () => () => {},
}))
vi.mock('../../operators/use-operator-nfd', () => ({ useOperatorNfd: () => ({}) }))

const { grantRowOf } = await import('../grant-rows')
const { GrantList } = await import('./grant-list')
const { resetGrantRunsForTests } = await import('../grant-runs')

const MAIN = testAddress(1)
const main = { address: MAIN, balance: 5_000_000n, minBalance: 471_000n, usdc: 1_000_000n }

/** Grant `id` of `site`, as the list reads it. */
const row = (id: bigint, site: string | null, over: OwnedGrantOverrides = {}, account = {}) =>
  grantRowOf(
    {
      main: { ...main, ...account },
      grant: ownedGrant({ id, ...over }),
      ticketMbr: 115_300n,
      minFee: 1_000n,
    },
    site === null ? null : `https://${site}`,
  )
const A = (over: OwnedGrantOverrides = {}, account = {}) => row(7n, 'a.example', over, account)
const B = (over: OwnedGrantOverrides = {}) => row(8n, 'b.example', over)
const REVOKED = { status: 2 }

let props: GrantListProps
const tree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <GrantList {...props} />
  </QueryClientProvider>
)
const keeping = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const show = (client = keeping()) => render(tree(client))

const rowEl = (id: number) => screen.findByTestId(`app-grant-row-${id}`)
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
const soon = () => new Promise((r) => setTimeout(r, 20))
const started = async () => {
  await waitFor(() => expect(m.runs).toHaveLength(1))
  return m.runs[0]
}
const readAgain = (client: QueryClient) =>
  act(async () => {
    void client.invalidateQueries({ queryKey: ['connect-grants'] })
    await soon()
  })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', '*')
  resetGrantRunsForTests()
  m.runs.length = 0
  m.fundArgs.length = 0
  m.revokeRunning = false
  m.operators.length = 0
  m.operators.push(
    ...[3, 4, 9].map((id) =>
      fakeOperator(
        { id, serves: { m: { inputUsdPer1m: 1, outputUsdPer1m: 1, contextWindow: 1_000 } } },
        Date.now(),
      ),
    ),
  )
  loadGrantRows.mockReset().mockResolvedValue([])
  props = {
    client: {} as never,
    sign: vi.fn(),
    mainAddress: MAIN,
    credentialId: 'cred',
    network: 'mainnet',
  }
})
afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  vi.unstubAllEnvs()
})

describe('GrantList', () => {
  it('shows each grant by its site, with what it can spend and whom it can pay', async () => {
    loadGrantRows.mockResolvedValue([A(), B({ usdcBalance: 1_000_000n, operators: [3n] })])
    show()
    const a = await rowEl(7)
    expect(a.textContent).toContain('a.example')
    expect(a.textContent).toContain('$0.25')
    expect(a.textContent).toContain('Can pay 2 operators.')
    expect(within(a).getByText('Grant 7')).toBeTruthy()
    expect((await rowEl(8)).textContent).toContain('$1.00')
    expect(loadGrantRows).toHaveBeenCalledWith({
      client: props.client,
      mainAddress: MAIN,
      credentialId: 'cred',
      network: 'mainnet',
    })
    expect(
      within(a)
        .getAllByRole('button')
        .map((b) => [b.textContent, b.getAttribute('aria-label')]),
    ).toEqual([
      ['Top up', 'Top up a.example'],
      ['Operators', 'Operators a.example'],
      ['Switch off', 'Switch off a.example'],
    ])
  })

  // Funding it, or changing whom it pays, needs to know whose it is; stopping
  // it does not.
  it('shows a grant no record names by its number, with only Switch off', async () => {
    loadGrantRows.mockResolvedValue([row(12n, null)])
    show()
    const el = await rowEl(12)
    expect(within(el).getAllByText('Grant 12')).toHaveLength(1)
    expect(el.textContent).toContain('this device can’t say which app it is.')
    expect(
      within(el)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Switch off'])
  })

  it('says it is reading, then that there are none', async () => {
    let land: (rows: GrantRow[]) => void = () => {}
    loadGrantRows.mockReturnValue(new Promise((resolve) => (land = resolve)))
    show()
    expect(screen.getByText('Reading your apps…')).toBeTruthy()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    await act(async () => land([]))
    expect((await screen.findByTestId('app-accounts-empty')).textContent).toBe(
      'No apps are connected. An app asks when you connect it to ZeroSignal.',
    )
    expect(screen.queryByText('Reading your apps…')).toBeNull()
  })

  // A failed read is not "no apps".
  it('says a read failed after three tries, and reads again on Try again', async () => {
    onlineManager.setOnline(false)
    loadGrantRows.mockRejectedValue(new Error('offline'))
    show()
    const failed = 'Couldn’t read your apps and grants.'
    await screen.findByText(failed, undefined, { timeout: 4000 })
    expect(button('New grant').disabled).toBe(true)
    expect(screen.queryByTestId('own-grants-empty')).toBeNull()
    expect(loadGrantRows).toHaveBeenCalledTimes(3)
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
    expect(screen.queryByText('Reading your apps…')).toBeNull()
    loadGrantRows.mockResolvedValue([A()])
    await press('Try again')
    expect((await rowEl(7)).textContent).toContain('$0.25')
    expect(screen.queryByText(failed)).toBeNull()
  })

  it.each([
    [
      'the account changed',
      new AccountChangedError(),
      'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
      0,
    ],
    [
      'the node is on another network',
      new ConnectWrongNetworkError('mainnet'),
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
      1,
    ],
  ])('does not retry by itself when %s', async (_name, err, copy, retries) => {
    loadGrantRows.mockRejectedValue(err)
    show()
    await screen.findByText(copy)
    await new Promise((r) => setTimeout(r, 700))
    expect(loadGrantRows).toHaveBeenCalledTimes(1)
    expect(screen.queryAllByRole('button', { name: 'Try again' })).toHaveLength(retries)
  })

  it('never shows one account’s rows to another', async () => {
    const client = keeping()
    loadGrantRows.mockResolvedValue([A()])
    const first = show(client)
    await rowEl(7)
    first.unmount()
    loadGrantRows.mockReturnValue(new Promise(() => {}))
    props = { ...props, mainAddress: testAddress(2) }
    show(client)
    expect(screen.queryByTestId('app-grant-row-7')).toBeNull()
    expect(screen.getByText('Reading your apps…')).toBeTruthy()
  })
})

describe('GrantList switching off', () => {
  const RETURNED = { usdc: 250_000n, algo: 606_200n }
  const ask = async (name = 'a.example') => {
    await press(`Switch off ${name}`)
    return screen.findByTestId('revoke-dialog')
  }
  const confirm = (dialog: HTMLElement) =>
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }))

  it('asks first with the figures, and Cancel sends nothing', async () => {
    loadGrantRows.mockResolvedValue([A(), B()])
    show()
    const dialog = await ask('b.example')
    expect(dialog.textContent).toContain('Switch off b.example?')
    expect(dialog.textContent).toContain(
      'The key the app holds stops working at once, and what was set aside comes back to your balance: $0.25 and about 0.61 ALGO.',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('revoke-dialog')).toBeNull())
    await soon()
    expect(m.runs).toHaveLength(0)
  })

  it('offers no Switch off in the dialog when the account is short of ALGO', async () => {
    loadGrantRows.mockResolvedValue([A({}, { balance: 471_000n })])
    show()
    const dialog = await ask()
    expect(dialog.textContent).toMatch(/Your account needs 0\.0\d\d more ALGO to switch this off/)
    expect(
      within(dialog)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Cancel'])
  })

  // Its row goes with the grant, so the line is all that says what came back.
  it('runs for that grant, shows its stages, and leaves a line once it is closed', async () => {
    loadGrantRows.mockResolvedValue([A(), B()])
    show()
    confirm(await ask())
    const run = await started()
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    const deps = run.args[0] as GrantOffDeps & { offDepsFor: unknown }
    expect(deps.offDepsFor).toMatchObject({ grantId: '7', mainAddress: MAIN, network: 'mainnet' })
    const el = await rowEl(7)
    expect(within(el).getByRole('status').textContent).toBe('Checking…')
    act(() => deps.onStage?.('returning'))
    expect(within(el).getByRole('status').textContent).toBe('Getting your money back…')
    expect(within(el).queryByRole('button')).toBeNull()
    // The other row's buttons would start nothing.
    const other = within(await rowEl(8)).getAllByRole('button') as HTMLButtonElement[]
    expect(other.map((b) => b.disabled)).toEqual([true, true, true])

    loadGrantRows.mockResolvedValue([B()])
    await act(async () => run.resolve({ kind: 'done', returned: RETURNED }))
    await screen.findByText(
      'a.example: switched off. $0.25 and 0.606 ALGO came back to your balance.',
    )
    await waitFor(() => expect(screen.queryByTestId('app-grant-row-7')).toBeNull())
    await waitFor(() => expect(button('Switch off b.example').disabled).toBe(false))
  })

  it('offers nothing beside a settled run until the grant has been read again', async () => {
    loadGrantRows.mockResolvedValue([A({ openTickets: 1n })])
    show()
    confirm(await ask())
    const run = await started()
    let land: (rows: GrantRow[]) => void = () => {}
    loadGrantRows.mockImplementation(() => new Promise((resolve) => (land = resolve)))
    // A run takes seconds; the test's must not settle in the first read's millisecond.
    await new Promise((r) => setTimeout(r, 5))
    await act(async () =>
      run.resolve({ kind: 'finishing', returned: { usdc: 250_000n, algo: 0n } }),
    )
    const el = await rowEl(7)
    await waitFor(() => expect(el.textContent).toContain('$0.25 came back to your balance.'))
    expect(within(el).queryByRole('button')).toBeNull()
    await act(async () => land([A({ ...REVOKED, usdcBalance: 0n })]))
    await waitFor(() => expect(button('Get the rest back a.example').disabled).toBe(false))
    expect(el.textContent).toContain('Switched off')
  })

  // They move only the user's own money, to the user or to the app that had it.
  it('asks nothing before Get the rest back or Free it up', async () => {
    const overdue = [{ verdict: 'refundInactive' } as OwnedGrantTicket]
    loadGrantRows.mockResolvedValue([A(REVOKED), { ...B({ openTickets: 1n }), overdue }])
    show()
    await press('Get the rest back a.example')
    const run = await started()
    expect(run.kind).toBe('off')
    expect(screen.queryByTestId('revoke-dialog')).toBeNull()
    await act(async () => run.resolve({ kind: 'nothing-to-do' }))
    await waitFor(() => expect(button('Free it up b.example').disabled).toBe(false))
    await press('Free it up b.example')
    await waitFor(() => expect(m.runs).toHaveLength(2))
    expect(m.runs[1].kind).toBe('release')
    expect(m.runs[1].args[0]).toMatchObject({ grantId: '8' })
    await act(async () => m.runs[1].resolve(1))
    expect(
      await screen.findByText('1 request freed up. The app has the unspent money back.'),
    ).toBeTruthy()
  })

  it('shows a failure on the row, with its buttons back', async () => {
    loadGrantRows.mockResolvedValue([A(REVOKED)])
    show()
    await press('Get the rest back a.example')
    const run = await started()
    await act(async () => run.resolve({ kind: 'refused', reason: 'needs-algo', shortfall: 5_000n }))
    const el = await rowEl(7)
    await waitFor(() =>
      expect(within(el).getByRole('alert').textContent).toBe(
        'Your account needs 0.005 more ALGO to do this. Add some, then try again.',
      ),
    )
    await waitFor(() => expect(button('Get the rest back a.example').disabled).toBe(false))
  })

  it('holds every button while an old account is being switched off, or the list is read', async () => {
    const client = keeping()
    m.revokeRunning = true
    loadGrantRows.mockResolvedValue([A()])
    const view = show(client)
    await rowEl(7)
    const disabled = () => {
      const row = within(screen.getByTestId('app-grant-row-7'))
      return row.getAllByRole('button').map((b) => (b as HTMLButtonElement).disabled)
    }
    expect(disabled()).toEqual([true, true, true])
    expect(button('New grant').disabled).toBe(true)
    m.revokeRunning = false
    view.rerender(tree(client))
    await waitFor(() => expect(disabled()).toEqual([false, false, false]))
    expect(button('New grant').disabled).toBe(false)
    loadGrantRows.mockReturnValue(new Promise(() => {}))
    await readAgain(client)
    expect(disabled()).toEqual([true, true, true])
  })

  it('shows a run under way after Settings is closed and opened again, and drops a finished one', async () => {
    const client = keeping()
    loadGrantRows.mockResolvedValue([A({ openTickets: 1n })])
    const first = show(client)
    confirm(await ask())
    const run = await started()
    first.unmount()
    const second = show(client)
    expect(within(await rowEl(7)).getByRole('status').textContent).toBe('Checking…')
    await act(async () => run.resolve({ kind: 'done', returned: RETURNED }))
    await screen.findByText(/a\.example: switched off/)
    second.unmount()
    show(client)
    await rowEl(7)
    expect(screen.queryByText(/a\.example: switched off/)).toBeNull()
  })
})

const SNAPSHOT: FundSnapshot = {
  network: 'mainnet',
  main: {
    address: MAIN,
    balance: 2_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: FIXED_MIN_USDC_RESERVE_MICROUSDC + 12_000_000n,
    escrowOptedIn: true,
    round: 50_000n,
  },
  grant: { id: '8', agent: testAddress(55), held: ownedGrant({ id: 8n }) },
  lease: new Uint8Array(32).fill(8),
  ticketMbr: 115_300n,
  minFee: 1_000n,
  algoUsdPrice: null,
  stuck: [],
}

describe('GrantList topping up', () => {
  beforeEach(() => {
    readSnapshot.mockResolvedValue(SNAPSHOT)
    loadGrantRows.mockResolvedValue([A(), B()])
  })

  it('opens for the row pressed, and runs with what the dialog read and priced', async () => {
    show()
    await press('Top up b.example')
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Up to $12.00')
    expect(within(dialog).getByText('Top up b.example')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('Add'), { target: { value: '5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Top up' }))
    const run = await started()
    expect(screen.queryByTestId('top-up-dialog')).toBeNull()
    const args = run.args[0] as RunTopUpArgs
    expect(args).toMatchObject({
      origin: 'https://b.example',
      network: 'mainnet',
      rail: 'algorand',
      credentialId: 'cred',
      addUsdc: 5_000_000n,
      ceiling: { algoFromMain: 3_000n, usdcToGrant: 5_000_000n, swapUsdc: 0n },
    })
    // The dialog's read and the run's alike.
    expect(m.fundArgs).toHaveLength(2)
    for (const fund of m.fundArgs) {
      expect(fund).toMatchObject({ pin: { network: 'mainnet', grantId: '8' }, mainAddress: MAIN })
    }
    const el = await rowEl(8)
    act(() => args.onStage?.('funding'))
    expect(within(el).getByRole('status').textContent).toBe('Sending…')
    loadGrantRows.mockResolvedValue([A(), B({ usdcBalance: 5_250_000n })])
    await act(async () => run.resolve({ kind: 'added', usdc: 5_000_000n, converted: false }))
    await waitFor(() => expect(el.textContent).toContain('Added $5.00.'))
    await waitFor(() => expect(el.textContent).toContain('$5.25'))
  })

  it('offers no Top up to an origin off the list, says why, and keeps the rest', async () => {
    vi.stubEnv('VITE_ZS_CONNECT_ORIGINS', 'https://b.example')
    show()
    const el = await rowEl(7)
    expect(el.textContent).toContain(
      'This app can no longer connect to ZeroSignal, so it can’t be topped up.',
    )
    expect(
      within(el)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Operators', 'Switch off'])
    expect(button('Top up b.example')).toBeTruthy()
  })

  it('offers no Top up to a local origin on mainnet, under a list allowing any', async () => {
    loadGrantRows.mockResolvedValue([row(7n, 'localhost')])
    show()
    expect(
      within(await rowEl(7))
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Operators', 'Switch off'])
  })
})

describe('GrantList changing operators', () => {
  const box = (dialog: HTMLElement, id: number) =>
    dialog.querySelector(`[data-operator-id="${id}"]`) as HTMLButtonElement

  it('opens on the ones the grant pays, and replaces the list on Save', async () => {
    loadGrantRows.mockResolvedValue([A(), B({ operators: [3n] })])
    show()
    await press('Operators b.example')
    const dialog = await screen.findByRole('dialog', { name: 'Operators b.example can pay' })
    expect(within(dialog).getByRole('group', { name: 'Operators b.example can pay' })).toBeTruthy()
    const ticked = () => [3, 4, 9].map((id) => box(dialog, id).getAttribute('aria-checked'))
    expect(ticked()).toEqual(['true', 'false', 'false'])
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    // Unchanged, it would pay a fee for nothing.
    expect(save.disabled).toBe(true)
    fireEvent.click(box(dialog, 4))
    expect(save.disabled).toBe(false)
    fireEvent.click(box(dialog, 4))
    expect(save.disabled).toBe(true)
    // The contract reads an empty list as any operator.
    fireEvent.click(box(dialog, 3))
    expect(within(dialog).getByText('Pick at least one operator.')).toBeTruthy()
    expect(save.disabled).toBe(true)
    fireEvent.click(box(dialog, 9))
    expect(ticked()).toEqual(['false', 'false', 'true'])
    fireEvent.click(save)
    const run = await started()
    expect(run.kind).toBe('operators')
    expect(run.args[0]).toMatchObject({ grantId: '8', mainAddress: MAIN })
    expect(run.args[1]).toEqual([9n])
    expect(screen.queryByTestId('operators-dialog')).toBeNull()
    await act(async () => run.resolve({ kind: 'changed' }))
    expect(await screen.findByText('Operators changed.')).toBeTruthy()
  })

  it('changes nothing on Cancel, and opens on the grant’s own list again', async () => {
    loadGrantRows.mockResolvedValue([A()])
    show()
    await press('Operators a.example')
    let dialog = await screen.findByTestId('operators-dialog')
    fireEvent.click(box(dialog, 4))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('operators-dialog')).toBeNull())
    await press('Operators a.example')
    dialog = await screen.findByTestId('operators-dialog')
    expect(box(dialog, 4).getAttribute('aria-checked')).toBe('false')
    expect(m.runs).toHaveLength(0)
  })
})

// A dialog is opened on one grant, account and network. The row a moved
// section shows carries another's figures, and a dropped one none.
describe('GrantList’s dialogs, when what is under them moves', () => {
  const DIALOGS = [
    ['Switch off', 'revoke-dialog'],
    ['Top up', 'top-up-dialog'],
    ['Operators', 'operators-dialog'],
  ] as const
  const MOVES = [
    ['the session’s account', () => ({ mainAddress: testAddress(2) })],
    ['the network', () => ({ network: 'testnet' as const })],
  ] as const

  beforeEach(() => readSnapshot.mockResolvedValue(SNAPSHOT))

  it.each(
    DIALOGS.flatMap(([label, id]) => MOVES.map(([what, move]) => [label, what, id, move] as const)),
  )('%s closes for good when %s moves', async (label, _what, id, move) => {
    const client = keeping()
    loadGrantRows.mockResolvedValue([A()])
    const view = show(client)
    await press(`${label} a.example`)
    await screen.findByTestId(id)
    const before = props
    props = { ...props, ...move() }
    view.rerender(tree(client))
    await waitFor(() => expect(screen.queryByTestId(id)).toBeNull())
    await rowEl(7)
    props = before
    view.rerender(tree(client))
    await rowEl(7)
    await act(soon)
    expect(screen.queryByTestId(id)).toBeNull()
    expect(m.runs).toHaveLength(0)
  })

  it.each(DIALOGS)('%s closes for good once a read drops its row', async (label, id) => {
    const client = keeping()
    loadGrantRows.mockResolvedValue([A(), B()])
    show(client)
    await press(`${label} a.example`)
    await screen.findByTestId(id)
    loadGrantRows.mockResolvedValue([B()])
    await readAgain(client)
    await waitFor(() => expect(screen.queryByTestId(id)).toBeNull())
    loadGrantRows.mockResolvedValue([A(), B()])
    await readAgain(client)
    await rowEl(7)
    await act(soon)
    expect(screen.queryByTestId(id)).toBeNull()
  })

  // The worker client and signer can be handed out again under an open dialog.
  it('runs with the session its button was pressed with', async () => {
    const client = keeping()
    loadGrantRows.mockResolvedValue([A()])
    const view = show(client)
    await press('Switch off a.example')
    const opened = props
    props = { ...props, client: {} as never, sign: vi.fn() }
    view.rerender(tree(client))
    const dialog = await screen.findByTestId('revoke-dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }))
    const { offDepsFor } = (await started()).args[0] as { offDepsFor: GrantListProps }
    expect(offDepsFor.client).toBe(opened.client)
    expect(offDepsFor.sign).toBe(opened.sign)
  })
})
