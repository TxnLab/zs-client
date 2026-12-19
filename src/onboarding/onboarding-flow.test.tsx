import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { OnboardingProvider, useOnboarding } from './onboarding-context'
import { OnboardingModal } from './onboarding-modal'
import { markOnboardingPending, readOnboardingStatus } from '../chat/onboarding-storage'
import {
  consumeOnboardingWelcome,
  requestOnboardingWelcome,
} from '../chat/onboarding-welcome-signal'
import { FOCUS_COMPOSER_EVENT } from '../chat/composer-focus-signal'
import {
  markSwapUnavailable,
  recordSwapFailure,
  recordSwapSuccess,
  resetSwapAvailabilityForTests,
  STALL_MIN_ELAPSED_MS,
  subscribeAutoswapKick,
} from '../funding/autoswap-bus'
import { AppQueryClientProvider } from '../operators/query-client'
import { setTrialStatus } from './trial-signal'
import type { AccountBalances } from '../funding/balances'

// A checksum-valid 58-char address (the algosdk zero-address). It has to be
// real: the on-ramp derives its opaque user ref via `algosdk.decodeAddress`,
// which rejects a malformed address.
const ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

const { mockSession, mockReadAccountBalances, mockBeginDeposit } = vi.hoisted(() => ({
  mockSession: {
    credentialId: 'cred-1',
    address: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  },
  mockReadAccountBalances: vi.fn<(address: string) => Promise<AccountBalances>>(),
  mockBeginDeposit: vi.fn(async (_config: Record<string, unknown>) => ({ message: 'ok' })),
}))

vi.mock('../auth/session-provider', () => ({
  useSession: () => mockSession,
}))

// The Unifold SDK is lazily imported and calls a third-party API on mount.
vi.mock('@unifold/connect-react', () => ({
  UnifoldProvider: ({ children }: { children: React.ReactNode }) => children,
  useUnifold: () => ({ beginDeposit: mockBeginDeposit, closeDeposit: vi.fn() }),
  DepositEventType: {
    ONRAMP_SESSION_CREATED: 'onramp_session.created',
    DIRECT_EXECUTION_SUCCEEDED: 'direct_execution.succeeded',
  },
}))

// The guard renders nothing, so give it a marker: WHERE it is mounted is the
// whole of this surface's responsibility for the `<body>` pointer-events leak,
// and the leak itself is pinned against two real Radix copies in
// `funding/onramp/body-pointer-events-leak.test.tsx`.
vi.mock('../funding/onramp/body-pointer-events-guard', () => ({
  BodyPointerEventsGuard: () => <span data-testid="body-pointer-events-guard" />,
}))
vi.mock('@unifold/connect-react/styles.css', () => ({}))

// Keep the AccountBalances contract real — only the chain read is stubbed.
vi.mock('../funding/balances', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../funding/balances')>()
  return { ...actual, readAccountBalances: mockReadAccountBalances }
})

// Whether this build could run the sponsored trial at all. The real predicate
// reads VITE_TURNSTILE_SITE_KEY into a module-level const at import time, so a
// developer with the key in .env.local and CI without it disagree about whether
// the trial card renders — which is exactly how the escape-hatch test below
// passed locally and failed in CI. Stubbing the BUILD arm here makes every test
// in this file hermetic; the balance arm stays real, so the assertion that a
// partial deposit doesn't disqualify an account is still testing production code.
let mockTrialBuildAvailable = false
vi.mock('./use-sponsor-trial', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./use-sponsor-trial')>()
  return {
    ...actual,
    sponsorTrialOffered: (balances: { usdcOptedIn: boolean } | null | undefined) =>
      mockTrialBuildAvailable && !balances?.usdcOptedIn,
  }
})

// ~1 ALGO (the autoswap target), no USDC yet — a fresh account right after the
// registration gas seed.
const UNFUNDED: AccountBalances = {
  algoMicroalgos: 1_000_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 0n,
}
const FUNDED: AccountBalances = {
  algoMicroalgos: 1_000_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 12_340_000n, // $12.34
}
// ALGO deposit landed but the sweep hasn't converted it yet.
const ALGO_LANDED: AccountBalances = {
  algoMicroalgos: 6_000_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 0n,
}
// Landed short of the bare-minimum provisioning floor (~0.74 ALGO, not yet
// opted in — setup can't run below it): the dead-zone band the shortfall
// message covers. Above the floor an account provisions instead (see the
// picker path), so this must be a genuinely-too-small deposit.
const SHORT_DEPOSIT: AccountBalances = {
  algoMicroalgos: 500_000n,
  usdcOptedIn: false,
  usdcBaseUnits: 0n,
}
// Exactly at the deposit lane's minimum, pre-opt-in: provisioning fires and the
// sweep follows — converting. One ALGO below this the flow holds instead, which
// is the whole deferral.
const EXACT_FLOOR: AccountBalances = {
  algoMicroalgos: 5_000_000n,
  usdcOptedIn: false,
  usdcBaseUnits: 0n,
}
// A partial deposit: real money, provisions nothing. Above the trial lane's
// floor but below the deposit lane's, so ensureSessionFunded defers — no opt-in,
// no MBR, no swap — and the raw ALGO stays whole and countable.
const PARTIAL_DEPOSIT: AccountBalances = {
  algoMicroalgos: 3_000_000n,
  usdcOptedIn: false,
  usdcBaseUnits: 0n,
}
// Landed, opted in, swept — and every cent of it is fee reserve ($0.07 against
// the $0.10 floor). Provisioned and free-model-usable, but with nothing to
// spend, so the flow must NOT advance. What the old 3-ALGO recommendation
// actually produced, which is why the displayed minimum moved to 5.
const SUB_RESERVE: AccountBalances = {
  algoMicroalgos: 1_000_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 70_000n, // $0.07
}
// Post-opt-in settling window: the opt-in MBR + pool deposit spent the balance
// back below the floor and the sweep hasn't fired yet. Still converting — the
// opt-in proves the account cleared the floor.
const SETTLING: AccountBalances = {
  algoMicroalgos: 1_500_000n,
  usdcOptedIn: true,
  usdcBaseUnits: 0n,
}

// Stands in for the composer surface: exposes the funding gate and the restore
// affordance (the real one being the "Add funds" peeking card's "Finish setup").
// `flow-active` is the modal's own mount condition, so the pair asserts the
// standing invariant: `fundingRequired` is a SUBSET of `active`, i.e. nothing
// ever nags with a CTA that can't open anything.
function GateProbe() {
  const { fundingRequired, active, restore } = useOnboarding()
  return (
    <>
      <span data-testid="gate">{fundingRequired ? 'gated' : 'open'}</span>
      <span data-testid="flow-active">{active ? 'yes' : 'no'}</span>
      <button type="button" data-testid="probe-restore" onClick={restore}>
        restore
      </button>
    </>
  )
}

// The default matches a backed (Vercel) build; the static build passes false
// (see the mount in src/chat/chat-view.tsx).
function Harness({
  showCardLane = true,
  inert = false,
}: {
  showCardLane?: boolean
  inert?: boolean
}) {
  // Mirror production: `__root.tsx` mounts everything inside
  // AppQueryClientProvider, which the Unifold card lane's provider reuses.
  return (
    <AppQueryClientProvider>
      <OnboardingProvider showCardLane={showCardLane} inert={inert}>
        <OnboardingModal />
        <GateProbe />
      </OnboardingProvider>
    </AppQueryClientProvider>
  )
}

async function flushBalanceRead() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

// A genuinely new account: the "Create new identity" flow writes the pending
// flag AND latches the one-time welcome (auto-open). Migrated/$0 accounts do
// neither — they get the gate + card but no modal.
function createNewAccount() {
  markOnboardingPending('cred-1')
  requestOnboardingWelcome('cred-1')
}

// Drive the forward swap into the recoverable `stalled` state through the real
// threshold (two failed attempts spanning the time floor) rather than poking
// the store, so these tests break if the threshold's shape changes.
function stallForwardSwap() {
  const t0 = Date.now()
  recordSwapFailure('algo-to-usdc', t0)
  recordSwapFailure('algo-to-usdc', t0 + STALL_MIN_ELAPSED_MS)
}

describe('onboarding flow', () => {
  beforeEach(() => {
    window.localStorage.clear()
    consumeOnboardingWelcome('cred-1') // clear any leftover welcome latch
    vi.useFakeTimers()
    mockReadAccountBalances.mockReset()
    // Default OFF, matching a build with no Turnstile key. Tests that need the
    // trial opt in explicitly, so none of them depend on the developer's .env.
    mockTrialBuildAvailable = false
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    setTrialStatus({ kind: 'idle' }) // reset the module-level trial store
    // The availability latch is a module singleton too — one test's rejection
    // would otherwise leak into every test after it.
    resetSwapAvailabilityForTests()
  })

  // A passkey on Solana: no Algorand read, no gate, no modal. Switching to
  // Algorand flips the prop on the same provider, so a new account's welcome,
  // consumed while inert, still opens.
  it('is inert off the Algorand rail, and welcomes a new account once it chooses Algorand', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    const { rerender } = render(<Harness inert />)
    await flushBalanceRead()
    expect(mockReadAccountBalances).not.toHaveBeenCalled()
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(screen.getByTestId('gate').textContent).toBe('open')
    expect(screen.getByTestId('flow-active').textContent).toBe('no')

    rerender(<Harness />)
    await flushBalanceRead()
    expect(mockReadAccountBalances).toHaveBeenCalledWith(ADDRESS)
    expect(screen.getByTestId('onboarding-dialog')).toBeTruthy()
    expect(screen.getByTestId('gate').textContent).toBe('gated')
  })

  it('gates an unmarked $0 account but stays card-first — no modal (migrated-account fix)', async () => {
    // No 'pending' flag (e.g. a TestNet→MainNet migration that never went
    // through "Create new identity") but a genuinely $0 USDC balance. It engages
    // the composer gate + "Add funds" card, but the welcome modal is NOT popped
    // in its face (that's reserved for freshly-created accounts), and it is
    // never normalized to 'pending' — staying distinguishable from a new create.
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(screen.getByTestId('gate').textContent).toBe('gated')
    expect(readOnboardingStatus('cred-1')).toBeNull()
    // The card's "Finish setup" opens the modal on demand.
    fireEvent.click(screen.getByTestId('probe-restore'))
    expect(screen.getByTestId('onboarding-dialog')).toBeTruthy()
  })

  it('stays silent and marks done for an unmarked account already holding USDC', async () => {
    // A returning/established account with no onboarding record but real funds:
    // classify writes 'done' so it never re-triggers, and never gates.
    mockReadAccountBalances.mockResolvedValue(FUNDED)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(readOnboardingStatus('cred-1')).toBe('done')
    expect(screen.getByTestId('gate').textContent).toBe('open')
  })

  it('appears when the pending flag is written after it has mounted (same-tab race)', async () => {
    // The "Create new identity" flow can write 'pending' just after the provider
    // mounts. Before the first balance read resolves, status is null and nothing
    // shows; the ONBOARDING_STATUS_EVENT write is picked up and the flow appears.
    let resolveRead: (b: AccountBalances) => void = () => {}
    mockReadAccountBalances.mockImplementation(
      () =>
        new Promise<AccountBalances>((resolve) => {
          resolveRead = resolve
        }),
    )
    requestOnboardingWelcome('cred-1') // the create flow latches the welcome pre-mount
    render(<Harness />)
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()

    act(() => {
      markOnboardingPending('cred-1')
    })
    await act(async () => {
      resolveRead(UNFUNDED)
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByTestId('onboarding-dialog')).toBeTruthy()
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain('Step 2 of 3')
  })

  it('shows the picker once an unfunded balance resolves, and gates the composer', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    // Nothing until the first read lands — no flash for funded accounts.
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(screen.getByTestId('gate').textContent).toBe('open')
    await flushBalanceRead()
    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('Add funds to start chatting')
    expect(dialog.textContent).toContain('Pay with card or crypto')
    // ALGO-only, deliberately: the account is fresh and not opted into USDC, so
    // an asset transfer to it would bounce. The balance modal names both.
    expect(dialog.textContent).toContain('Send ALGO')
    expect(dialog.textContent).not.toContain('USDC')
    expect(screen.getByTestId('gate').textContent).toBe('gated')
  })

  it('minimize collapses the modal without dismissing or completing', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByTestId('onboarding-minimize'))
    // Modal gone, but the flow is only collapsed — flag stays pending, gated.
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(readOnboardingStatus('cred-1')).toBe('pending')
    expect(screen.getByTestId('gate').textContent).toBe('gated')

    // Restore (the peeking card's "Finish setup") re-expands the modal.
    fireEvent.click(screen.getByTestId('probe-restore'))
    expect(screen.getByTestId('onboarding-dialog')).toBeTruthy()
  })

  it('welcomes a new account once — never re-opens on remount/refresh', async () => {
    // The welcome modal auto-opens exactly once, at account creation. After
    // that the resting state is the card: a remount (refresh) does NOT re-open
    // it, because the one-time welcome latch is consumed and gone.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    const { unmount } = render(<Harness />)
    await flushBalanceRead()
    expect(screen.getByTestId('onboarding-dialog')).toBeTruthy()
    fireEvent.click(screen.getByTestId('onboarding-minimize'))
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    unmount()

    // Remount (a refresh) — card-first now, no modal; still gated + reachable.
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(screen.getByTestId('gate').textContent).toBe('gated')
    fireEvent.click(screen.getByTestId('probe-restore'))
    expect(screen.getByTestId('onboarding-dialog')).toBeTruthy()
  })

  it('"Skip for now" collapses the modal without ungating the composer', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByTestId('onboarding-skip'))
    // Collapses (not a permanent dismiss) — you can't skip funding.
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    // Not completion, and the composer stays gated — only funds ungate.
    expect(readOnboardingStatus('cred-1')).toBe('pending')
    expect(screen.getByTestId('gate').textContent).toBe('gated')
  })

  it('completes silently when the account is already funded at first read', async () => {
    markOnboardingPending('cred-1')
    mockReadAccountBalances.mockResolvedValue(FUNDED)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(readOnboardingStatus('cred-1')).toBe('done')
    expect(screen.getByTestId('gate').textContent).toBe('open')
    // Closed in memory too — this path owes no success screen, so `status` has
    // no reason to lag storage the way it deliberately does mid-celebration.
    expect(screen.getByTestId('flow-active').textContent).toBe('no')
  })

  it('selecting the crypto lane shows the deposit address inline', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByText('Send ALGO'))
    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain(ADDRESS)
    expect(dialog.textContent).toContain('Watching for your deposit')
  })

  it('shows the converting state while an ALGO deposit awaits the sweep', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(ALGO_LANDED)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain('Converting to dollars')
  })

  it('shows the shortfall message — not Converting — for a sub-minimum deposit', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(SHORT_DEPOSIT)
    render(<Harness />)
    await flushBalanceRead()
    const dialog = screen.getByTestId('onboarding-dialog')
    // Auto-switched from the picker to the crypto lane: the deposit address
    // stays in view for the top-up, alongside the recolored shortfall status
    // (which replaces the plain "Watching…" line but keeps its spinner grammar).
    expect(dialog.textContent).toContain(ADDRESS)
    expect(screen.getByTestId('onboarding-short-deposit').textContent).toBe(
      'Received 0.5 ALGO. Send 4.5 more to reach the 5 ALGO minimum.',
    )
    expect(dialog.textContent).not.toContain('Converting to dollars')
    // Still below the bar — the composer stays gated.
    expect(screen.getByTestId('gate').textContent).toBe('gated')
  })

  it('suppresses Converting and explains when the swap has latched off', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(ALGO_LANDED)
    markSwapUnavailable(429) // the router refused this bundle's key
    render(<Harness />)
    await flushBalanceRead()
    const dialog = screen.getByTestId('onboarding-dialog')
    // "Converting to dollars" is derived from BALANCE, so without this
    // suppression it would assert progress that can never happen.
    expect(dialog.textContent).not.toContain('Converting to dollars')
    // Auto-switched to the crypto lane so the notice sits with the address it
    // points at.
    expect(dialog.textContent).toContain(ADDRESS)
    expect(screen.getByTestId('swap-unavailable').textContent).toBe(
      'ALGO isn’t converting right now. Send USDC to this address instead — it lands as dollars, no conversion needed.',
    )
    // Still no USDC — the composer stays gated.
    expect(screen.getByTestId('gate').textContent).toBe('gated')
  })

  it('transitions the converting screen in place when the swap stalls', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(ALGO_LANDED)
    stallForwardSwap()
    render(<Harness />)
    await flushBalanceRead()

    const dialog = screen.getByTestId('onboarding-dialog')
    // NOT the router-rejected behaviour: the screen stays put and says so,
    // because the swap is still being retried. Yanking to the crypto lane would
    // read as "this is over" for a state that may clear on the next tick.
    expect(screen.getByTestId('converting-stalled')).toBeTruthy()
    expect(dialog.textContent).toContain('This is taking longer than expected')
    expect(dialog.textContent).not.toContain('Converting to dollars')
    expect(dialog.textContent).not.toContain(ADDRESS)
    // Copy constraints: don't claim breakage, say the deposit is safe, say the
    // retry continues, offer the USDC path.
    expect(dialog.textContent).toContain('arrived safely')
    expect(dialog.textContent).toContain('keep trying automatically')
    // Not terminal — the user can still minimize and get on with it.
    expect(screen.queryByTestId('onboarding-minimize')).toBeTruthy()
    expect(screen.getByTestId('gate').textContent).toBe('gated')
  })

  it('routes from the stalled screen to the deposit address', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(ALGO_LANDED)
    stallForwardSwap()
    render(<Harness />)
    await flushBalanceRead()

    // The converting phase outranks `view`, so this button has to do more than
    // navigate — without the reveal latch it would be a no-op.
    fireEvent.click(screen.getByTestId('converting-stalled-address'))

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain(ADDRESS)
    expect(screen.getByTestId('swap-unavailable').textContent).toBe(
      'Your ALGO landed but hasn’t converted yet — we’re still trying. Or send USDC to this address and it lands as dollars, no conversion needed.',
    )
    // Distinct from the rejected wording on the finality axis: still-trying, and
    // USDC offered as the faster option rather than the only one.
    expect(dialog.textContent).not.toContain('isn’t converting right now')
  })

  it('returns to the converting screen when a retry succeeds', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(ALGO_LANDED)
    stallForwardSwap()
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByTestId('converting-stalled-address'))
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain(ADDRESS)

    await act(async () => {
      recordSwapSuccess('algo-to-usdc')
      await vi.advanceTimersByTimeAsync(0)
    })

    // Recovery re-asserts the screen even though the user had navigated away
    // from it — the reveal latch clears with the stall.
    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('Converting to dollars')
    expect(screen.queryByTestId('converting-stalled')).toBeNull()
  })

  it('keeps watching the chain while the swap is latched off', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(ALGO_LANDED)
    markSwapUnavailable(403)
    const onKick = vi.fn()
    const unsubscribe = subscribeAutoswapKick(onKick)
    try {
      render(<Harness />)
      await flushBalanceRead()
      const readsSoFar = mockReadAccountBalances.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      // The deposit poll keeps running and keeps nudging the autoswap watcher,
      // whose phase-1 on-chain opt-in poller is deliberately NOT gated by the
      // latch (asserted watcher-side in src/funding/use-autoswap.test.ts) — so a
      // top-up or a direct USDC send is still noticed.
      expect(mockReadAccountBalances.mock.calls.length).toBeGreaterThan(readsSoFar)
      expect(onKick).toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('kicks the watcher for a balance the trial lane could provision', async () => {
    // The [MIN_VIABLE, DEPOSIT_LANE_MIN) band. The kick stays keyed to the lower
    // floor because this is the recovery path for a TRIAL account whose own
    // provisioning call failed — the sponsor grant lands right here. For a
    // deposit-lane account the kick is a cheap no-op (ensureSessionFunded defers
    // and spends nothing), which is the cheaper of the two errors.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: 900_000n,
      usdcOptedIn: false,
      usdcBaseUnits: 0n,
    })
    const onKick = vi.fn()
    const unsubscribe = subscribeAutoswapKick(onKick)
    try {
      render(<Harness />)
      await flushBalanceRead()
      expect(onKick).toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('does not kick the watcher below the provisioning floor', async () => {
    // Nothing on-chain can happen yet, so the kick would be pure noise.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(SHORT_DEPOSIT)
    const onKick = vi.fn()
    const unsubscribe = subscribeAutoswapKick(onKick)
    try {
      render(<Harness />)
      await flushBalanceRead()
      expect(onKick).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('still shows the shortfall, not the swap notice, for a sub-minimum deposit while latched', async () => {
    // The two bands are disjoint — a deposit below the floor was never on the
    // swap path, so suppressing `converting` must not widen the shortfall band.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(SHORT_DEPOSIT)
    markSwapUnavailable(429)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.getByTestId('onboarding-short-deposit').textContent).toBe(
      'Received 0.5 ALGO. Send 4.5 more to reach the 5 ALGO minimum.',
    )
    expect(screen.queryByTestId('swap-unavailable')).toBeNull()
  })

  it('hides the card lane in a static build', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness showCardLane={false} />)
    await flushBalanceRead()
    const dialog = screen.getByTestId('onboarding-dialog')
    // The Coinbase onramp is a server function that doesn't exist here.
    expect(dialog.textContent).not.toContain('Pay with card')
    // One lane left, so nothing to choose between — and the rail + the modal's
    // screen-reader description stop naming a card path.
    expect(dialog.textContent).not.toContain('like to add money')
    expect(dialog.textContent).toContain('Crypto — it lands as dollars.')
    expect(dialog.textContent).toContain('Send crypto from any wallet.')

    fireEvent.click(screen.getByText('Send ALGO'))
    expect(screen.getByTestId('onboarding-dialog').textContent).not.toContain(
      'Send from another chain',
    )
  })

  it('shows the trial setup screen while the sponsored grant provisions', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(SHORT_DEPOSIT)
    setTrialStatus({ kind: 'provisioning' })
    render(<Harness />)
    await flushBalanceRead()
    const dialog = screen.getByTestId('onboarding-dialog')
    // The trial's own "setting up" screen — NOT the generic funding picker/lanes.
    expect(dialog.textContent).toContain('Setting up your account')
    expect(dialog.textContent).not.toContain('Pay with card')
  })

  it('shows the trial-ready screen and starts chatting (marks done, closes)', async () => {
    createNewAccount()
    // Provisioned by the trial: opted-in, still $0 USDC.
    mockReadAccountBalances.mockResolvedValue({
      algoMicroalgos: 300_000n,
      usdcOptedIn: true,
      usdcBaseUnits: 0n,
    })
    setTrialStatus({ kind: 'ready' })
    render(<Harness />)
    await flushBalanceRead()
    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('all set')
    expect(dialog.textContent).toContain('free models')
    // "Start chatting" persists completion and closes the flow.
    fireEvent.click(screen.getByTestId('trial-start-chatting'))
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    expect(readOnboardingStatus('cred-1')).toBe('done')

    // ...and it closes the flow IN MEMORY too, not just in storage. A trial
    // account holds raw $0 USDC by design, so a `status` left at 'pending' kept
    // `fundingRequired` true for the rest of the session — the composer nagged
    // "Setup isn't finished" behind a "Finish setup" CTA the modal's `!active`
    // bail rendered dead, until a reload re-read 'done'. Both must be false.
    expect(screen.getByTestId('gate').textContent).toBe('open')
    expect(screen.getByTestId('flow-active').textContent).toBe('no')
  })

  it('shows Converting at exactly the deposit lane minimum', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(EXACT_FLOOR)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain('Converting to dollars')
  })

  it('keeps Converting through the post-opt-in settling window', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(SETTLING)
    render(<Harness />)
    await flushBalanceRead()
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain('Converting to dollars')
  })

  it('states the deposit minimum below the crypto-lane intro, not in it', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByText('Send ALGO'))
    const dialog = screen.getByTestId('onboarding-dialog')
    // The instruction doesn't anchor deposits at the number ("at least 5")…
    expect(dialog.textContent).toContain('Send ALGO from any wallet')
    // …but the minimum is still stated. It is guidance sized so the post-swap
    // USDC clears the fee reserve, NOT the enforced provisioning floor (which is
    // ~0.74 ALGO) — the two were one number until fund-what-it-can split them.
    expect(dialog.textContent).toContain('Minimum: 5 ALGO')
  })

  it('auto-expands and celebrates when funds land while collapsed', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(UNFUNDED).mockResolvedValue(FUNDED)
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByTestId('onboarding-minimize'))
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    // Deposit landed while collapsed → auto-expands to surface success.
    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('re funded') // "You’re funded" (curly apostrophe)
    expect(screen.getByTestId('onboarding-funded-balance').textContent).toBe('$12.34')
    expect(screen.getByTestId('gate').textContent).toBe('open')
    // Completion persists as soon as funds land.
    expect(readOnboardingStatus('cred-1')).toBe('done')
    // The funded screen is terminal — no minimize affordance (Start chatting only).
    expect(screen.queryByTestId('onboarding-minimize')).toBeNull()
    // The claim is backed by a spendable figure, reconciling the hero against
    // what the sidebar chip and every gate read. No stored rate → $0.10 floor.
    expect(screen.getByTestId('onboarding-funded-detail').textContent).toBe(
      '$12.24 to spend · $0.10 reserved for network fees',
    )
  })

  it('holds a partial deposit on step 2, in ALGO, with nothing converting', async () => {
    // The no-man's-land, closed at the source. 3 ALGO clears the trial lane's
    // floor, so this used to provision, spend down, swap, and hand back ~$0.07 —
    // unspendable. Provisioning is deferred to the same 5 the screen states, so
    // nothing has moved and the raw balance IS the cumulative total.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(PARTIAL_DEPOSIT)
    render(<Harness />)
    await flushBalanceRead()

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(screen.getByTestId('onboarding-short-deposit').textContent).toBe(
      'Received 3.0 ALGO. Send 2.0 more to reach the 5 ALGO minimum.',
    )
    // Nothing is converting, because nothing CAN convert — the swap phase is
    // gated behind an opt-in that hasn't happened.
    expect(dialog.textContent).not.toContain('Converting to dollars')
    // One vocabulary: the USD line is for provisioned accounts only.
    expect(screen.queryByTestId('onboarding-reserve-shortfall')).toBeNull()
    // Accepted hardening: a partial depositor can't chat at all. An un-opted-in
    // account can't open even a free ticket, and the deposit lane is the paid
    // path — the trial lane is the free one.
    expect(screen.getByTestId('gate').textContent).toBe('gated')
    expect(readOnboardingStatus('cred-1')).toBe('pending')
  })

  it('restores a held partial deposit on reload rather than stranding it', async () => {
    // No prior $0 read — this is a fresh load onto an account already holding 3
    // ALGO. `revealed` keys on spendable (0 here), so the flow still surfaces;
    // keyed on a raw zero it would have left this account with no surface at all.
    mockReadAccountBalances.mockResolvedValue(PARTIAL_DEPOSIT)
    render(<Harness />)
    await flushBalanceRead()

    fireEvent.click(screen.getByTestId('probe-restore'))
    expect(screen.getByTestId('onboarding-short-deposit').textContent).toBe(
      'Received 3.0 ALGO. Send 2.0 more to reach the 5 ALGO minimum.',
    )
  })

  it('keeps the free-trial escape hatch on offer to a partial depositor', async () => {
    // Free is CHOSEN, never steered. The card stays visible for any
    // un-provisioned account, so a 3-ALGO holder who doesn't want to send more
    // has a sanctioned way out — its already_provisioned path provisions at the
    // partial balance, which is one of the two side doors into the USD line.
    mockTrialBuildAvailable = true
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(PARTIAL_DEPOSIT)
    render(<Harness />)
    await flushBalanceRead()

    // The short deposit yanks the view to the crypto lane; Back reaches the
    // picker, where the trial card lives.
    fireEvent.click(screen.getByLabelText('Back'))
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain('Try it free')
  })

  it('withdraws the trial card once the account is provisioned', async () => {
    // The other half of the same predicate, and why the balance arm is left
    // real: the trial exists to pay for the USDC opt-in, so an account that
    // already has one must not be offered it.
    mockTrialBuildAvailable = true
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED) // opted in, $0 USDC
    render(<Harness />)
    await flushBalanceRead()

    expect(screen.getByTestId('onboarding-dialog').textContent).not.toContain('Try it free')
  })

  it('does NOT advance when the whole deposit is fee reserve', async () => {
    // The incoherence this closes: funds-landed advanced the flow, so a 0.5 ALGO
    // depositor was told to send more while a 3 ALGO depositor — netting ~$0.07,
    // equally unspendable — got a success screen. The advance condition is now
    // spendable, so both stay on step 2 and are told what it takes.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(UNFUNDED).mockResolvedValue(SUB_RESERVE)
    render(<Harness />)
    await flushBalanceRead()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).not.toContain('re funded')
    expect(screen.queryByTestId('onboarding-funded-balance')).toBeNull()
    // Step 2, on the crypto lane, with the deposit address in view — the only
    // thing that resolves this is another deposit.
    expect(dialog.textContent).toContain('Step 2 of 3')
    expect(dialog.textContent).toContain(ADDRESS)
    // $0.10 reserve − $0.07 landed = $0.03, in USD because past the swap
    // boundary there is no ALGO figure left to count toward.
    expect(screen.getByTestId('onboarding-reserve-shortfall').textContent).toBe(
      'Your ALGO arrived as $0.07 — add $0.03 more to start spending.',
    )
    // The ALGO shortfall is the pre-provisioning twin and must not co-render.
    expect(screen.queryByTestId('onboarding-short-deposit')).toBeNull()
    expect(dialog.textContent).not.toContain('Converting to dollars')
    // Not terminal — minimize is back, unlike on the success screen.
    expect(screen.getByTestId('onboarding-minimize')).toBeTruthy()
  })

  it('leaves a sub-reserve account provisioned, un-gated, and still nagged', async () => {
    // The deliberate sharp edge: the flow declines to celebrate, but it does not
    // decline to function. The account is USDC-opted-in, so free models work
    // behind the minimized modal — while onboarding stays incomplete so the
    // "Finish setup" route back survives. Funnel pressure, not a bug.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(UNFUNDED).mockResolvedValue(SUB_RESERVE)
    render(<Harness />)
    await flushBalanceRead()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    // Dollars landed ⇒ the composer un-gates, even though the flow hasn't
    // advanced. The two conditions are deliberately different numbers.
    expect(screen.getByTestId('gate').textContent).toBe('open')
    // Completion keys on spendable now, so it has NOT been written.
    expect(readOnboardingStatus('cred-1')).toBe('pending')

    fireEvent.click(screen.getByTestId('onboarding-minimize'))
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    // Still in the flow, so the peeking card / "Finish setup" affordance lives.
    // Minimizing collapses the modal without closing the flow — `active` stays
    // true, which is what keeps the CTA below live.
    expect(screen.getByTestId('flow-active').textContent).toBe('yes')
    fireEvent.click(screen.getByTestId('probe-restore'))
    expect(screen.getByTestId('onboarding-dialog').textContent).toContain(
      'add $0.03 more to start spending',
    )
  })

  it('advances to "You’re funded" once a top-up makes the balance spendable', async () => {
    // The required end-to-end: 3 ALGO lands sub-reserve, ~2 more converts, and
    // the moment spendable crosses zero the flow completes.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(UNFUNDED).mockResolvedValue(SUB_RESERVE)
    render(<Harness />)
    await flushBalanceRead()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(screen.getByTestId('onboarding-reserve-shortfall')).toBeTruthy()

    // The poll must still be RUNNING here — it keys on the same spendable
    // condition, so a sub-reserve account keeps watching for the top-up.
    mockReadAccountBalances.mockResolvedValue(FUNDED)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('re funded')
    expect(screen.getByTestId('onboarding-funded-balance').textContent).toBe('$12.34')
    expect(readOnboardingStatus('cred-1')).toBe('done')
  })

  it('still surfaces the flow for a sub-reserve account on a fresh load', async () => {
    // The `revealed` latch used to key on a RAW zero, so an account holding
    // $0.07 flipped neither it nor completion: status stayed 'pending' while the
    // flow had no surface at all. It keys on spendable now, for the same reason
    // everything else does.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(SUB_RESERVE)
    render(<Harness />)
    await flushBalanceRead()

    expect(screen.getByTestId('onboarding-dialog').textContent).toContain(
      'add $0.03 more to start spending',
    )
    expect(readOnboardingStatus('cred-1')).toBe('pending')
  })

  it('the funded screen does not claim a swap for a direct USDC deposit', async () => {
    // UNFUNDED sits below the swap path, so nothing ever converted — the screen
    // used to assert "Your ALGO was swapped to USDC" regardless.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(UNFUNDED).mockResolvedValue(FUNDED)
    render(<Harness />)
    await flushBalanceRead()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('no conversion needed')
    expect(dialog.textContent).not.toContain('swapped')
  })

  it('the funded screen does claim the swap after an ALGO deposit converted', async () => {
    createNewAccount()
    mockReadAccountBalances
      .mockResolvedValueOnce(UNFUNDED)
      .mockResolvedValueOnce(ALGO_LANDED)
      .mockResolvedValue(FUNDED)
    render(<Harness />)
    await flushBalanceRead()
    // Tick once so the on-swap-path balance is observed...
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    // ...then record the conversion actually completing. The latch keys on a
    // COMPLETED conversion, not on the balance path — the path stays true
    // throughout a swap that keeps failing.
    await act(async () => {
      recordSwapSuccess('algo-to-usdc')
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).toContain('swapped to USDC')
  })

  it('the funded screen does not claim a swap that only ever failed', async () => {
    // The USDC rescue: the user gave up on a stalled ALGO deposit and sent USDC
    // instead. The old latch keyed on the balance path, which stays true
    // throughout a failing swap, so this screen told them their ALGO had been
    // swapped — false, and it hid that the ALGO was still sitting there.
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(ALGO_LANDED).mockResolvedValue(FUNDED)
    stallForwardSwap()
    render(<Harness />)
    await flushBalanceRead()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.textContent).not.toContain('swapped')
    // ...and it accounts for the ALGO the user can still see in the account.
    expect(dialog.textContent).toContain('hasn’t converted yet')
    expect(dialog.textContent).toContain('safe in your account')
  })

  it('"Start chatting" focuses the composer and closes the flow', async () => {
    createNewAccount()
    mockReadAccountBalances.mockResolvedValueOnce(UNFUNDED).mockResolvedValue(FUNDED)
    render(<Harness />)
    await flushBalanceRead()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    const onFocusComposer = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, onFocusComposer)
    try {
      fireEvent.click(screen.getByTestId('onboarding-start-chatting'))
    } finally {
      window.removeEventListener(FOCUS_COMPOSER_EVENT, onFocusComposer)
    }
    expect(onFocusComposer).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()
    // Closed for good, in memory as well as in storage — no lingering nudge.
    expect(screen.getByTestId('flow-active').textContent).toBe('no')
    expect(screen.getByTestId('gate').textContent).toBe('open')
  })
})

// The onboarding card lane must buy ALGO, never USDC — even though Unifold
// supports both on Algorand. The account arriving here is unfunded and, in a
// mainnet build, not opted into USDC; Algorand rejects an asset transfer to a
// non-opted-in account, and the opt-in itself costs ALGO the account does not
// have. The purchased ALGO is what breaks that circle.
describe('onboarding Unifold card lane', () => {
  beforeEach(() => {
    window.localStorage.clear()
    consumeOnboardingWelcome('cred-1')
    vi.useFakeTimers()
    mockReadAccountBalances.mockReset()
    mockBeginDeposit.mockClear()
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  async function openCardLane() {
    // Warm the same dynamically imported module before rendering. Under the
    // full parallel suite, repeatedly advancing fake timers can outrun Vite's
    // module transform and make the Suspense fallback look permanently stuck.
    await import('../funding/onramp/unifold-lane')
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()
    fireEvent.click(screen.getByText('Pay with card or crypto'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  }

  it('buys native ALGO, which bootstraps the USDC opt-in', async () => {
    await openCardLane()

    expect(mockBeginDeposit).toHaveBeenCalledTimes(1)
    const config = mockBeginDeposit.mock.calls[0][0]
    expect(config).toMatchObject({
      // Unifold owns the method picker, so its main menu opens first.
      initialScreen: 'main',
      destinationChainType: 'algorand',
      destinationChainId: 'mainnet',
      destinationTokenAddress: 'native',
      destinationTokenSymbol: 'ALGO',
      recipientAddress: ADDRESS,
    })
    // Unifold renders in-page, so unlike the Coinbase method there is no tab hop
    // and nothing to redirect back to.
    expect(config).not.toHaveProperty('redirectUrl')
  })

  it('asks for no amount of its own — it only seeds Unifold’s field', async () => {
    await openCardLane()

    expect(screen.queryByLabelText('Amount in dollars')).toBeNull()
    expect(mockBeginDeposit.mock.calls[0][0].prefilledAmountUsd).toBe('20')
  })

  it('does not expose an app-level provider choice', async () => {
    await openCardLane()
    expect(screen.queryByRole('button', { name: 'Unifold' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Coinbase' })).toBeNull()
  })

  /**
   * Unifold's modal is portaled to `<body>`, outside our Radix content, and the
   * SDK carries its own copy of Radix — so our focus scope never pauses for
   * theirs and would drag focus back out of every field the user clicks. The
   * onboarding dialog is therefore CLOSED, not merely covered, for the duration.
   * The stand-in input stands for a Unifold amount field: focusable, outside our
   * content, alive while the flow runs.
   */
  it('closes the onboarding dialog while Unifold owns the screen', async () => {
    // Never settles: hold the flow open the way the SDK's modal does.
    mockBeginDeposit.mockImplementationOnce(() => new Promise(() => {}))
    await openCardLane()

    expect(screen.queryByTestId('onboarding-dialog')).toBeNull()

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
    createNewAccount()
    mockReadAccountBalances.mockResolvedValue(UNFUNDED)
    render(<Harness />)
    await flushBalanceRead()

    const dialog = screen.getByTestId('onboarding-dialog')
    expect(dialog.querySelector('[data-testid="body-pointer-events-guard"]')).not.toBeNull()
  })
})
