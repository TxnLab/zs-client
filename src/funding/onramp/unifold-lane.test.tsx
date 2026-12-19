import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import UnifoldLane from './unifold-lane'
import { AppQueryClientProvider } from '../../operators/query-client'
import type { OnrampAsset } from './types'

// A checksum-valid 58-char address (the algosdk zero-address). It has to be
// real: the on-ramp derives its opaque user ref via `algosdk.decodeAddress`,
// which rejects a malformed address.
const ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'

const { mockBeginDeposit, mockCloseDeposit, sdk } = vi.hoisted(() => ({
  mockBeginDeposit: vi.fn(async (_config: Record<string, unknown>) => ({ message: 'ok' })),
  mockCloseDeposit: vi.fn(),
  // Whether the mocked provider stands up a layer from the SDK's own copy of
  // Radix. Off by default: such a layer writes `<body>`, and only the
  // pointer-events test wants that.
  sdk: { mountsAModalLayer: false },
}))

// The Unifold SDK talks to a third-party API on mount. Stub the module (and its
// stylesheet side-effect import) so the lane runs offline; `beginDeposit`'s
// argument is what these tests assert on.
vi.mock('@unifold/connect-react', async () => {
  const { SdkModalLayer } = await import('../../test/sdk-dismissable-layer')
  return {
    UnifoldProvider: ({ children }: { children: React.ReactNode }) => (
      <>
        {children}
        {sdk.mountsAModalLayer ? <SdkModalLayer /> : null}
      </>
    ),
    useUnifold: () => ({ beginDeposit: mockBeginDeposit, closeDeposit: mockCloseDeposit }),
    DepositEventType: {
      ONRAMP_SESSION_CREATED: 'onramp_session.created',
      DIRECT_EXECUTION_SUCCEEDED: 'direct_execution.succeeded',
    },
  }
})
vi.mock('@unifold/connect-react/styles.css', () => ({}))

// The USDC destination is read from escrow global state; stub the chain read so
// an opted-in account resolves to a deterministic asset id.
vi.mock('../../algorand/escrow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../algorand/escrow')>()
  return { ...actual, resolveUsdcAssetId: vi.fn(async () => 31_566_704n) }
})

/**
 * Mount the lane the way both funding surfaces do — auto-opening, with no
 * trigger button of its own. Both hide their own modal and hand the screen to
 * the SDK, so reaching `beginDeposit` takes no click.
 */
async function renderLane(asset: OnrampAsset = 'ALGO') {
  render(
    <AppQueryClientProvider>
      <UnifoldLane address={ADDRESS} asset={asset} autoOpen hideTrigger onError={() => {}} />
    </AppQueryClientProvider>,
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

// The destination asset is the interesting part: an opted-in account (the
// Balance & funds modal, asset='USDC') takes USDC directly, while a fresh
// account (onboarding, asset='ALGO') must buy ALGO first — Algorand rejects an
// asset transfer to an account that has not opted into the asset.
describe('UnifoldLane deposit config', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockBeginDeposit.mockClear()
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    // `<body>` is shared outright, and the SDK copy's cache is module-global —
    // but it only writes on the mount that takes the layer count 0 -> 1, and
    // `cleanup()` above has already taken it back to 0.
    sdk.mountsAModalLayer = false
    document.body.style.pointerEvents = ''
  })

  it('opens Unifold’s method menu and settles an opted-in account in USDC', async () => {
    await renderLane('USDC')

    expect(mockBeginDeposit).toHaveBeenCalledTimes(1)
    expect(mockBeginDeposit.mock.calls[0][0]).toMatchObject({
      initialScreen: 'main',
      destinationChainType: 'algorand',
      destinationChainId: 'mainnet',
      destinationTokenAddress: '31566704',
      destinationTokenSymbol: 'USDC',
      recipientAddress: ADDRESS,
    })
    // Unifold renders in-page, so unlike the Coinbase method there is no tab hop
    // and nothing to redirect back to.
    expect(mockBeginDeposit.mock.calls[0][0]).not.toHaveProperty('redirectUrl')
  })

  it('delivers ALGO to a fresh account, bootstrapping the USDC opt-in', async () => {
    await renderLane('ALGO')

    expect(mockBeginDeposit.mock.calls[0][0]).toMatchObject({
      initialScreen: 'main',
      destinationTokenAddress: 'native',
      destinationTokenSymbol: 'ALGO',
    })
  })

  it('seeds the amount low — Unifold’s own default is $500', async () => {
    await renderLane('USDC')

    expect(mockBeginDeposit.mock.calls[0][0].prefilledAmountUsd).toBe('20')
  })

  it('identifies the user by an opaque ref, not the raw address', async () => {
    await renderLane('USDC')

    const { externalUserId } = mockBeginDeposit.mock.calls[0][0]
    expect(externalUserId).not.toBe(ADDRESS)
    expect(externalUserId).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('renders no UI of its own — the SDK modal is the whole surface', async () => {
    await renderLane('USDC')

    expect(screen.queryByRole('button')).toBeNull()
  })

  /**
   * The lane's own teardown repair, and the only one that covers a flow ending
   * with the host dialog still closed — no dialog comes back, so nothing else
   * runs afterwards. The SDK's duplicated Radix layer writes its cached value
   * back as it goes; when that value is a stale `'none'` (it cached ours while
   * our closing dialog still had the page inert) the page is left unclickable
   * with nothing mounted to explain it. See `./body-pointer-events`.
   */
  it('clears a `<body>` the SDK leaves inert as its layer tears down', async () => {
    sdk.mountsAModalLayer = true
    // No host dialog here — this is the shape where the flow ends and none comes
    // back, so the lane's own teardown is the last thing to run. The page starts
    // inert because the host dialog that launched the flow was still animating
    // out when the SDK's modal opened; the SDK's copy of Radix reads that for
    // itself and caches it, which is what makes the value it restores stale.
    document.body.style.pointerEvents = 'none'
    await renderLane('USDC')
    // The host's exit finishes: our Radix restores what IT cached, leaving the
    // page live while the SDK owns the screen — and the SDK still holding
    // `'none'`.
    document.body.style.pointerEvents = ''

    cleanup()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(document.body.style.pointerEvents).toBe('')
  })
})
