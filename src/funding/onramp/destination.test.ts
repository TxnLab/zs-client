import { beforeEach, describe, expect, it, vi } from 'vitest'

import { assetForAccount, resolveOnrampDestination } from './destination'

// The USDC asset id comes from the escrow contract's global state; stub the
// chain read so the mapping is deterministic offline.
const { mockResolveUsdcAssetId } = vi.hoisted(() => ({
  mockResolveUsdcAssetId: vi.fn<() => Promise<bigint>>(),
}))

vi.mock('../../algorand/escrow', () => ({
  resolveUsdcAssetId: mockResolveUsdcAssetId,
}))

describe('resolveOnrampDestination', () => {
  beforeEach(() => {
    mockResolveUsdcAssetId.mockReset()
    mockResolveUsdcAssetId.mockResolvedValue(31_566_704n) // mainnet USDC
  })

  it('maps ALGO to the native token address', async () => {
    await expect(resolveOnrampDestination('ALGO')).resolves.toEqual({
      destinationTokenAddress: 'native',
      destinationTokenSymbol: 'ALGO',
    })
    // The native asset is never addressed by asset id (ALGO's id is 0, which
    // Unifold rejects) — so the escrow read must not happen at all.
    expect(mockResolveUsdcAssetId).not.toHaveBeenCalled()
  })

  it('maps USDC to the escrow-resolved asset id, as a decimal string', async () => {
    await expect(resolveOnrampDestination('USDC')).resolves.toEqual({
      destinationTokenAddress: '31566704',
      destinationTokenSymbol: 'USDC',
    })
  })

  it('tracks the escrow rather than hardcoding mainnet USDC', async () => {
    mockResolveUsdcAssetId.mockResolvedValue(10_458_941n)
    const destination = await resolveOnrampDestination('USDC')
    expect(destination.destinationTokenAddress).toBe('10458941')
  })
})

describe('assetForAccount', () => {
  // Algorand rejects an asset transfer to an account that has not opted in, and
  // opting in costs ALGO the account does not have. So a fresh account must buy
  // ALGO; only an opted-in one can receive USDC directly.
  it('buys ALGO for an account that has not opted into USDC', () => {
    expect(assetForAccount(false)).toBe('ALGO')
  })

  it('buys ALGO when the opt-in state is unknown', () => {
    expect(assetForAccount(undefined)).toBe('ALGO')
  })

  it('buys USDC directly once the account is opted in', () => {
    expect(assetForAccount(true)).toBe('USDC')
  })
})
