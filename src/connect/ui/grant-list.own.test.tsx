/* @vitest-environment jsdom */
// The user's own grants in Settings → App accounts, and the dialogs only they
// have. What a site's row does is ./grant-list.test's.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GRANT_KEY_MBR, GRANT_MBR, grantCalls, type OwnedGrantTicket } from '@txnlab/zerosignal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../../funding/convert'
import { fakeOperator } from '../../test/fake-discovery'
import {
  NO_LIMIT,
  grantKey,
  ownedGrant,
  testAddress,
  type OwnedGrantOverrides,
} from '../../test/grants'
import type { FundCeiling, FundSnapshot, FundStage } from '../fund'
import type { GrantRow } from '../grant-rows'

type Settle = { args: unknown[]; resolve(value: unknown): void; reject(err: unknown): void }
const m = vi.hoisted(() => {
  const pending: Record<string, unknown[]> = {}
  return {
    operators: [] as unknown[],
    pending,
    open(kind: string, args: unknown[]) {
      return new Promise((resolve, reject) => {
        ;(pending[kind] ??= []).push({ args, resolve, reject })
      })
    },
  }
})
const loadGrantRows = vi.fn(async (): Promise<GrantRow[]> => [])
const readSnapshot = vi.fn(async (): Promise<FundSnapshot> => SNAPSHOT)
const assertUserVerification = vi.fn(async (_cred: string) => {})
const agentToken = vi.fn(async (...args: unknown[]) => `zsg1:token-${args[2]}`)
const saveGrantName = vi.fn(async (..._args: unknown[]) => ({}))

vi.mock('../../auth/webauthn', () => ({
  assertUserVerification: (cred: string) => assertUserVerification(cred),
}))
vi.mock('../grant-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../grant-rows')>()),
  loadGrantRows: () => loadGrantRows(),
}))
vi.mock('../agent-fund', () => ({
  agentCreateDeps: (args: { setup: unknown }) => ({
    args,
    readSnapshot: async () => ({ ...(await readSnapshot()), setup: args.setup }),
    quoteSwap: async () => 200_000n,
  }),
  agentTopUpDeps: () => ({ readSnapshot: () => readSnapshot(), quoteSwap: async () => 0n }),
  runAgentCreate: (...args: unknown[]) => m.open('create', args),
}))
vi.mock('../agent-secret', () => ({
  addAgentKey: (...args: unknown[]) => m.open('add', args),
}))
vi.mock('../agent-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-keys')>()),
  agentToken: (...args: unknown[]) => agentToken(...args),
}))
vi.mock('../agent-names', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agent-names')>()),
  saveGrantName: (...args: unknown[]) => saveGrantName(...args),
}))
vi.mock('../connect-codecs', () => ({ connectCodecs: async () => ({ store: 'STORE' }) }))
vi.mock('../../algorand/escrow-app-id', () => ({ resolveEscrowAppId: () => 1001n }))
vi.mock('../grant-owner', () => ({
  grantOffDeps: () => ({}),
  changeGrant: (...args: unknown[]) => m.open('change', args),
  changeOperators: (...args: unknown[]) => m.open('operators', args),
  releaseTickets: (...args: unknown[]) => m.open('release', args),
}))
vi.mock('../top-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../top-up')>()),
  runTopUp: (...args: unknown[]) => m.open('top-up', args),
}))
vi.mock('../op-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../op-lock')>()),
  withConnectLock: async (_main: string, fn: () => Promise<unknown>) => fn(),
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

const { agentGrantOf, grantRowOf } = await import('../grant-rows')
const { grantNamesMerged } = await import('../agent-names')
const { GrantList } = await import('./grant-list')
const { resetGrantRunsForTests, startSecretStop } = await import('../grant-runs')

const MAIN = testAddress(1)
const MBR = 115_300n
const main = { address: MAIN, balance: 5_000_000n, minBalance: 471_000n, usdc: 1_000_000n }
const SNAPSHOT: FundSnapshot = {
  network: 'mainnet',
  main: {
    ...main,
    authAddress: null,
    usdc: FIXED_MIN_USDC_RESERVE_MICROUSDC + 12_000_000n,
    escrowOptedIn: true,
    round: 50_000n,
  },
  grant: { id: '12', agent: testAddress(55), held: null },
  lease: new Uint8Array(32).fill(8),
  ticketMbr: MBR,
  minFee: 1_000n,
  algoUsdPrice: null,
  stuck: [],
}

const [KEY_0, KEY_1, OTHER] = [55, 56, 60].map(testAddress)
const known = new Map([
  [KEY_0, 0],
  [KEY_1, 1],
])
/** A grant of the user's own, as the list reads it. */
const own = (name = 'Nightly CI', over: OwnedGrantOverrides = {}): GrantRow => {
  const grant = ownedGrant({ keys: [grantKey(KEY_0, { totalSpent: 120_000n })], ...over })
  return {
    ...grantRowOf({ main, grant, ticketMbr: MBR, minFee: 1_000n }, null),
    agent: agentGrantOf(grant, known, { name, nextKey: 1 }, MBR, 1_000),
  }
}
const site = () =>
  grantRowOf(
    { main, grant: ownedGrant({ id: 8n }), ticketMbr: MBR, minFee: 1_000n },
    'https://a.example',
  )

const client = {} as never
const sign = vi.fn()
const show = () => {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const listOf = (mainAddress: string) => (
    <QueryClientProvider client={queries}>
      <GrantList
        client={client}
        sign={sign}
        mainAddress={mainAddress}
        credentialId="cred"
        network="mainnet"
      />
    </QueryClientProvider>
  )
  const { rerender } = render(listOf(MAIN))
  return { switchTo: (mainAddress: string) => rerender(listOf(mainAddress)) }
}
const rowEl = (id = 7) => screen.findByTestId(`app-grant-row-${id}`)
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))
const started = async (kind: string) => {
  await waitFor(() => expect(m.pending[kind]).toHaveLength(1))
  return m.pending[kind][0] as Settle
}
const button = (el: HTMLElement, name: string) =>
  within(el).getByRole('button', { name }) as HTMLButtonElement
const type = (el: HTMLElement, label: string, value: string) =>
  fireEvent.change(within(el).getByLabelText(label), { target: { value } })
const pick = async (el: HTMLElement, label: string, option: string) => {
  fireEvent.keyDown(within(el).getByLabelText(label), { key: 'Enter' })
  fireEvent.keyDown(await screen.findByRole('option', { name: option }), { key: 'Enter' })
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  resetGrantRunsForTests()
  for (const kind of Object.keys(m.pending)) delete m.pending[kind]
  m.operators.length = 0
  m.operators.push(
    ...[3, 9].map((id) =>
      fakeOperator(
        { id, serves: { m: { inputUsdPer1m: 1, outputUsdPer1m: 1, contextWindow: 1_000 } } },
        Date.now(),
      ),
    ),
  )
  loadGrantRows.mockReset().mockResolvedValue([own()])
  readSnapshot.mockReset().mockResolvedValue(SNAPSHOT)
  assertUserVerification.mockReset().mockResolvedValue(undefined)
})
afterEach(cleanup)

describe('the user’s own grants', () => {
  it('are listed apart from the apps, by the user’s names', async () => {
    loadGrantRows.mockResolvedValue([site(), own()])
    show()
    const el = await rowEl()
    expect(screen.getByTestId('own-grants-list').contains(el)).toBe(true)
    expect(screen.getByTestId('app-grants-list').contains(await rowEl(8))).toBe(true)
    expect(el.textContent).toContain('Nightly CI')
    expect(el.textContent).toContain('$0.25')
    // zs-proxy knows it by nothing else.
    expect(within(el).getByText('Grant 7')).toBeTruthy()
    expect(
      within(el)
        .getAllByRole('button')
        .map((b) => [b.textContent, b.getAttribute('aria-label')]),
    ).toEqual(
      ['Secrets', 'Top up', 'Limits', 'Operators', 'Rename', 'Switch off'].map((label) => [
        label,
        `${label} Nightly CI`,
      ]),
    )
  })

  it('says there are none, in each list by itself', async () => {
    loadGrantRows.mockResolvedValue([own()])
    show()
    await rowEl()
    expect(screen.getByTestId('app-accounts-empty')).toBeTruthy()
    expect(screen.queryByTestId('own-grants-empty')).toBeNull()
    cleanup()
    loadGrantRows.mockResolvedValue([site()])
    show()
    await rowEl(8)
    expect(screen.getByTestId('own-grants-empty')).toBeTruthy()
    expect(screen.queryByTestId('app-accounts-empty')).toBeNull()
  })

  it('shows a name that sync brings in', async () => {
    loadGrantRows.mockResolvedValue([own('')])
    show()
    expect((await rowEl()).textContent).toContain('Grant 7')
    loadGrantRows.mockResolvedValue([own()])
    act(() => grantNamesMerged())
    await waitFor(async () => expect((await rowEl()).textContent).toContain('Nightly CI'))
  })

  it('are topped up as the grant they are, with no site', async () => {
    const held = ownedGrant()
    readSnapshot.mockResolvedValue({ ...SNAPSHOT, grant: { id: '7', agent: KEY_0, held } })
    show()
    await press('Top up Nightly CI')
    const dialog = await screen.findByTestId('top-up-dialog')
    await within(dialog).findByText('Up to $12.00')
    type(dialog, 'Add', '5')
    fireEvent.click(button(dialog, 'Top up'))
    const run = await started('top-up')
    expect(run.args[0]).toMatchObject({ origin: null, addUsdc: 5_000_000n })
    await act(async () =>
      run.resolve({ kind: 'refused', reason: 'switched-off', converted: false }),
    )
    expect(await screen.findByText(/^This grant has been switched off/)).toBeTruthy()
  })

  it('are called grants, not apps, in what a run says', async () => {
    const overdue = [{ verdict: 'refundInactive' } as OwnedGrantTicket]
    loadGrantRows.mockResolvedValue([{ ...own('Nightly CI', { openTickets: 1n }), overdue }])
    show()
    await press('Free it up Nightly CI')
    const run = await started('release')
    await act(async () => run.resolve(1))
    expect(
      await screen.findByText('1 request freed up. The grant has the unspent money back.'),
    ).toBeTruthy()
  })

  // Until then it still offers what the grant offered before.
  it('offers nothing after a run until the grant has been read again', async () => {
    show()
    await press('Limits Nightly CI')
    const dialog = await screen.findByTestId('limits-dialog')
    type(dialog, 'Daily limit', '1')
    fireEvent.click(button(dialog, 'Save'))
    const run = await started('change')
    let answer: (rows: GrantRow[]) => void = () => {}
    loadGrantRows.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    await act(async () => run.resolve({ kind: 'changed' }))
    expect(await screen.findByText('Limits changed.')).toBeTruthy()
    const el = await rowEl()
    expect(within(el).queryAllByRole('button')).toEqual([])
    await act(async () => answer([own()]))
    await waitFor(() => expect(within(el).queryAllByRole('button')).toHaveLength(6))
  })
})

describe('New grant', () => {
  const open = async (limit = 'Up to $12.00') => {
    show()
    await rowEl()
    fireEvent.click(screen.getByRole('button', { name: 'New grant' }))
    const dialog = await screen.findByTestId('new-grant-dialog')
    await within(dialog).findByText(limit)
    return dialog
  }
  const fill = (dialog: HTMLElement) => {
    type(dialog, 'Name', '  Deploy   bot ')
    type(dialog, 'Amount', '5')
  }

  it('makes what was typed, at the cost it showed', async () => {
    const dialog = await open()
    const create = button(dialog, 'Create grant')
    expect(create.disabled).toBe(true)
    fill(dialog)
    type(dialog, 'Daily limit', '1')
    type(dialog, 'Requests at once', '6')
    await pick(dialog, 'Ends', 'Never')
    fireEvent.click(create)
    const run = await started('create')
    expect(assertUserVerification).toHaveBeenCalledExactlyOnceWith('cred')
    const [usdc, operators, ceiling, deps] = run.args as [
      bigint,
      bigint[],
      FundCeiling,
      { args: unknown },
    ]
    expect(usdc).toBe(5_000_000n)
    expect(operators).toEqual([3n, 9n])
    expect(ceiling).toEqual({
      algoFromMain: GRANT_MBR + GRANT_KEY_MBR + 6n * MBR + 5_000n,
      usdcToGrant: 5_000_000n,
      swapUsdc: 0n,
    })
    expect(deps.args).toMatchObject({
      name: 'Deploy bot',
      setup: { expiresAt: NO_LIMIT, dailyLimit: 1_000_000n, slots: 6n },
      mainAddress: MAIN,
      credentialId: 'cred',
      client,
      sign,
    })
    expect(create.disabled).toBe(true)
    const onStage = run.args[4] as (stage: FundStage) => void
    act(() => onStage('funding'))
    expect(within(dialog).getByText('Sending…').getAttribute('role')).toBe('status')
  })

  it('shows the secret of the one it made, once', async () => {
    const dialog = await open()
    fill(dialog)
    fireEvent.click(button(dialog, 'Create grant'))
    const run = await started('create')
    await act(async () => run.resolve({ kind: 'funded', snapshot: SNAPSHOT }))
    expect(await within(dialog).findByText('Deploy bot is ready')).toBeTruthy()
    expect(within(dialog).getByTestId('grant-secret').textContent).toBe('zsg1:token-0')
    expect(agentToken).toHaveBeenCalledExactlyOnceWith(client, '12', 0, testAddress(55))

    fireEvent.click(button(dialog, 'Done'))
    await waitFor(() => expect(screen.queryByTestId('new-grant-dialog')).toBeNull())
    expect(document.body.textContent).not.toContain('zsg1:')
    fireEvent.click(screen.getByRole('button', { name: 'New grant' }))
    const again = await screen.findByTestId('new-grant-dialog')
    expect(again.textContent).not.toContain('zsg1:')
    expect((within(again).getByLabelText('Name') as HTMLInputElement).value).toBe('')
  })

  it('ends in 30 days unless told otherwise', async () => {
    const dialog = await open()
    fill(dialog)
    const before = BigInt(Math.floor(Date.now() / 1000))
    fireEvent.click(button(dialog, 'Create grant'))
    const { args } = (await started('create')).args[3] as {
      args: { setup: { expiresAt: bigint; dailyLimit: bigint; slots: bigint } }
    }
    const days = args.setup.expiresAt - before
    expect(days >= 30n * 86_400n && days < 30n * 86_400n + 60n).toBe(true)
    expect(args.setup).toMatchObject({ dailyLimit: NO_LIMIT, slots: 4n })
  })

  it.each([
    ['no name', 'Name', '   '],
    ['no amount', 'Amount', ''],
    ['an amount of nothing', 'Amount', '0'],
    ['more than the account can spare', 'Amount', '12.01'],
    ['a daily limit of nothing', 'Daily limit', '0'],
    ['a daily limit that is no amount', 'Daily limit', 'x'],
    ['no request at once', 'Requests at once', '0'],
    ['more requests at once than it offers', 'Requests at once', '21'],
    ['part of a request', 'Requests at once', '1.5'],
  ])('can’t be created with %s', async (_what, label, value) => {
    const dialog = await open()
    fill(dialog)
    expect(button(dialog, 'Create grant').disabled).toBe(false)
    type(dialog, label, value)
    expect(button(dialog, 'Create grant').disabled).toBe(true)
  })

  it('takes as many requests at once as it offers', async () => {
    const dialog = await open()
    fill(dialog)
    type(dialog, 'Requests at once', '20')
    expect(button(dialog, 'Create grant').disabled).toBe(false)
  })

  // The router's rate is asked for once, before the number is typed.
  it('prices a conversion for any number of requests at once', async () => {
    const enoughForOne = main.minBalance + 300_000n
    readSnapshot.mockResolvedValue({
      ...SNAPSHOT,
      main: { ...SNAPSHOT.main, balance: enoughForOne },
    })
    // Less than with ALGO enough: some USDC goes on the conversion.
    const dialog = await open('Up to $11.81')
    fill(dialog)
    type(dialog, 'Requests at once', '1')
    fireEvent.click(button(dialog, 'Create grant'))
    const run = await started('create')
    expect((run.args[2] as FundCeiling).swapUsdc).toBe(0n)
    await act(async () => run.resolve({ kind: 'refused', reason: 'costs-more' }))
    await waitFor(() => expect(button(dialog, 'Create grant').disabled).toBe(false))
    type(dialog, 'Requests at once', '6')
    expect(button(dialog, 'Create grant').disabled).toBe(false)
    fireEvent.click(button(dialog, 'Create grant'))
    await waitFor(() => expect(m.pending.create).toHaveLength(2))
    expect(((m.pending.create[1] as Settle).args[2] as FundCeiling).swapUsdc > 0n).toBe(true)
  })

  it('closes when another account is loaded', async () => {
    const { switchTo } = show()
    await rowEl()
    fireEvent.click(screen.getByRole('button', { name: 'New grant' }))
    await screen.findByTestId('new-grant-dialog')
    switchTo(testAddress(2))
    await waitFor(() => expect(screen.queryByTestId('new-grant-dialog')).toBeNull())
  })

  it('waits while another run is under way', async () => {
    const dialog = await open()
    fill(dialog)
    expect(button(dialog, 'Create grant').disabled).toBe(false)
    act(() =>
      startSecretStop({
        network: 'mainnet',
        mainAddress: MAIN,
        grantId: '7',
        client,
        sign,
        agent: KEY_0,
        onSettled: () => {},
      }),
    )
    expect(button(dialog, 'Create grant').disabled).toBe(true)
    await act(async () => (await started('change')).resolve({ kind: 'changed' }))
    await waitFor(() => expect(button(dialog, 'Create grant').disabled).toBe(false))
  })

  it('leaves an earlier failure to the list', async () => {
    const dialog = await open()
    fill(dialog)
    fireEvent.click(button(dialog, 'Create grant'))
    const run = await started('create')
    await act(async () => run.resolve({ kind: 'refused', reason: 'costs-more' }))
    await within(dialog).findByRole('alert')
    fireEvent.click(button(dialog, 'Cancel'))
    expect((await screen.findByRole('alert')).textContent).toContain('The cost changed')
    fireEvent.click(screen.getByRole('button', { name: 'New grant' }))
    const again = await screen.findByTestId('new-grant-dialog')
    await within(again).findByText('Up to $12.00')
    expect(within(again).queryByRole('alert')).toBeNull()
  })

  it('can’t be created with no operator, which the contract reads as any', async () => {
    const dialog = await open()
    fill(dialog)
    for (const id of [3, 9]) {
      fireEvent.click(dialog.querySelector(`[data-operator-id="${id}"]`)!)
    }
    expect(within(dialog).getByText('Pick at least one operator.')).toBeTruthy()
    expect(button(dialog, 'Create grant').disabled).toBe(true)
  })

  it('goes on when the dialog is closed, and says in the list what came of it', async () => {
    const dialog = await open()
    fill(dialog)
    fireEvent.click(button(dialog, 'Create grant'))
    const run = await started('create')
    fireEvent.click(button(dialog, 'Close'))
    await waitFor(() => expect(screen.queryByTestId('new-grant-dialog')).toBeNull())
    expect(screen.getByRole('status').textContent).toBe('New grant: Checking…')
    expect((screen.getByRole('button', { name: 'New grant' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await act(async () => run.resolve({ kind: 'funded', snapshot: SNAPSHOT }))
    expect(await screen.findByText('Deploy bot was made.')).toBeTruthy()
    expect(document.body.textContent).not.toContain('zsg1:')
  })

  it('reads the account again after a failure, and can be tried again', async () => {
    const dialog = await open()
    fill(dialog)
    fireEvent.click(button(dialog, 'Create grant'))
    const reads = readSnapshot.mock.calls.length
    const run = await started('create')
    await act(async () => run.resolve({ kind: 'refused', reason: 'costs-more' }))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('The cost changed')
    await waitFor(() => expect(readSnapshot.mock.calls.length).toBe(reads + 1))
    await waitFor(() => expect(button(dialog, 'Create grant').disabled).toBe(false))
  })

  // The first may be on chain already, and a second would take as much again.
  it('can’t be tried again while the first may have been made', async () => {
    const dialog = await open()
    fill(dialog)
    fireEvent.click(button(dialog, 'Create grant'))
    const run = await started('create')
    act(() => (run.args[4] as (stage: FundStage) => void)('funding'))
    await act(async () => run.reject(new Error('timed out')))
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'your grants will show it if it was',
    )
    await act(async () => new Promise((r) => setTimeout(r, 20)))
    expect(button(dialog, 'Create grant').disabled).toBe(true)
  })

  it('says why the cost can’t be read, and reads again on Try again', async () => {
    readSnapshot.mockRejectedValueOnce(new Error('offline'))
    show()
    await rowEl()
    fireEvent.click(screen.getByRole('button', { name: 'New grant' }))
    const dialog = await screen.findByTestId('new-grant-dialog')
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Could not read your account.',
    )
    fireEvent.click(button(dialog, 'Try again'))
    await within(dialog).findByText('Up to $12.00')
    expect(within(dialog).queryByRole('alert')).toBeNull()
  })
})

describe('Secrets', () => {
  const TWO = {
    keys: [grantKey(KEY_0), grantKey(KEY_1, { status: 2 }), grantKey(OTHER)],
  }
  const open = async () => {
    show()
    await press('Secrets Nightly CI')
    return screen.findByTestId('secrets-dialog')
  }

  it('lists each, and shows one again after a passkey check', async () => {
    loadGrantRows.mockResolvedValue([own('Nightly CI', TWO)])
    const dialog = await open()
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringContaining('Secret 1Works.'),
      expect.stringContaining('Secret 2Stopped.'),
      expect.stringContaining('Made with another toolWorks.'),
    ])
    // A stopped one opens nothing, and another tool's can't be derived.
    expect(within(dialog).getAllByRole('button', { name: /^Show/ })).toHaveLength(1)
    expect(within(dialog).getAllByRole('button', { name: /^Stop/ })).toHaveLength(2)
    fireEvent.click(button(dialog, 'Show Secret 1'))
    expect((await within(dialog).findByTestId('grant-secret')).textContent).toBe('zsg1:token-0')
    expect(assertUserVerification).toHaveBeenCalledExactlyOnceWith('cred')
    expect(agentToken).toHaveBeenCalledExactlyOnceWith(client, '7', 0, KEY_0)
    fireEvent.click(button(dialog, 'Done'))
    await waitFor(() => expect(screen.queryByTestId('secrets-dialog')).toBeNull())
    expect(document.body.textContent).not.toContain('zsg1:')
  })

  it('gives the address of each, whole when copied, as zs-proxy takes it', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal(
      'navigator',
      Object.assign(Object.create(navigator), { clipboard: { writeText } }),
    )
    try {
      loadGrantRows.mockResolvedValue([own('Nightly CI', TWO)])
      const items = within(await open()).getAllByRole('listitem')
      for (const [i, address] of [KEY_0, KEY_1, OTHER].entries()) {
        const short = `${address.slice(0, 6)}…${address.slice(-4)}`
        expect(items[i].textContent).toContain(`Address ${short}`)
        fireEvent.click(button(items[i], `Copy address ${short}`))
        await within(items[i]).findByRole('button', { name: `Copied address ${short}` })
        expect(writeText).toHaveBeenLastCalledWith(address)
      }
      expect(assertUserVerification).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows nothing without the passkey', async () => {
    assertUserVerification.mockRejectedValue(new Error('cancelled'))
    const dialog = await open()
    fireEvent.click(button(dialog, 'Show Secret 1'))
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Your passkey is needed to show a secret.',
    )
    expect(agentToken).not.toHaveBeenCalled()
    expect(within(dialog).queryByTestId('grant-secret')).toBeNull()
  })

  it('stops one only once that is confirmed', async () => {
    const dialog = await open()
    fireEvent.click(button(dialog, 'Stop Secret 1'))
    expect(m.pending.change).toBeUndefined()
    fireEvent.click(button(dialog, 'Cancel'))
    fireEvent.click(button(dialog, 'Stop Secret 1'))
    fireEvent.click(button(dialog, 'Stop it'))
    const run = await started('change')
    expect(run.args[0]).toMatchObject({ grantId: '7', agent: KEY_0 })
    expect(assertUserVerification).not.toHaveBeenCalled()
    const reads = loadGrantRows.mock.calls.length
    await act(async () => run.resolve({ kind: 'changed' }))
    expect((await within(dialog).findByRole('status')).textContent).toBe('Secret stopped.')
    await waitFor(() => expect(loadGrantRows.mock.calls.length).toBe(reads + 1))
  })

  // On screen, a secret must be the one the user last asked for.
  describe('takes the one on screen away', () => {
    const shown = async () => {
      loadGrantRows.mockResolvedValue([
        own('Nightly CI', { keys: [grantKey(KEY_0), grantKey(KEY_1)] }),
      ])
      const dialog = await open()
      fireEvent.click(button(dialog, 'Show Secret 1'))
      await within(dialog).findByTestId('grant-secret')
      assertUserVerification.mockRejectedValue(new Error('cancelled'))
      return dialog
    }
    const gone = (dialog: HTMLElement) =>
      expect(within(dialog).queryByTestId('grant-secret')).toBeNull()

    it('when one is stopped', async () => {
      const dialog = await shown()
      fireEvent.click(button(dialog, 'Stop Secret 1'))
      fireEvent.click(button(dialog, 'Stop it'))
      gone(dialog)
    })

    it('when another is asked for, and not shown', async () => {
      const dialog = await shown()
      fireEvent.click(button(dialog, 'Show Secret 2'))
      await within(dialog).findByRole('alert')
      gone(dialog)
    })

    it('when a new one is asked for, and not made', async () => {
      const dialog = await shown()
      fireEvent.click(button(dialog, 'New secret'))
      fireEvent.click(button(dialog, 'Make secret'))
      await within(dialog).findByRole('alert')
      gone(dialog)
    })
  })

  it('asks for the passkey once, however often Show is pressed', async () => {
    let answer = () => {}
    assertUserVerification.mockImplementation(
      () => new Promise<void>((resolve) => (answer = resolve)),
    )
    const dialog = await open()
    fireEvent.click(button(dialog, 'Show Secret 1'))
    fireEvent.click(button(dialog, 'Show Secret 1'))
    await act(async () => answer())
    expect(await within(dialog).findByTestId('grant-secret')).toBeTruthy()
    expect(assertUserVerification).toHaveBeenCalledTimes(1)
  })

  // It can work again when its limits are changed with another tool.
  it.each([
    ['has expired', { expiresAt: 1n }],
    ['has spent all it may', { totalSpent: 5n, totalLimit: 5n }],
  ])('still shows and stops one that %s', async (_what, over) => {
    loadGrantRows.mockResolvedValue([own('Nightly CI', { keys: [grantKey(KEY_0, over)] })])
    const dialog = await open()
    expect(button(dialog, 'Show Secret 1').disabled).toBe(false)
    expect(button(dialog, 'Stop Secret 1').disabled).toBe(false)
  })

  it('leaves the failure of an earlier run to the row', async () => {
    show()
    await press('Limits Nightly CI')
    const limits = await screen.findByTestId('limits-dialog')
    type(limits, 'Daily limit', '1')
    fireEvent.click(button(limits, 'Save'))
    const run = await started('change')
    await act(async () => run.reject(new Error('offline')))
    await within(await rowEl()).findByRole('alert')
    await waitFor(() => expect(button(document.body, 'Secrets Nightly CI').disabled).toBe(false))
    await press('Secrets Nightly CI')
    const dialog = await screen.findByTestId('secrets-dialog')
    expect(within(dialog).queryByRole('alert')).toBeNull()
  })

  it('makes a new one with limits of its own, and shows it', async () => {
    const dialog = await open()
    fireEvent.click(button(dialog, 'New secret'))
    const form = within(dialog).getByRole('form', { name: 'New secret' })
    expect(form.textContent).toContain('adds 0.062 ALGO to the grant’s deposit')
    type(form, 'Daily limit', '0')
    expect(button(form, 'Make secret').disabled).toBe(true)
    type(form, 'Daily limit', '1')
    for (const none of ['0', 'abc']) {
      type(form, 'Limit in all', none)
      expect(button(form, 'Make secret').disabled).toBe(true)
    }
    type(form, 'Limit in all', '3')
    fireEvent.click(button(form, 'Make secret'))
    const run = await started('add')
    expect(run.args[1]).toEqual({
      expiresAt: NO_LIMIT,
      dailyLimit: 1_000_000n,
      totalLimit: 3_000_000n,
    })
    expect(assertUserVerification).toHaveBeenCalledTimes(1)
    await act(async () =>
      run.resolve({
        outcome: { kind: 'changed' },
        made: { grantId: '7', index: 1, agent: KEY_1 },
      }),
    )
    expect((await within(dialog).findByTestId('grant-secret')).textContent).toBe('zsg1:token-1')
  })

  it('offers no new one once the grant has all it can have', async () => {
    const keys = Array.from({ length: 12 }, (_, i) => grantKey(testAddress(100 + i)))
    loadGrantRows.mockResolvedValue([own('Nightly CI', { keys })])
    const dialog = await open()
    expect(within(dialog).queryByRole('button', { name: 'New secret' })).toBeNull()
    expect(dialog.textContent).toContain('This grant can’t have another secret.')
  })
})

describe('Limits', () => {
  const open = async (over: OwnedGrantOverrides = {}) => {
    loadGrantRows.mockResolvedValue([own('Nightly CI', over)])
    show()
    await press('Limits Nightly CI')
    return screen.findByTestId('limits-dialog')
  }
  type Plan = (grant: unknown, mbr: bigint) => { calls: unknown[]; deposit: bigint }
  const MANY = {
    algoBalance: 30n * MBR,
    keys: [grantKey(KEY_0, { maxOpenTickets: 30n })],
  }

  it('starts from the grant’s own, and sends only what changed', async () => {
    const dialog = await open({ dailyLimit: 2_500_000n, expiresAt: 1_900_000_000n })
    const save = button(dialog, 'Save')
    expect((within(dialog).getByLabelText('Daily limit') as HTMLInputElement).value).toBe('2.50')
    expect((within(dialog).getByLabelText('Requests at once') as HTMLInputElement).value).toBe('4')
    // Unchanged, it would pay a fee for nothing.
    expect(save.disabled).toBe(true)
    type(dialog, 'Requests at once', '6')
    expect(dialog.textContent).toContain('Adds 0.231 ALGO to its deposit')
    type(dialog, 'Requests at once', '4')
    expect(save.disabled).toBe(true)
    type(dialog, 'Daily limit', '')
    fireEvent.click(save)
    const run = await started('change')
    expect(screen.queryByTestId('limits-dialog')).toBeNull()
    const grant = ownedGrant({ dailyLimit: 2_500_000n, expiresAt: 1_900_000_000n })
    const { calls, deposit } = (run.args[1] as Plan)(grant, MBR)
    expect(deposit).toBe(0n)
    expect(calls).toEqual([expect.objectContaining({ method: 'updateGrant' })])
    expect((calls[0] as { args: unknown[] }).args.slice(1, 3)).toEqual([1_900_000_000n, NO_LIMIT])
    await act(async () => run.resolve({ kind: 'changed' }))
    expect(await screen.findByText('Limits changed.')).toBeTruthy()
  })

  // Another device can have changed the rest while the dialog was open.
  it('leaves what wasn’t touched to the chain, and pays no more than it showed', async () => {
    const dialog = await open()
    type(dialog, 'Daily limit', '1')
    fireEvent.click(button(dialog, 'Save'))
    const run = await started('change')
    const lowered = ownedGrant({
      algoBalance: MBR,
      expiresAt: 1_900_000_000n,
      keys: [grantKey(KEY_0, { maxOpenTickets: 1n })],
    })
    const { calls, deposit } = (run.args[1] as Plan)(lowered, MBR)
    expect(deposit).toBe(0n)
    expect((calls[0] as { args: unknown[] }).args.slice(1, 3)).toEqual([1_900_000_000n, 1_000_000n])
    expect(calls).toHaveLength(1)
    expect(run.args[3]).toBe(0n)
    await act(async () => run.resolve({ kind: 'changed' }))
    // The deposit is only touched for a number the user changed.
    expect(m.pending.change).toHaveLength(1)
  })

  it('keeps to what it showed when the list is read again under it', async () => {
    const dialog = await open()
    loadGrantRows.mockResolvedValue([own('Renamed', { dailyLimit: 2_000_000n })])
    act(() => grantNamesMerged())
    await waitFor(async () => expect((await rowEl()).textContent).toContain('Renamed'))
    await pick(dialog, 'Ends', 'In a year')
    fireEvent.click(button(dialog, 'Save'))
    const plan = (await started('change')).args[1] as Plan
    const { calls } = plan(ownedGrant({ dailyLimit: 2_000_000n }), MBR)
    expect((calls[0] as { args: unknown[] }).args[2]).toBe(2_000_000n)
  })

  // Set with another tool. What the dialog wouldn't take is not in the way of
  // changing something else, and is left as it is.
  it.each<[string, OwnedGrantOverrides]>([
    ['a deposit too small for one request', { algoBalance: MBR - 1n }],
    ['more requests at once than it offers', MANY],
    ['a daily limit larger than it takes', { dailyLimit: 10n ** 13n }],
  ])('changes the end of a grant with %s, and nothing else', async (_what, over) => {
    const dialog = await open(over)
    expect(button(dialog, 'Save').disabled).toBe(true)
    await pick(dialog, 'Ends', 'In a year')
    fireEvent.click(button(dialog, 'Save'))
    const run = await started('change')
    const grant = ownedGrant(over)
    const { calls, deposit } = (run.args[1] as Plan)(grant, MBR)
    expect(calls).toEqual([expect.objectContaining({ method: 'updateGrant' })])
    expect((calls[0] as { args: unknown[] }).args[2]).toBe(grant.dailyLimit)
    expect(deposit).toBe(0n)
    await act(async () => run.resolve({ kind: 'changed' }))
    // No deposit comes out either.
    expect(m.pending.change).toHaveLength(1)
  })

  it('lowers a number of requests larger than it offers', async () => {
    const dialog = await open(MANY)
    type(dialog, 'Requests at once', '25')
    expect(button(dialog, 'Save').disabled).toBe(false)
    type(dialog, 'Requests at once', '31')
    expect(button(dialog, 'Save').disabled).toBe(true)
  })

  it('says what more requests at once cost, and holds the run to it', async () => {
    const dialog = await open()
    type(dialog, 'Requests at once', '6')
    expect(dialog.textContent).toContain('Adds 0.231 ALGO to its deposit')
    fireEvent.click(button(dialog, 'Save'))
    expect((await started('change')).args[3]).toBe(2n * MBR)
  })

  it('offers the deposit that open requests held back, once they have ended', async () => {
    const over = { keys: [grantKey(KEY_0, { maxOpenTickets: 1n })] }
    const dialog = await open({ ...over, openTickets: 4n })
    expect((within(dialog).getByLabelText('Requests at once') as HTMLInputElement).value).toBe('1')
    expect(dialog.textContent).toContain('Open requests hold about 0.35 ALGO of its deposit')
    expect(button(dialog, 'Save').disabled).toBe(true)
    cleanup()
    const later = await open(over)
    expect(later.textContent).toContain('About 0.35 ALGO of its deposit comes back')
    fireEvent.click(button(later, 'Save'))
    const run = await started('change')
    // Raised on another device since: saving the deposit alone must not undo it.
    const raised = ownedGrant({ keys: [grantKey(KEY_0, { maxOpenTickets: 3n })] })
    expect((run.args[1] as Plan)(raised, MBR).calls).toEqual([])
    await act(async () => run.resolve({ kind: 'nothing-to-do' }))
    await waitFor(() => expect(m.pending.change).toHaveLength(2))
    const spare = ((m.pending.change[1] as Settle).args[1] as Plan)(raised, MBR)
    expect(spare.calls).toEqual([grantCalls.withdraw('7', { deposit: MBR })])
  })

  it('has no number to set while none of its secrets is left', async () => {
    const dialog = await open({ keys: [grantKey(KEY_0, { status: 2 })] })
    const field = within(dialog).getByLabelText('Requests at once') as HTMLInputElement
    expect(field.disabled).toBe(true)
    expect(dialog.textContent).toContain('once the grant has a secret that works')
    type(dialog, 'Daily limit', '1')
    expect(button(dialog, 'Save').disabled).toBe(false)
  })

  it('takes a later end', async () => {
    const dialog = await open()
    await pick(dialog, 'Ends', 'In a year')
    const before = BigInt(Math.floor(Date.now() / 1000))
    fireEvent.click(button(dialog, 'Save'))
    const { calls } = ((await started('change')).args[1] as Plan)(ownedGrant(), MBR)
    const expiresAt = (calls[0] as { args: bigint[] }).args[1]
    expect(expiresAt - before >= 365n * 86_400n - 60n).toBe(true)
    expect(expiresAt).not.toBe(NO_LIMIT)
  })

  it.each([
    ['Daily limit', '0'],
    ['Requests at once', '0'],
    ['Requests at once', '21'],
  ])('can’t save %s of %s', async (label, value) => {
    const dialog = await open()
    type(dialog, label, value)
    expect(button(dialog, 'Save').disabled).toBe(true)
  })
})

describe('Rename', () => {
  it('keeps the new name on this device, and sends nothing', async () => {
    show()
    await press('Rename Nightly CI')
    const dialog = await screen.findByTestId('rename-dialog')
    const save = button(dialog, 'Save')
    expect(save.disabled).toBe(true)
    type(dialog, 'Name', '   ')
    expect(save.disabled).toBe(true)
    type(dialog, 'Name', ' Weekly  CI ')
    loadGrantRows.mockResolvedValue([own('Weekly CI')])
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByTestId('rename-dialog')).toBeNull())
    expect(saveGrantName).toHaveBeenCalledExactlyOnceWith(
      'cred',
      { network: 'mainnet', escrowAppId: '1001', grantId: '7' },
      { name: 'Weekly CI' },
      'STORE',
    )
    await waitFor(async () => expect((await rowEl()).textContent).toContain('Weekly CI'))
    expect(Object.keys(m.pending)).toEqual([])
  })

  it('stays open and says so when it can’t be kept', async () => {
    saveGrantName.mockRejectedValueOnce(new Error('blocked'))
    show()
    await press('Rename Nightly CI')
    const dialog = await screen.findByTestId('rename-dialog')
    type(dialog, 'Name', 'Weekly CI')
    fireEvent.click(button(dialog, 'Save'))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Could not save')
    expect(button(dialog, 'Save').disabled).toBe(false)
  })
})
