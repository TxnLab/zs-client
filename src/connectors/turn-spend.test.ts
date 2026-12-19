import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  sessionMock,
  balancesMock,
  globalsMock,
  zsSessionMock,
  solanaBalancesMock,
  programConfigMock,
} = vi.hoisted(() => ({
  sessionMock: vi.fn(),
  balancesMock: vi.fn(),
  globalsMock: vi.fn(),
  zsSessionMock: vi.fn(),
  solanaBalancesMock: vi.fn(),
  programConfigMock: vi.fn(),
}))
vi.mock('../auth/session-tx-context.ts', () => ({ getActiveSessionTxContext: sessionMock }))
vi.mock('../funding/balances.ts', () => ({ readAccountBalances: balancesMock }))
vi.mock('../algorand/escrow.ts', () => ({ resolveEscrowGlobals: globalsMock }))
vi.mock('../funding/algo-price.ts', () => ({ getLastSeenAlgoUSDPrice: () => 0.2 }))
vi.mock('../stream/zs-client.ts', () => ({ getActiveZsSession: zsSessionMock }))
vi.mock('../funding/solana-balances.ts', () => ({ readSolanaBalances: solanaBalancesMock }))
vi.mock('../rail/solana-reader.ts', () => ({ solanaProgramConfig: programConfigMock }))

import { estimateMaxSpendMicroUsdc } from '../chat/max-spend.ts'
import { deriveSpendableMicroUsdc } from '../funding/spendable.ts'
import type { ModelInfo } from '../stream/operator-details.ts'
import { createTurnSpend, type TurnSpendInput } from './turn-spend.ts'

const MODEL: ModelInfo = {
  inputModalities: ['text'],
  outputModalities: ['text'],
  inputUsdPer1m: 3,
  outputUsdPer1m: 15,
  longContextThresholdTokens: 200_000,
  longContextInputUsdPer1m: 6,
  longContextOutputUsdPer1m: 22.5,
  maxToolIterations: 5,
  toolHeadroomPerIteration: 1_000,
}

function spend(over: Partial<TurnSpendInput> = {}) {
  return createTurnSpend({
    modelInfo: MODEL,
    contextWindow: 1_000_000,
    maxOutputTokens: 32_768,
    image: { perTool: [{ perImageMicroUsdc: 40_000, images: 2 }] },
    carriesTools: () => true,
    ...over,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  sessionMock.mockReturnValue({ payerAddress: 'PAYER', signer: {} })
  balancesMock.mockResolvedValue({
    algoMicroalgos: 0n,
    usdcOptedIn: true,
    usdcBaseUnits: 5_000_000n,
  })
  globalsMock.mockResolvedValue({ protocolFeeBps: 250 })
  zsSessionMock.mockReturnValue({ address: 'PAYER', solana: { address: 'SOLPAYER' } })
  solanaBalancesMock.mockResolvedValue({
    lamports: 0n,
    usdcAccount: true,
    usdcBaseUnits: 5_000_000n,
  })
  programConfigMock.mockResolvedValue({ feeBps: 1000 })
})

describe('the spend probe', () => {
  it('reads spendable as the post-reserve check does', async () => {
    expect(await spend().spendable()).toBe(deriveSpendableMicroUsdc(5_000_000n, 0.2))
    expect(balancesMock).toHaveBeenCalledWith('PAYER')
  })

  it('is unreadable, not zero, with no session or a failed read', async () => {
    sessionMock.mockReturnValue(null)
    expect(await spend().spendable()).toBeNull()
    sessionMock.mockReturnValue({ payerAddress: 'PAYER', signer: {} })
    balancesMock.mockRejectedValue(new Error('algod down'))
    expect(await spend().spendable()).toBeNull()
  })

  describe('on the Solana rail', () => {
    beforeEach(async () => {
      vi.stubEnv('VITE_ZS_SOLANA', '1')
      vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
      const { setRail } = await import('../rail/rail.ts')
      setRail('solana', null)
      return () => {
        localStorage.clear()
        vi.unstubAllEnvs()
      }
    })

    // The context's address is the Algorand account, whose balance says
    // nothing about the Solana wallet the turn pays from.
    it('reads the Solana account’s USDC, all of it spendable', async () => {
      expect(await spend().spendable()).toBe(5_000_000n)
      expect(solanaBalancesMock).toHaveBeenCalledWith('SOLPAYER')
      expect(balancesMock).not.toHaveBeenCalled()
    })

    it('prices a round at the program’s fee', async () => {
      const s = spend({ carriesTools: () => false })
      await s.spendable()
      expect(s.inputMicroUsdcPerToken(10_000)).toBeCloseTo(3 * 1.1)
      expect(globalsMock).not.toHaveBeenCalled()
    })

    it('is unreadable with no Solana account or a failed read', async () => {
      zsSessionMock.mockReturnValue({ address: 'PAYER' })
      expect(await spend().spendable()).toBeNull()
      zsSessionMock.mockReturnValue(null)
      expect(await spend().spendable()).toBeNull()
      zsSessionMock.mockReturnValue({ address: 'PAYER', solana: { address: 'SOLPAYER' } })
      solanaBalancesMock.mockRejectedValue(new Error('rpc down'))
      expect(await spend().spendable()).toBeNull()
      expect(balancesMock).not.toHaveBeenCalled()
    })
  })

  it('prices a round as the composer estimate does: fee, images and tool headroom included', async () => {
    const s = spend()
    await s.spendable()
    expect(s.roundCost(50_000)).toBe(
      estimateMaxSpendMicroUsdc({
        inputTokens: 50_000,
        maxOutputTokens: 32_768,
        contextWindow: 1_000_000,
        carriesTools: true,
        maxToolIterations: 5,
        toolHeadroomPerIteration: 1_000,
        inputUsdPer1m: 3,
        outputUsdPer1m: 15,
        longContextThresholdTokens: 200_000,
        longContextInputUsdPer1m: 6,
        longContextOutputUsdPer1m: 22.5,
        protocolFeeBps: 250,
        image: { perTool: [{ perImageMicroUsdc: 40_000, images: 2 }] },
      }),
    )
    // Rounds without operator built-ins take no tool headroom.
    const bare = spend({ carriesTools: () => false })
    await bare.spendable()
    expect(bare.roundCost(50_000)).toBeLessThan(s.roundCost(50_000))
  })

  it('bills an input token at the tier the node would pick, fee included', async () => {
    const s = spend({ carriesTools: () => false })
    await s.spendable()
    expect(s.inputMicroUsdcPerToken(10_000)).toBeCloseTo(3 * 1.025)
    expect(s.inputMicroUsdcPerToken(200_000)).toBeCloseTo(6 * 1.025)
    // The node tiers on the sized reserve: tool headroom can cross the line.
    const withTools = spend({ carriesTools: () => true })
    await withTools.spendable()
    expect(withTools.inputMicroUsdcPerToken(197_000)).toBeCloseTo(6 * 1.025)
  })

  // The headroom the tiering sizes with is the node's own, and a 0 reads as
  // the default 4000 a round, as the SDK's reserve reads it.
  it('tiers on the node’s advertised tool headroom, reading 0 as the default', async () => {
    // 190_000 + 5 × 1000 stays under the line; at 5 × 4000 it would cross.
    const own = spend()
    await own.spendable()
    expect(own.inputMicroUsdcPerToken(190_000)).toBeCloseTo(3 * 1.025)
    // 185_000 + 5 × 4000 crosses; with 0 headroom it wouldn't.
    const zero = spend({ modelInfo: { ...MODEL, toolHeadroomPerIteration: 0 } })
    await zero.spendable()
    expect(zero.inputMicroUsdcPerToken(185_000)).toBeCloseTo(6 * 1.025)
  })

  it('caps a round’s input at the window, as the node does', async () => {
    const small = spend({ contextWindow: 64_000, carriesTools: () => false })
    const open = spend({ contextWindow: null, carriesTools: () => false })
    await small.spendable()
    await open.spendable()
    expect(small.roundCost(60_000)).toBeLessThan(open.roundCost(60_000))
  })

  it('an unpriced model adds nothing to the spend cap', () => {
    const s = spend({ modelInfo: { ...MODEL, inputUsdPer1m: 0 } })
    expect(s.inputMicroUsdcPerToken(10_000)).toBe(0)
    expect(spend({ modelInfo: null }).inputMicroUsdcPerToken(10_000)).toBe(0)
  })
})
