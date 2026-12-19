/**
 * Holding-label coverage for the account-move journey (`/recover`, `/migrate`).
 *
 * The regression this locks down: the USDC id used to come from
 * `VITE_ZS_USDC_ASA_ID`, which the IPFS workflow never passes — so on the
 * static build the label branch was unreachable and the consent screen showed
 * a raw asset id and base units. It now rides in on `OnChainState`, resolved
 * from the escrow contract by `readAccount`.
 *
 * Stubs `resolveUsdcAssetId` (as `account-sweep.test.ts` / `sign-submit.test.ts`
 * do) and `getAlgodClient` so the tests stay hermetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ADDRESS = 'SOURCEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
const USDC_ASSET_ID = 749134291n
const OTHER_ASSET_ID = 31566705n

interface MockAccountInfo {
  amount: number | bigint
  assets?: { assetId: number | bigint; amount: number | bigint }[]
}

let mockAccountInfo: MockAccountInfo

vi.mock('../algorand/algod', () => ({
  getAlgodClient: () => ({
    accountInformation: (_addr: string) => ({
      do: async () => mockAccountInfo,
    }),
  }),
}))

vi.mock('../algorand/escrow', () => ({
  resolveUsdcAssetId: vi.fn(async () => USDC_ASSET_ID),
}))

beforeEach(() => {
  mockAccountInfo = { amount: 5_000_000 }
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('formatHolding', () => {
  it('labels the resolved USDC id with 6-decimal formatting', async () => {
    const { formatHolding } = await import('./onchain')
    expect(formatHolding({ assetId: USDC_ASSET_ID, amount: 12_500_000n }, USDC_ASSET_ID)).toBe(
      '12.50 USDC',
    )
  })

  it('renders an unknown asset raw', async () => {
    const { formatHolding } = await import('./onchain')
    expect(formatHolding({ assetId: OTHER_ASSET_ID, amount: 42n }, USDC_ASSET_ID)).toBe(
      `${OTHER_ASSET_ID.toString()} (42)`,
    )
  })

  it('falls back to raw rendering when the id could not be resolved', async () => {
    const { formatHolding } = await import('./onchain')
    expect(formatHolding({ assetId: USDC_ASSET_ID, amount: 12_500_000n }, null)).toBe(
      `${USDC_ASSET_ID.toString()} (12500000)`,
    )
  })
})

describe('readAccount', () => {
  it('carries the on-chain-resolved USDC id onto the state', async () => {
    mockAccountInfo = {
      amount: 5_000_000,
      assets: [{ assetId: USDC_ASSET_ID, amount: 12_500_000 }],
    }
    const { readAccount, formatHolding } = await import('./onchain')

    const state = await readAccount(ADDRESS)

    expect(state.usdcAssetId).toBe(USDC_ASSET_ID)
    expect(state.holdings.map((h) => formatHolding(h, state.usdcAssetId))).toEqual(['12.50 USDC'])
  })

  it('degrades to a null id — keeping balances — when the escrow read fails', async () => {
    mockAccountInfo = {
      amount: 5_000_000,
      assets: [{ assetId: USDC_ASSET_ID, amount: 12_500_000 }],
    }
    const { resolveUsdcAssetId } = await import('../algorand/escrow')
    vi.mocked(resolveUsdcAssetId).mockRejectedValueOnce(new Error('algod down'))
    const { readAccount, formatHolding } = await import('./onchain')

    const state = await readAccount(ADDRESS)

    expect(state.usdcAssetId).toBeNull()
    expect(state.algoMicroalgos).toBe(5_000_000n)
    expect(state.holdings).toEqual([{ assetId: USDC_ASSET_ID, amount: 12_500_000n }])
    expect(state.holdings.map((h) => formatHolding(h, state.usdcAssetId))).toEqual([
      `${USDC_ASSET_ID.toString()} (12500000)`,
    ])
  })
})
