import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import { isAutoswapSuspended, resetSwapAvailabilityForTests } from '../../funding/autoswap-bus'

const SOURCE = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const TARGET = 'AEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEA5RCDXMI'
const CID = 'aabbccdd'

const {
  mockPreflight,
  mockRunEscrowCloseouts,
  mockAssertNoAppLocalState,
  mockSubmitSweep,
  mockWipe,
} = vi.hoisted(() => ({
  mockPreflight: vi.fn(),
  mockRunEscrowCloseouts: vi.fn(),
  mockAssertNoAppLocalState: vi.fn(),
  mockSubmitSweep: vi.fn(),
  mockWipe: vi.fn(),
}))

vi.mock('../../algorand/dev-closeout-preflight', () => ({
  preflightCloseout: mockPreflight,
  resolveCloseoutTarget: () => TARGET,
}))

vi.mock('../../algorand/dev-closeout-execute', () => ({
  DEV_CLOSEOUT_SENTINEL: 'zs-dev-closeout',
  runEscrowCloseouts: mockRunEscrowCloseouts,
  assertNoAppLocalState: mockAssertNoAppLocalState,
  submitSourceSignedCloseSweep: mockSubmitSweep,
}))

vi.mock('./close-test-account-wipe', () => ({ wipeAccountLocalData: mockWipe }))

vi.mock('../../algorand/algod', () => ({
  explorerTxUrl: (txid: string) => `https://lora.example/tx/${txid}`,
}))

// After the vi.mock hoists, so the component binds the stubs above.
import { CloseTestAccountDialog } from './close-test-account-dialog'

const READY = {
  kind: 'ready' as const,
  snapshot: {},
  plan: {
    targetAddress: TARGET,
    escrows: [{ appId: 3628061142n, isCurrent: true, poolMicroalgos: 1_150_000n }],
    assetLegs: [
      {
        assetId: 31566704n,
        amount: 5_000_000n,
        destination: TARGET,
        kind: 'transfer' as const,
        unitName: 'USDC',
      },
    ],
    minFeeMicroalgos: 1_000n,
    estimatedFeeMicroalgos: 4_000n,
    estimatedAlgoToTargetMicroalgos: 4_146_000n,
  },
}

let onFinished: Mock<() => Promise<void>>

function renderDialog(open = true) {
  return render(
    <CloseTestAccountDialog
      open={open}
      onOpenChange={() => {}}
      sourceAddress={SOURCE}
      credentialId={CID}
      signer={{ sign: async () => new Uint8Array(64) }}
      onFinished={onFinished}
    />,
  )
}

// This project doesn't install @testing-library/jest-dom, so assertions stay on
// plain DOM properties.
const confirmButton = () => screen.getByTestId('closeout-confirm-button') as HTMLButtonElement

/** Type the confirm phrase and click through to execution. */
async function confirmAndRun() {
  fireEvent.change(screen.getByTestId('closeout-confirm-input'), { target: { value: 'close' } })
  const button = confirmButton()
  expect(button.disabled).toBe(false)
  fireEvent.click(button)
}

beforeEach(() => {
  resetSwapAvailabilityForTests()
  onFinished = vi.fn(async () => {})
  mockPreflight.mockReset()
  mockPreflight.mockResolvedValue(READY)
  mockRunEscrowCloseouts.mockReset()
  mockRunEscrowCloseouts.mockResolvedValue([])
  mockAssertNoAppLocalState.mockReset()
  mockAssertNoAppLocalState.mockResolvedValue(undefined)
  mockSubmitSweep.mockReset()
  mockSubmitSweep.mockResolvedValue({
    groupTxId: 'G'.repeat(52),
    confirmedRound: 4242n,
    assetLegCount: 1,
    pooledFeeMicroalgos: 2_000n,
  })
  mockWipe.mockReset()
  mockWipe.mockResolvedValue({ dbsDeleted: [], dbsBlockedOrFailed: [], keysRemoved: [] })
})

afterEach(() => {
  cleanup()
  resetSwapAvailabilityForTests()
  vi.restoreAllMocks()
})

describe('CloseTestAccountDialog — confirmation gate', () => {
  it('keeps the destructive action disabled until the phrase is typed exactly', async () => {
    renderDialog()
    await waitFor(() => expect(confirmButton().disabled).toBe(true))

    const input = screen.getByTestId('closeout-confirm-input')
    fireEvent.change(input, { target: { value: 'clos' } })
    expect(confirmButton().disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'CLOSE' } })
    expect(confirmButton().disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'close' } })
    expect(confirmButton().disabled).toBe(false)
  })

  it('clears the typed phrase when the target is edited', async () => {
    // Editing the target invalidates the plan the phrase was typed against.
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))

    fireEvent.change(screen.getByTestId('closeout-confirm-input'), { target: { value: 'close' } })
    expect(confirmButton().disabled).toBe(false)

    fireEvent.change(screen.getByLabelText(/refund target/i), { target: { value: SOURCE } })
    expect((screen.getByTestId('closeout-confirm-input') as HTMLInputElement).value).toBe('')
    expect(confirmButton().disabled).toBe(true)
  })

  it('re-reads state at confirm time rather than trusting the preview', async () => {
    renderDialog()
    await waitFor(() => expect(mockPreflight).toHaveBeenCalledTimes(1))
    await confirmAndRun()
    await waitFor(() => expect(mockPreflight).toHaveBeenCalledTimes(2))
  })

  it('falls back to blocked when the confirm-time re-read no longer says ready', async () => {
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    mockPreflight.mockResolvedValueOnce({
      kind: 'blocked',
      snapshot: {},
      reasons: [{ code: 'live-tickets', appId: 3628061142n, openTickets: 1n }],
    })
    await confirmAndRun()
    await waitFor(() => screen.getByText(/live settlement window/i))
    expect(mockRunEscrowCloseouts).not.toHaveBeenCalled()
    expect(mockSubmitSweep).not.toHaveBeenCalled()
  })
})

describe('CloseTestAccountDialog — blocked state', () => {
  it('renders every blocker and offers no destructive action', async () => {
    mockPreflight.mockResolvedValue({
      kind: 'blocked',
      snapshot: {},
      reasons: [
        { code: 'created-apps', appIds: [555n] },
        { code: 'target-not-opted-in', assetId: 42n, unitName: 'JUNK' },
      ],
    })
    renderDialog()
    await waitFor(() => screen.getByText(/created app\(s\) 555/i))
    expect(screen.getByText(/not opted into asset 42 \(JUNK\)/i)).toBeTruthy()
    expect(screen.queryByTestId('closeout-confirm-button')).toBeNull()
  })
})

describe('CloseTestAccountDialog — autoswap latch lifecycle', () => {
  it('does not suspend while merely previewing', async () => {
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('is STILL suspended on the result screen — not released when the sweep confirms', async () => {
    // Releasing at the end of phase B would re-arm the watchers against an
    // account that now has zero ALGO and no funder, so the next tick would
    // transact against a closed account and write stall evidence into the bus.
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()

    await waitFor(() => screen.getByTestId('closeout-wipe-button'))
    expect(isAutoswapSuspended()).toBe(true)
  })

  it('releases only after the wipe-and-sign-out click', async () => {
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()
    await waitFor(() => screen.getByTestId('closeout-wipe-button'))

    fireEvent.click(screen.getByTestId('closeout-wipe-button'))

    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1))
    expect(mockWipe).toHaveBeenCalledWith(CID)
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('releases immediately when the escrow phase throws', async () => {
    // The account still exists on this path, so normal watcher behavior is
    // wanted again right away.
    mockRunEscrowCloseouts.mockRejectedValue(new Error('closeDeposit reverted'))
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()

    await waitFor(() => screen.getByText(/closeDeposit reverted/))
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('releases immediately when the sweep throws', async () => {
    mockSubmitSweep.mockRejectedValue(new Error('group rejected'))
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()

    await waitFor(() => screen.getByText(/group rejected/))
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('releases on unmount when the result screen is dismissed without signing out', async () => {
    // Without this backstop the counter stays held and the watchers are off for
    // the rest of the tab's life.
    const { unmount } = renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()
    await waitFor(() => screen.getByTestId('closeout-wipe-button'))
    expect(isAutoswapSuspended()).toBe(true)

    unmount()
    expect(isAutoswapSuspended()).toBe(false)
  })

  it('never double-releases: the counter cannot go negative', async () => {
    const { unmount } = renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()
    await waitFor(() => screen.getByTestId('closeout-wipe-button'))

    fireEvent.click(screen.getByTestId('closeout-wipe-button'))
    await waitFor(() => expect(onFinished).toHaveBeenCalled())
    unmount() // second release attempt — must be a no-op

    // A negative depth would swallow the next holder's suspend entirely.
    const { suspendAutoswap, resumeAutoswap } = await import('../../funding/autoswap-bus')
    suspendAutoswap()
    expect(isAutoswapSuspended()).toBe(true)
    resumeAutoswap()
  })
})

describe('CloseTestAccountDialog — phases', () => {
  it('runs escrow refund, the opt-out guard, then the sweep, in order', async () => {
    const order: string[] = []
    mockRunEscrowCloseouts.mockImplementation(async () => {
      order.push('escrow')
      return []
    })
    mockAssertNoAppLocalState.mockImplementation(async () => {
      order.push('guard')
    })
    mockSubmitSweep.mockImplementation(async () => {
      order.push('sweep')
      return {
        groupTxId: 'G'.repeat(52),
        confirmedRound: 4242n,
        assetLegCount: 1,
        pooledFeeMicroalgos: 2_000n,
      }
    })

    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()

    await waitFor(() => expect(order).toEqual(['escrow', 'guard', 'sweep']))
  })

  it('shows the group txid and the passkey reminder on success', async () => {
    renderDialog()
    await waitFor(() => screen.getByTestId('closeout-confirm-input'))
    await confirmAndRun()

    await waitFor(() => screen.getByText(/delete this account.s passkey/i))
    const link = screen.getByRole('link', { name: new RegExp('G'.repeat(10)) })
    expect(link.getAttribute('href')).toBe(`https://lora.example/tx/${'G'.repeat(52)}`)
  })

  it('skips both on-chain phases for a local-only account', async () => {
    mockPreflight.mockResolvedValue({ kind: 'local-only', snapshot: {} })
    renderDialog()
    await waitFor(() => screen.getByText(/nothing to move on chain/i))

    fireEvent.click(screen.getByRole('button', { name: /delete local data/i }))
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1))
    expect(mockRunEscrowCloseouts).not.toHaveBeenCalled()
    expect(mockSubmitSweep).not.toHaveBeenCalled()
  })
})
