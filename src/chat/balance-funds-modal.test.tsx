import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { configureStore } from '@reduxjs/toolkit'
import { Provider } from 'react-redux'

import { BalanceFundsModal } from './balance-funds-modal'
import {
  markSwapUnavailable,
  recordSwapFailure,
  resetSwapAvailabilityForTests,
  STALL_MIN_ELAPSED_MS,
} from '../funding/autoswap-bus'
import type { AccountBalances } from '../funding/balances'
import { AppQueryClientProvider } from '../operators/query-client'
import { AUTOSWAP_HIGH_TRIGGER_MICROALGOS } from '../funding/convert'
import conversationReducer, {
  settlementWindowOpened,
  ticketSettleConfirmed,
} from '../state/conversation/slice'
import { serializableCheck } from '../state/serializable'

// The modal reads the session for the account address + signer and polls the
// chain for balances. Stub both so it renders deterministically offline;
// everything else (the lane gating under test) stays real.
const { mockSession, mockReadAccountBalances, mockBeginDeposit, mockCloseDeposit } = vi.hoisted(
  () => ({
    mockSession: {
      credentialId: 'cred-1',
      // The algosdk zero address: checksum-valid for Unifold's opaque user ref.
      address: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
      sign: vi.fn(async () => new Uint8Array()),
    },
    mockReadAccountBalances: vi.fn<(address: string) => Promise<AccountBalances>>(),
    mockBeginDeposit: vi.fn(async (_config: Record<string, unknown>) => ({ message: 'ok' })),
    mockCloseDeposit: vi.fn(),
  }),
)

const { mockReadMbrPool, mockCloseMbrDeposit, mockRestartZsClient } = vi.hoisted(() => ({
  mockReadMbrPool: vi.fn(),
  mockCloseMbrDeposit: vi.fn(async () => 'CLOSETX'),
  mockRestartZsClient: vi.fn(),
}))

vi.mock('../stream/zs-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stream/zs-client')>()),
  restartZsClient: mockRestartZsClient,
}))

vi.mock('../auth/session-provider', () => ({
  useSession: () => mockSession,
}))

vi.mock('../funding/balances', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../funding/balances')>()
  return {
    ...actual,
    readAccountBalances: mockReadAccountBalances,
    readMbrPool: mockReadMbrPool,
    closeMbrDeposit: mockCloseMbrDeposit,
  }
})

// The Unifold SDK is lazy and reaches a third-party API on mount. Keep this
// suite offline and assert the beginDeposit config instead.
vi.mock('@unifold/connect-react', () => ({
  UnifoldProvider: ({ children }: { children: React.ReactNode }) => children,
  useUnifold: () => ({ beginDeposit: mockBeginDeposit, closeDeposit: mockCloseDeposit }),
  DepositEventType: { DIRECT_EXECUTION_SUCCEEDED: 'direct_execution.succeeded' },
}))

// The guard renders nothing, so give it a marker: WHERE it is mounted is the
// whole of this surface's responsibility for the `<body>` pointer-events leak,
// and the leak itself is pinned against two real Radix copies in
// `funding/onramp/body-pointer-events-leak.test.tsx`.
vi.mock('../funding/onramp/body-pointer-events-guard', () => ({
  BodyPointerEventsGuard: () => <span data-testid="body-pointer-events-guard" />,
}))
vi.mock('@unifold/connect-react/styles.css', () => ({}))

vi.mock('../algorand/escrow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../algorand/escrow')>()
  return { ...actual, resolveUsdcAssetId: vi.fn(async () => 31_566_704n) }
})

const FUNDED: AccountBalances = {
  algoMicroalgos: 1_000_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 12_340_000n, // $12.34
}

const makeStore = () =>
  configureStore({
    reducer: { conversation: conversationReducer },
    middleware: (getDefault) => getDefault({ serializableCheck }),
  })

/**
 * `open` is a controlled prop; own it here so a self-reopen is observable.
 *
 * `initialOpen: false` matters beyond convenience: in the app the modal is
 * always MOUNTED and only the dialog body unmounts, so production's `refresh`
 * closure is minted in a closed-modal render. Mounting open in every test would
 * leave anything that callback captures at mount frozen at its open-modal value.
 */
function ControlledModal({
  onOpenChange,
  initialOpen,
}: {
  onOpenChange: (open: boolean) => void
  initialOpen: boolean
}) {
  const [open, setOpen] = useState(initialOpen)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        test-open
      </button>
      <BalanceFundsModal
        open={open}
        onOpenChange={(next) => {
          onOpenChange(next)
          setOpen(next)
        }}
      />
    </>
  )
}

async function renderModalAndFlush(
  seed?: (store: ReturnType<typeof makeStore>) => void,
  initialOpen = true,
) {
  // Warm the same dynamic module used by UnifoldCard so the auto-open effect is
  // deterministic under the full parallel suite.
  await import('../funding/onramp/unifold-lane')
  const store = makeStore()
  // Seeded BEFORE the first render, for the cases that mount into an already-open
  // settlement window (a reload or route remount mid-turn).
  seed?.(store)
  const onOpenChange = vi.fn<(open: boolean) => void>()
  render(
    <Provider store={store}>
      <AppQueryClientProvider>
        <ControlledModal onOpenChange={onOpenChange} initialOpen={initialOpen} />
      </AppQueryClientProvider>
    </Provider>,
  )
  // Flush the mount-effect balance read (a microtask under fake timers).
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  return { store, onOpenChange }
}

// Unifold's Algorand destination is mainnet-only. Static and non-mainnet builds
// retain direct deposits; a mainnet click launches Unifold without another app
// screen in between.
describe('BalanceFundsModal lane gating', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockReadAccountBalances.mockReset()
    mockReadAccountBalances.mockResolvedValue(FUNDED)
    mockBeginDeposit.mockClear()
    mockCloseDeposit.mockClear()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    // The stall latch is module-global; a test that drives it must not leak
    // "unavailable" into its neighbours.
    resetSwapAvailabilityForTests()
  })

  it('non-static, non-mainnet: exposes only the direct crypto path', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
    await renderModalAndFlush()

    expect(screen.queryByText('Pay with card or crypto')).toBeNull()
    expect(screen.getByText('Send ALGO or USDC')).toBeTruthy()

    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    expect(screen.getByText(/Watching for your deposit/i)).toBeTruthy()
    expect(screen.queryByText('Send from another chain')).toBeNull()
  })

  it('non-static, mainnet: the card lane opens Unifold directly', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    await renderModalAndFlush()

    fireEvent.click(screen.getByText('Pay with card or crypto'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(mockBeginDeposit).toHaveBeenCalledTimes(1)
    expect(mockBeginDeposit.mock.calls[0][0]).toMatchObject({
      initialScreen: 'main',
      destinationChainType: 'algorand',
      destinationChainId: 'mainnet',
      destinationTokenAddress: '31566704',
      destinationTokenSymbol: 'USDC',
    })
    expect(screen.queryByText('Add funds')).toBeNull()
    // The modal asks for no amount of its own; it only seeds Unifold's field,
    // which would otherwise open at that provider's $500 default.
    expect(mockBeginDeposit.mock.calls[0][0].prefilledAmountUsd).toBe('20')
  })

  /**
   * The SDK's modal is portaled to `<body>`, outside our Radix content, and it
   * carries its own copy of Radix — so our focus scope never pauses for theirs
   * and would drag focus back out of every field the user clicks. The fix is
   * that our dialog is CLOSED, not merely covered, for the duration.
   *
   * The stand-in input is the load-bearing part: it is what a Unifold amount
   * field is to our dialog — focusable, outside the content, alive while the
   * flow runs. Leave our dialog open and the real focus scope pulls focus off
   * it, exactly as it does off the SDK's fields.
   */
  it('closes its own dialog while Unifold owns the screen, so outside fields keep focus', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    // Never settles: hold the flow open the way the SDK's modal does while the
    // user is typing into it.
    mockBeginDeposit.mockImplementationOnce(() => new Promise(() => {}))
    await renderModalAndFlush()

    fireEvent.click(screen.getByText('Pay with card or crypto'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(screen.queryByTestId('balance-funds-dialog')).toBeNull()

    const outside = document.createElement('input')
    document.body.appendChild(outside)
    outside.focus()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  /**
   * `<body>` was left with an inline `pointer-events: none` — the page
   * unclickable with no dialog mounted — after Unifold's modal and this one were
   * closed one after the other. The repair has to ride the dialog content's own
   * unmount, so mounting it anywhere else (a sibling of `<Dialog>`, say, which
   * stays mounted across the close) fixes nothing. See
   * `funding/onramp/body-pointer-events`.
   */
  it('mounts the body pointer-events guard inside its dialog content', async () => {
    await renderModalAndFlush()

    const dialog = screen.getByTestId('balance-funds-dialog')
    expect(dialog.querySelector('[data-testid="body-pointer-events-guard"]')).not.toBeNull()
  })

  it('non-static, mainnet: Unifold requests ALGO when the account is not USDC opted in', async () => {
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: 0n,
      usdcOptedIn: false,
      usdcBaseUnits: 0n,
    })
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    await renderModalAndFlush()

    fireEvent.click(screen.getByText('Pay with card or crypto'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(mockBeginDeposit).toHaveBeenCalledTimes(1)
    expect(mockBeginDeposit.mock.calls[0][0]).toMatchObject({
      destinationTokenAddress: 'native',
      destinationTokenSymbol: 'ALGO',
    })
  })

  // A past regression: collapsing the picker to the Unifold row
  // alone left the first-party QR + deposit-watcher screen orphaned on exactly
  // the production build shape. Both lanes must render, and the direct lane must
  // still reach its screen without touching the third party.
  it('non-static, mainnet: the direct lane renders beside the card lane and reaches the watcher', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    await renderModalAndFlush()

    expect(screen.getByText('Pay with card or crypto')).toBeTruthy()
    expect(screen.getByText('Send ALGO or USDC')).toBeTruthy()

    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    expect(screen.getByText(/Watching for your deposit/i)).toBeTruthy()
    // The chrome header carries the lane's own vocabulary — the asset-naming
    // title is the anti-confusion device, so it must survive navigation.
    expect(screen.getByRole('heading', { name: 'Send ALGO or USDC' })).toBeTruthy()
    // The chrome-row PRIVATE tag: the home lane's badge is gone with the home
    // screen, so the single match is the chrome one.
    expect(screen.getByText('Private')).toBeTruthy()
    expect(mockBeginDeposit).not.toHaveBeenCalled()
  })

  // The stalled-conversion escape hatch used to be gated off on the Unifold
  // build shape — restoring the direct lane made it unconditional, so pin it on
  // exactly the production shape where it was previously absent.
  it('non-static, mainnet: a stalled conversion still offers the deposit address', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    // ALGO sitting above the sweep trigger puts the lane on the swap path; the
    // two spaced failures latch the forward swap as stalled.
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: AUTOSWAP_HIGH_TRIGGER_MICROALGOS + 1_000_000n,
      usdcOptedIn: true,
      usdcBaseUnits: 12_340_000n,
    })
    recordSwapFailure('algo-to-usdc', 0)
    recordSwapFailure('algo-to-usdc', STALL_MIN_ELAPSED_MS)
    await renderModalAndFlush()

    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    expect(screen.getByTestId('converting-stalled')).toBeTruthy()

    fireEvent.click(screen.getByTestId('converting-stalled-address'))
    // The exit lands on the crypto screen with the full deposit address, and
    // the status line carries the stall notice — a "Watching…" line here would
    // hide that the conversion is stuck.
    expect(screen.getByText(mockSession.address)).toBeTruthy()
    expect(screen.queryByText(/Watching for your deposit/i)).toBeNull()
    expect(screen.getByTestId('swap-unavailable')).toBeTruthy()
  })

  // Same stall, entered through the card lane: a card-purchased ALGO arrival
  // stalls with `screen` still 'home', so the exit's own navigation — not the
  // lane click's — is what must land the user on the address screen.
  it('non-static, mainnet: the stall exit reaches the address from the card lane too', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: AUTOSWAP_HIGH_TRIGGER_MICROALGOS + 1_000_000n,
      usdcOptedIn: true,
      usdcBaseUnits: 12_340_000n,
    })
    recordSwapFailure('algo-to-usdc', 0)
    recordSwapFailure('algo-to-usdc', STALL_MIN_ELAPSED_MS)
    await renderModalAndFlush()

    fireEvent.click(screen.getByText('Pay with card or crypto'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0) // Unifold flow resolves; dialog returns
    })
    expect(screen.getByTestId('converting-stalled')).toBeTruthy()

    fireEvent.click(screen.getByTestId('converting-stalled-address'))
    expect(screen.getByText(mockSession.address)).toBeTruthy()
  })

  // The other unavailable arm: a router REJECTION is not a stall. It must
  // suppress the Converting screen outright — that screen asserts progress
  // that will never happen — and let the crypto lane's status line explain.
  it('non-static, mainnet: a rejected swap suppresses Converting on the crypto lane', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: AUTOSWAP_HIGH_TRIGGER_MICROALGOS + 1_000_000n,
      usdcOptedIn: true,
      usdcBaseUnits: 12_340_000n,
    })
    markSwapUnavailable(400)
    await renderModalAndFlush()

    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    expect(screen.queryByTestId('converting')).toBeNull()
    expect(screen.queryByTestId('converting-stalled')).toBeNull()
    expect(screen.getByText(mockSession.address)).toBeTruthy()
    expect(screen.getByTestId('swap-unavailable')).toBeTruthy()
  })

  it('deposit success shows the green +$delta badge for the amount just added', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'mainnet')
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    await renderModalAndFlush() // balance $12.34

    // Enter a deposit lane — the pre-deposit balance is captured as the baseline.
    fireEvent.click(screen.getByText('Pay with card or crypto'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    // The deposit lands: USDC rises to $37.34 (a $25.00 top-up).
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: 1_000_000n,
      usdcOptedIn: true,
      usdcBaseUnits: 37_340_000n,
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000) // next balance poll
    })

    expect(screen.getByText('Deposit complete')).toBeTruthy()
    // The deposited-amount pill (recurring flow only — onboarding omits it).
    expect(screen.getByText('+$25.00')).toBeTruthy()
  })

  it('static build: deposit-only — card lane hidden', async () => {
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '1')
    await renderModalAndFlush()

    // The backend-bound card lane is gone; the crypto deposit lane remains.
    expect(screen.queryByText('Pay with card or crypto')).toBeNull()
    expect(screen.queryByText('Pay with card')).toBeNull()
    expect(screen.getByText('Send ALGO or USDC')).toBeTruthy()

    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    expect(screen.getByText(/Watching for your deposit/i)).toBeTruthy()
    // Canary: the retired XO Swap affordance must never come back.
    expect(screen.queryByText('Send from another chain')).toBeNull()
  })
})

// A turn moves the payer's USDC twice: `open()` debits the full `max_price` and
// `settle()` refunds the unused remainder. The refund RAISES the balance exactly
// as a deposit does, and the landing detector compares balances — so the only
// thing keeping it honest is that `balances` never holds a mid-window read. These
// pin that invariant on both edges; without it the modal pops itself open on
// "Deposit complete" at the end of an ordinary turn.
describe('BalanceFundsModal settlement-window suppression', () => {
  const TICKET_OPENED = { ticketId: 'ticket-1' }
  const TICKET_SETTLED = {
    conversationId: 'conv-1',
    messageId: 'msg-1',
    ticketId: 'ticket-1',
    txid: 'SETTLETX',
  }

  // $12.34 pre-turn → $11.84 while the $0.50 reserve is outstanding → $12.30
  // once settle() refunds all but the $0.04 actually charged.
  const OVER_DEBITED = 11_840_000n
  const NET_OF_REFUND = 12_300_000n

  beforeEach(() => {
    vi.useFakeTimers()
    mockReadAccountBalances.mockReset()
    mockReadAccountBalances.mockResolvedValue(FUNDED)
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '')
    vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  const withUsdc = (usdcBaseUnits: bigint) =>
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: 1_000_000n,
      usdcOptedIn: true,
      usdcBaseUnits,
    })

  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })

  const dispatch = (store: ReturnType<typeof makeStore>, action: unknown) =>
    act(async () => {
      store.dispatch(action as never)
      await vi.advanceTimersByTimeAsync(0)
    })

  // The hero and the reserve-breakdown row both render the figure.
  const showsBalance = (text: string) => screen.getAllByText(text).length > 0

  it('holds the balance at its pre-turn value while a window is open', async () => {
    const { store } = await renderModalAndFlush()
    expect(showsBalance('$12.34')).toBe(true)

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    withUsdc(OVER_DEBITED)
    const callsAtOpen = mockReadAccountBalances.mock.calls.length
    await tick(20_000) // five poll intervals

    // No read issued, so the hero never flashes the deceptive over-debit.
    expect(mockReadAccountBalances.mock.calls.length).toBe(callsAtOpen)
    expect(showsBalance('$12.34')).toBe(true)
    expect(screen.queryAllByText('$11.84')).toHaveLength(0)

    // Closing the window resumes the poll and reveals the net-of-refund figure.
    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    expect(showsBalance('$12.30')).toBe(true)
  })

  it('does not call a turn-end refund a deposit, even with the modal closed', async () => {
    // The reported bug, end to end: a user low on funds sends a message and,
    // while it generates, opens Balance & funds and taps a lane. The baseline
    // must come from the frozen pre-turn balance, not the over-debited read —
    // otherwise the refund clears it and the modal reopens on "Deposit complete".
    const { store, onOpenChange } = await renderModalAndFlush()

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    withUsdc(OVER_DEBITED)
    await tick(8_000)

    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    await tick(0)
    fireEvent.click(screen.getByLabelText('Close'))
    await tick(0)
    expect(screen.queryByTestId('balance-funds-dialog')).toBeNull()
    onOpenChange.mockClear()

    // The 8s pending-lane poll is the one that runs with the modal CLOSED, and
    // it is gated by the same window state — otherwise the over-debit is only
    // kept out of `balances` by `refresh`'s resolve-time guard, and the reads go
    // out regardless.
    const callsWhileClosed = mockReadAccountBalances.mock.calls.length
    await tick(24_000) // three pending-poll intervals
    expect(mockReadAccountBalances.mock.calls.length).toBe(callsWhileClosed)

    // The turn settles: the refund lands and the balance rises again.
    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(8_000)

    expect(onOpenChange).not.toHaveBeenCalledWith(true)
    expect(screen.queryByText('Deposit complete')).toBeNull()
    expect(screen.queryByTestId('balance-funds-dialog')).toBeNull()
  })

  it('drops a straddling read on the closed-modal poll, so it cannot become the baseline', async () => {
    // The worst version of the reported bug, and the one the poll gate alone
    // cannot stop: the read is ISSUED before the window opens (so no gate
    // refuses it) and RESOLVES after, on the 8s pending-lane poll that runs with
    // the modal closed. The lane was entered before any balance was known, so
    // the baseline is seeded lazily from whatever read lands first — and if that
    // is the over-debited one, the refund clears it and the modal reopens.
    // Mounted CLOSED, as the app mounts it. `refresh`'s deps are `[address,
    // store]`, so it closes over the mount-time `open` — a guard scoped to
    // `open && …` would be dead from the first render in production while
    // reading as live in a suite that only ever mounts the dialog open.
    const { store, onOpenChange } = await renderModalAndFlush(undefined, false)
    mockReadAccountBalances.mockReturnValueOnce(new Promise<AccountBalances>(() => {}))
    fireEvent.click(screen.getByText('test-open'))
    await tick(0)

    fireEvent.click(screen.getByText('Send ALGO or USDC')) // lane set, baseline still null
    await tick(0)

    let resolveRead: (b: AccountBalances) => void = () => {}
    mockReadAccountBalances.mockReturnValueOnce(
      new Promise<AccountBalances>((res) => {
        resolveRead = res
      }),
    )
    fireEvent.click(screen.getByLabelText('Close')) // re-runs the poll, issuing that read
    await tick(0)
    onOpenChange.mockClear()

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    await act(async () => {
      resolveRead({ algoMicroalgos: 1_000_000n, usdcOptedIn: true, usdcBaseUnits: OVER_DEBITED })
      await vi.advanceTimersByTimeAsync(0)
    })

    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(8_000)

    expect(onOpenChange).not.toHaveBeenCalledWith(true)
    expect(screen.queryByText('Deposit complete')).toBeNull()
  })

  it('does not call a turn-end refund a deposit when the lane predates the turn', async () => {
    // Documents the arm the guards are NOT what saves: entered before the turn,
    // the baseline is seeded eagerly from a balance that is already clean, and a
    // post-refund figure is below it as arithmetic. Kept because it is a real
    // user path and it pins the detector's `<=` boundary — not because it
    // exercises the suppression the rest of this describe is about.
    const { store } = await renderModalAndFlush()

    fireEvent.click(screen.getByText('Send ALGO or USDC')) // baseline $12.34
    await tick(0)

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    withUsdc(OVER_DEBITED)
    await tick(8_000)
    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(8_000)

    expect(screen.queryByText('Deposit complete')).toBeNull()
  })

  it('surfaces a read ERROR that lands mid-window — suppression covers values only', async () => {
    // The invariant is scoped to `balances`: a stale figure is worse than none,
    // but a swallowed error is just a silent failure. `refresh` writes two pieces
    // of state and only one of them is suppressed, so pin where that line falls.
    const { store } = await renderModalAndFlush()

    let rejectRead: (e: Error) => void = () => {}
    mockReadAccountBalances.mockReturnValueOnce(
      new Promise<AccountBalances>((_res, rej) => {
        rejectRead = rej
      }),
    )
    await tick(4_000) // issues the read that will fail after the window opens

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    await act(async () => {
      rejectRead(new Error('algod unreachable'))
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(screen.getByText('algod unreachable')).toBeTruthy()
    // The error arm is outside the suppression, but only for `loadError` — it
    // must not take the frozen pre-turn figure down with it and leave the hero
    // on its shimmer for the rest of the turn.
    expect(showsBalance('$12.34')).toBe(true)

    // And the message has to CLEAR on the recovery it is describing: when the
    // window closes, polling resumes and the next good read must retire it.
    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(0)
    expect(screen.queryByText('algod unreachable')).toBeNull()
    expect(showsBalance('$12.30')).toBe(true)
  })

  it('drops a read that resolves after a window opened while it was in flight', async () => {
    // `onTicketOpened` dispatches only after the open group CONFIRMS, so the
    // on-chain debit is readable a beat before the action lands. Gating the poll
    // alone leaves that gap: the in-flight read would carry the over-debit into
    // `balances` and become the baseline.
    const { store } = await renderModalAndFlush()

    let resolveRead: (b: AccountBalances) => void = () => {}
    mockReadAccountBalances.mockReturnValueOnce(
      new Promise<AccountBalances>((res) => {
        resolveRead = res
      }),
    )
    await tick(4_000) // issues the read that will straddle the window

    // TWO turns are in flight when it resolves. The resolve-time check has to
    // ask the same question the poll gate does — "any window open", not "exactly
    // one" — or parallel turns walk the read straight back in.
    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    await dispatch(store, settlementWindowOpened({ ticketId: 'ticket-2' }))
    await act(async () => {
      resolveRead({ algoMicroalgos: 1_000_000n, usdcOptedIn: true, usdcBaseUnits: OVER_DEBITED })
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(screen.queryAllByText('$11.84')).toHaveLength(0)
    expect(showsBalance('$12.34')).toBe(true)
    // Dropping the read is not an error condition — the user is mid-turn and
    // everything is fine. Suppression must stay silent rather than paint a
    // destructive line under the hero for the length of the turn.
    expect(screen.queryByText(/paused|failed to read/i)).toBeNull()

    // And the baseline a lane takes now is the clean one, so the refund is quiet.
    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    await tick(0)
    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await dispatch(store, ticketSettleConfirmed({ ...TICKET_SETTLED, ticketId: 'ticket-2' }))
    await tick(8_000)
    expect(screen.queryByText('Deposit complete')).toBeNull()
  })

  it('suppresses until the LAST window closes, not the first', async () => {
    // Parallel turns are a designed state — the slice keys the set by ticketId
    // precisely so suppression holds "until this (and every other open) window
    // confirms its refund". A gate that reads "exactly one window" instead of
    // "any" lifts the moment a second turn starts, mid-window, and hands the
    // over-debited read straight back to the baseline.
    const { store } = await renderModalAndFlush()
    fireEvent.click(screen.getByText('Send ALGO or USDC')) // baseline $12.34
    await tick(0)

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    withUsdc(OVER_DEBITED)
    const callsWhileSuppressed = mockReadAccountBalances.mock.calls.length

    // A second turn starts. The count RISES, and a gate that tests for one open
    // window rather than any would lift here, mid-turn.
    await dispatch(store, settlementWindowOpened({ ticketId: 'ticket-2' }))
    await tick(8_000)
    expect(mockReadAccountBalances.mock.calls.length).toBe(callsWhileSuppressed)

    // First turn settles; the second is still holding its reserve on chain, so
    // suppression must hold — this is the "gate on all closed" rule.
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(8_000)
    expect(mockReadAccountBalances.mock.calls.length).toBe(callsWhileSuppressed)
    expect(screen.queryAllByText('$11.84')).toHaveLength(0)

    // Only when the last one settles does polling resume — and what it reads is
    // a refund, which must still not register as a deposit.
    withUsdc(NET_OF_REFUND)
    await dispatch(store, ticketSettleConfirmed({ ...TICKET_SETTLED, ticketId: 'ticket-2' }))
    await tick(0)
    expect(mockReadAccountBalances.mock.calls.length).toBeGreaterThan(callsWhileSuppressed)
    expect(screen.queryByText('Deposit complete')).toBeNull()
  })

  it('mounts into an already-open window without reading the balance', async () => {
    // A reload or route remount mid-turn: the component's first render already
    // sees an open window, so there is no pre-turn value to fall back on. It must
    // show nothing rather than the over-debit.
    withUsdc(OVER_DEBITED)
    await renderModalAndFlush((store) => {
      store.dispatch(settlementWindowOpened(TICKET_OPENED))
    })
    await tick(8_000)

    expect(mockReadAccountBalances).not.toHaveBeenCalled()
    expect(screen.queryAllByText('$11.84')).toHaveLength(0)
  })

  it('drops the WHOLE straddling read, not just its USDC figure', async () => {
    // The invariant is over `balances`, and `algoMicroalgos` is load-bearing
    // too: above AUTOSWAP_HIGH_TRIGGER_MICROALGOS it flips the modal to the
    // "Converting to dollars" screen. Keeping only `usdcBaseUnits` out would let
    // a mid-window read change screens off a balance the user is deliberately
    // being shielded from.
    const { store } = await renderModalAndFlush()
    fireEvent.click(screen.getByText('Send ALGO or USDC'))
    await tick(0)

    const SWAP_WORTHY: AccountBalances = {
      algoMicroalgos: AUTOSWAP_HIGH_TRIGGER_MICROALGOS + 1n,
      usdcOptedIn: true,
      usdcBaseUnits: OVER_DEBITED,
    }
    let resolveRead: (b: AccountBalances) => void = () => {}
    mockReadAccountBalances.mockReturnValueOnce(
      new Promise<AccountBalances>((res) => {
        resolveRead = res
      }),
    )
    await tick(4_000) // issues the read that will straddle the window

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    await act(async () => {
      resolveRead(SWAP_WORTHY)
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(screen.queryByText(/Converting to dollars/i)).toBeNull()
    expect(screen.queryAllByText('$11.84')).toHaveLength(0)

    // Not vacuous: the same figures drive the screen once the window closes.
    mockReadAccountBalances.mockResolvedValue(SWAP_WORTHY)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(0)
    expect(screen.getByText(/Converting to dollars/i)).toBeTruthy()
  })

  it('still announces a real deposit that lands during a turn, once it settles', async () => {
    // Suppression must delay the announcement, never swallow it.
    const { store, onOpenChange } = await renderModalAndFlush()

    fireEvent.click(screen.getByText('Send ALGO or USDC')) // baseline $12.34
    await tick(0)

    await dispatch(store, settlementWindowOpened(TICKET_OPENED))
    // $25 arrives mid-turn, on top of the outstanding $0.50 reserve.
    withUsdc(OVER_DEBITED + 25_000_000n)
    await tick(8_000)
    expect(screen.queryByText('Deposit complete')).toBeNull()

    withUsdc(NET_OF_REFUND + 25_000_000n)
    await dispatch(store, ticketSettleConfirmed(TICKET_SETTLED))
    await tick(8_000)

    expect(screen.getByText('Deposit complete')).toBeTruthy()
    expect(screen.getByText('+$24.96')).toBeTruthy()
    // The reopen is for a landing the user cannot see. This modal was open the
    // whole time, so the landing must switch the screen without asking the
    // parent to open what is already open.
    expect(onOpenChange).not.toHaveBeenCalledWith(true)
  })
})

// The reserve disclosure. This screen is the canonical home of the explanation:
// the hero keeps showing RAW while the block below reconciles it against the
// spendable figure the sidebar and every gate read.
describe('BalanceFundsModal reserve breakdown', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockReadAccountBalances.mockReset()
    mockReadAccountBalances.mockResolvedValue(FUNDED)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  const withBalance = (usdcBaseUnits: bigint, usdcOptedIn = true) =>
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: 1_000_000n,
      usdcOptedIn,
      usdcBaseUnits,
    })

  /** The amount rendered beside a breakdown label — the value column. */
  const rowValue = (label: string) =>
    Array.from(screen.getByTestId('reserve-breakdown').children).find(
      (row) => row.firstElementChild?.textContent === label,
    )?.lastElementChild?.textContent

  it('reconciles balance − reserve = spendable against the hero', async () => {
    await renderModalAndFlush()
    expect(rowValue('Balance')).toBe('$12.34')
    expect(rowValue('Network fee reserve')).toBe('−$0.10')
    expect(rowValue('Spendable')).toBe('$12.24')
    expect(
      screen.getByText('Kept aside so your account can always cover transaction fees.'),
    ).toBeTruthy()
  })

  it('shows min(raw, reserve) in the sub-reserve band, never the floor constant', async () => {
    // The disclosure defect this guards: a $0.07 account must not read "−$0.10"
    // against a $0.07 balance — the column would fail to reconcile.
    withBalance(70_000n)
    await renderModalAndFlush()
    expect(rowValue('Balance')).toBe('$0.07')
    expect(rowValue('Network fee reserve')).toBe('−$0.07')
    expect(rowValue('Spendable')).toBe('$0.00')
  })

  it('names the SHORTFALL, not the reserve constant, when nothing is spendable', async () => {
    withBalance(70_000n)
    await renderModalAndFlush()
    expect(screen.getByText(/Add \$0\.03 to start spending again\./)).toBeTruthy()
  })

  it('omits the shortfall sentence once anything is spendable', async () => {
    await renderModalAndFlush()
    expect(screen.queryByText(/to start spending again/)).toBeNull()
  })

  it('says nothing about the reserve at $0', async () => {
    // A free-trial user has nothing reserved and has never paid a fee, so the
    // carve-out is a concept they don't need at the moment the funding flow
    // should be simplest. The disclosure appears once there is a balance to
    // reserve from.
    withBalance(0n)
    await renderModalAndFlush()
    expect(screen.queryByTestId('reserve-breakdown')).toBeNull()
    expect(screen.queryByText(/kept aside/i)).toBeNull()
    expect(screen.queryByText(/Nothing reserved yet/i)).toBeNull()
  })

  it('treats a not-opted-in account as $0, matching the hero', async () => {
    withBalance(5_000_000n, false)
    await renderModalAndFlush()
    expect(screen.queryByTestId('reserve-breakdown')).toBeNull()
    expect(screen.queryByText(/kept aside/i)).toBeNull()
  })

  it('renders nothing while the balance is still unknown', async () => {
    // The hero keeps its pulsing placeholder; the breakdown must not guess.
    mockReadAccountBalances.mockReset()
    mockReadAccountBalances.mockReturnValue(new Promise(() => {}))
    await renderModalAndFlush()
    expect(screen.queryByTestId('reserve-breakdown')).toBeNull()
    expect(screen.queryByText(/kept aside/i)).toBeNull()
  })
})

describe('BalanceFundsModal network rent', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockReadAccountBalances.mockReset()
    mockReadAccountBalances.mockResolvedValue(FUNDED)
    mockReadMbrPool.mockReset()
    mockReadMbrPool.mockResolvedValue({
      depositedMicroalgos: 232_000n,
      openTickets: 0n,
      ticketMbrMicroalgos: 116_000n,
      reservedMicroalgos: 0n,
      availableMicroalgos: 232_000n,
    })
    mockCloseMbrDeposit.mockClear()
    mockRestartZsClient.mockClear()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  // The SDK's wallet remembers the pool as opted in and would skip the
  // opt-in before the next reserve, which every node then refuses.
  it('restarts the SDK client after closing the pool', async () => {
    await renderModalAndFlush()
    fireEvent.click(screen.getByText('Network rent'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close pool & refund all' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(mockCloseMbrDeposit).toHaveBeenCalledTimes(1)
    expect(mockRestartZsClient).toHaveBeenCalledTimes(1)
    expect(mockRestartZsClient.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockCloseMbrDeposit.mock.invocationCallOrder[0]!,
    )
  })

  // A restart ends the watches of a turn in flight, which a close that
  // failed gives no reason to risk.
  it('keeps the SDK client after a failed close', async () => {
    mockCloseMbrDeposit.mockRejectedValueOnce(new Error('confirmation timed out'))
    await renderModalAndFlush()
    fireEvent.click(screen.getByText('Network rent'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close pool & refund all' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByText('confirmation timed out')).toBeTruthy()
    expect(mockRestartZsClient).not.toHaveBeenCalled()
  })
})
