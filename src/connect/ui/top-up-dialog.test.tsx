/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FIXED_MIN_USDC_RESERVE_MICROUSDC } from '../../funding/convert'
import { ownedGrant, testAddress } from '../../test/grants'
import { ConnectWrongNetworkError } from '../chain'
import {
  AccountChangedError,
  PinnedGrantError,
  QuoteFailedError,
  priceFunding,
  type FundSnapshot,
} from '../fund'
import type { TopUpFundArgs } from '../grant-runs'
import { costSummary } from './cost-summary'

const HELD = 370_000n
const HOLDS = 'It can spend $0.37 now.'
// $12.00 the account can spend, past its emergency reserve, and ALGO enough
// that no conversion is needed.
const SNAPSHOT: FundSnapshot = {
  network: 'mainnet',
  main: {
    address: testAddress(1),
    balance: 2_000_000n,
    minBalance: 471_000n,
    authAddress: null,
    usdc: FIXED_MIN_USDC_RESERVE_MICROUSDC + 12_000_000n,
    escrowOptedIn: true,
    round: 50_000n,
  },
  grant: { id: '7', agent: testAddress(55), held: ownedGrant({ usdcBalance: HELD }) },
  lease: new Uint8Array(32).fill(8),
  ticketMbr: 115_300n,
  minFee: 1_000n,
  algoUsdPrice: null,
  stuck: [],
}

const fundArgs = vi.hoisted(() => [] as unknown[])
const readSnapshot = vi.fn(async (): Promise<FundSnapshot> => SNAPSHOT)
const quoteSwap = vi.fn(async (_algo: bigint): Promise<bigint> => {
  throw new Error('no quote in these tests')
})
// The chain under the dialog's read; priceFunding and the allowance it applies
// stay real, so the limit shown is the real one.
vi.mock('../fund-chain', () => ({
  fundChainDeps: (args: unknown) => {
    fundArgs.push(args)
    return { readSnapshot: () => readSnapshot(), quoteSwap: (a: bigint) => quoteSwap(a) }
  },
}))

const { TopUpDialog } = await import('./top-up-dialog')

const ARGS: TopUpFundArgs = {
  origin: 'https://a.example',
  grantId: '7',
  mainAddress: 'MAIN',
  credentialId: 'cred',
  network: 'mainnet',
  client: {} as never,
  sign: async () => new Uint8Array(64),
}

const onConfirm = vi.fn()
const onOpenChange = vi.fn()
const dialog = (fund: TopUpFundArgs = ARGS, open = true) => (
  <TopUpDialog
    open={open}
    onOpenChange={onOpenChange}
    originLabel="a.example"
    fund={fund}
    onConfirm={onConfirm}
  />
)
const field = () => screen.getByLabelText('Add') as HTMLInputElement
const type = (value: string) => fireEvent.change(field(), { target: { value } })
const topUp = () => screen.getByRole('button', { name: 'Top up' }) as HTMLButtonElement
const openReady = async () => {
  const view = render(dialog())
  await screen.findByText(HOLDS)
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
  fundArgs.length = 0
  readSnapshot.mockReset().mockResolvedValue(SNAPSHOT)
})
afterEach(cleanup)

describe('TopUpDialog', () => {
  it('opens on what the app can spend, an empty field and the limit', async () => {
    await openReady()
    expect(screen.getByText('Top up a.example')).toBeTruthy()
    expect(field().value).toBe('')
    expect(screen.getByText('Up to $12.00')).toBeTruthy()
    expect(topUp().disabled).toBe(true)
    // Read through the run's own pinned deps, for the row's grant.
    expect(fundArgs[0]).toMatchObject({
      origin: 'https://a.example',
      mainAddress: 'MAIN',
      pin: { network: 'mainnet', grantId: '7' },
    })
  })

  it('confirms with the amount typed, held to the figures it showed', async () => {
    await openReady()
    type('5')
    const price = priceFunding(SNAPSHOT, null, HELD + 5_000_000n, null)
    expect(screen.getByText(costSummary(price, null).total)).toBeTruthy()
    fireEvent.click(topUp())
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      fund: ARGS,
      addUsdc: 5_000_000n,
      ceiling: { algoFromMain: 3_000n, usdcToGrant: 5_000_000n, swapUsdc: 0n },
    })
  })

  // A grant set up for two tickets is short two slots' ALGO: the total says so
  // before Top up, and the run is held to it.
  it('shows the ALGO a short setup deposit needs', async () => {
    readSnapshot.mockResolvedValue({
      ...SNAPSHOT,
      grant: {
        ...SNAPSHOT.grant,
        held: ownedGrant({ usdcBalance: HELD, algoBalance: 230_600n }),
      },
    })
    await openReady()
    type('5')
    expect(screen.getByText('$5.00 and 0.234 ALGO')).toBeTruthy()
    fireEvent.click(topUp())
    expect(onConfirm.mock.calls[0][0].ceiling.algoFromMain).toBe(233_600n)
  })

  // Mainnet, and an account short of ALGO: the group needs a conversion first.
  it('hands the run the conversion it showed, with the rest of the ceiling', async () => {
    const short = {
      ...SNAPSHOT,
      main: { ...SNAPSHOT.main, balance: 472_000n },
    }
    readSnapshot.mockResolvedValue(short)
    quoteSwap.mockResolvedValue(200_000n)
    await openReady()
    type('1')
    const price = priceFunding(short, 200_000n, HELD + 1_000_000n, null)
    expect(price.swapUsdc > 0n).toBe(true)
    expect(price.refusal).toBeNull()
    expect(screen.getByText(costSummary(price, null).total)).toBeTruthy()
    fireEvent.click(topUp())
    expect(onConfirm.mock.calls[0][0].ceiling).toEqual({
      algoFromMain: price.algoFromMain,
      usdcToGrant: 1_000_000n,
      swapUsdc: price.swapUsdc,
    })
  })

  it.each([
    ['past the limit', '12.01', 'That is more than your account can give this app.'],
    ['that is not a number', 'five', 'Enter an amount in dollars.'],
    ['of nothing', '0', null],
  ])('confirms no amount %s, by button or by Enter', async (_name, value, note) => {
    await openReady()
    type(value)
    if (note !== null) expect(screen.getByText(note)).toBeTruthy()
    expect(topUp().disabled).toBe(true)
    fireEvent.submit(field().closest('form')!)
    expect(onConfirm).not.toHaveBeenCalled()
    // The limit itself is allowed.
    type('12')
    expect(topUp().disabled).toBe(false)
  })

  it('confirms nothing on Cancel', async () => {
    await openReady()
    type('5')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  // The cost card sits inside the amount's form, where a button with no type
  // is a submit button: Details would start a top-up nobody confirmed.
  it('opens Details without confirming', async () => {
    await openReady()
    type('5')
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(await screen.findByText('For the app to spend')).toBeTruthy()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  // What it priced is what the run gets: args handed in by a later render
  // (another network, another session) must not reach the run.
  it('confirms with the grant and session it read with, not with later props', async () => {
    const view = await openReady()
    view.rerender(
      dialog({ ...ARGS, grantId: '8', network: 'testnet', mainAddress: 'X', credentialId: 'y' }),
    )
    type('5')
    fireEvent.click(topUp())
    expect(onConfirm.mock.calls[0][0].fund).toBe(ARGS)
    expect(readSnapshot).toHaveBeenCalledTimes(1)
  })
})

describe('TopUpDialog’s read', () => {
  it.each([
    [
      'the grant is switched off',
      new PinnedGrantError('switched-off'),
      'This app has been switched off, so it can’t be topped up.',
    ],
    [
      'the node is on another network',
      new ConnectWrongNetworkError('mainnet'),
      'Your Algorand node setting points at another network. Change it in Settings, then try again.',
    ],
    [
      'the session is another account’s',
      new AccountChangedError(),
      'Your ZeroSignal account changed in another tab. Close Settings and open it again.',
    ],
  ])('says so, with no form and no retry, when %s', async (_name, err, copy) => {
    readSnapshot.mockRejectedValue(err)
    render(dialog())
    expect((await screen.findByRole('alert')).textContent).toBe(copy)
    expect(screen.queryByLabelText('Add')).toBeNull()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel'])
  })

  it.each([
    [
      'no price could be had',
      new QuoteFailedError(new Error('router 503')),
      'Could not get a price for converting USDC to ALGO. Try again.',
    ],
    ['it failed otherwise', new Error('blink'), 'Could not read what this app already has.'],
  ])('offers Try again when %s, and reads again', async (_name, err, copy) => {
    readSnapshot.mockRejectedValueOnce(err)
    render(dialog())
    await screen.findByText(copy)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText(HOLDS)
    expect(readSnapshot).toHaveBeenCalledTimes(2)
  })

  it('reads again on each open, from an empty field', async () => {
    const view = await openReady()
    type('5')
    view.rerender(dialog(ARGS, false))
    readSnapshot.mockResolvedValue({
      ...SNAPSHOT,
      grant: { ...SNAPSHOT.grant, held: ownedGrant({ usdcBalance: 9_000_000n }) },
    })
    view.rerender(dialog())
    await screen.findByText('It can spend $9.00 now.')
    expect(field().value).toBe('')
  })

  // StrictMode mounts, unmounts and mounts again: two reads, the first one
  // dropped. It answering last must not replace the second's answer.
  it.each(['an answer', 'a failure'])(
    'keeps the newer one when an older one ends late with %s',
    async (kind) => {
      let resolve: (s: FundSnapshot) => void = () => {}
      let reject: (e: unknown) => void = () => {}
      readSnapshot.mockImplementationOnce(
        () => new Promise<FundSnapshot>((res, rej) => ([resolve, reject] = [res, rej])),
      )
      render(<StrictMode>{dialog()}</StrictMode>)
      await screen.findByText(HOLDS)
      expect(readSnapshot).toHaveBeenCalledTimes(2)
      await act(async () => {
        if (kind === 'a failure') reject(new Error('blink'))
        else resolve({ ...SNAPSHOT, grant: { ...SNAPSHOT.grant, held: ownedGrant() } })
      })
      expect(screen.getByText(HOLDS)).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
    },
  )
})
