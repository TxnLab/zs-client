import { TOKEN_PROGRAM_ID, publicKeyBytes } from '@txnlab/zs-proto/solana'
import { Addresses, Deployment, TOKEN_INITIALIZED } from '@txnlab/zs-proto/solana/zsescrow'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fundingNotice } from '../chat/solana-funds-modal'
import { readSolanaFunding } from './solana-funding'

const PROGRAM = '2sXCgAPUVAFvmDhXG1pLGA6mjnWpqR521MZTfMnyc9h1'
const MINT = 'HKNGJUohn4zfSUbgD2HAiBKASxjMFVegnfrC49vSEYRM'
const PAYER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
const GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
const TICKET_RENT = 2_000_000n
const POOL_RENT = 1_000_000n

const state = vi.hoisted(() => ({
  down: false,
  poolDown: false,
  poolForeign: false,
  balanceDown: false,
  configDown: false,
  lamports: 0n,
  usdc: null as bigint | null,
  paused: false,
  configGenesis: '',
}))

function tokenAccountData(amount: bigint): Uint8Array {
  const b = new Uint8Array(165)
  b.set(publicKeyBytes(MINT), 0)
  b.set(publicKeyBytes(PAYER), 32)
  new DataView(b.buffer).setBigUint64(64, amount, true)
  b[108] = TOKEN_INITIALIZED
  return b
}

// A cluster the SDK's own rent-pool reader reads through: no pool yet, so
// the readings are the ones a fresh payer gets.
const rpc = {
  getBlockHeight: vi.fn(async () => {
    if (state.down) throw new Error('rpc down')
    return 100n
  }),
  getGenesisHash: vi.fn(async () => GENESIS),
  getBalance: vi.fn(async () => {
    if (state.balanceDown) throw new Error('balance timed out')
    return state.lamports
  }),
  getMinimumBalanceForRentExemption: vi.fn(async (size: number) =>
    size > 100 ? TICKET_RENT : POOL_RENT,
  ),
  getAccountInfo: vi.fn(async (key: string) => {
    if (key === new Deployment(PROGRAM, '').rentPool(PAYER)) {
      if (state.poolDown) throw new Error('pool timed out')
      // SOL sent straight to the pool's address, before the program made it.
      if (state.poolForeign) {
        return { owner: '11111111111111111111111111111111', data: new Uint8Array(), lamports: 5n }
      }
    }
    if (key === new Addresses(PROGRAM, MINT).tokenAccount(PAYER) && state.usdc !== null) {
      return { owner: TOKEN_PROGRAM_ID, data: tokenAccountData(state.usdc), lamports: 1n }
    }
    return null
  }),
}

vi.mock('../rail/solana-reader.ts', () => ({
  solanaReader: () => ({ rpc, program: PROGRAM }),
  solanaReadConfig: () => ({ network: { network: 'devnet' }, concurrentSlots: 10 }),
  // Uncached in this fake; only the uncached read is offered, so a reading
  // taken from the page's cached Config would fail here.
  readSolanaProgramConfig: async () => {
    if (state.configDown) throw new Error('read config: timed out')
    return { genesisHash: state.configGenesis, usdcMint: MINT, paused: state.paused }
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(state, {
    down: false,
    poolDown: false,
    poolForeign: false,
    balanceDown: false,
    configDown: false,
    lamports: 0n,
    usdc: null,
    paused: false,
    configGenesis: GENESIS,
  })
})

describe('readSolanaFunding', () => {
  it('reads a funded payer with no rent pool yet as ready: its first request funds the pool', async () => {
    state.lamports = 100_000_000n
    state.usdc = 5_000_000n
    const f = await readSolanaFunding(PAYER)
    expect(f.readings).toMatchObject({
      network: 'devnet',
      slots: 10n,
      lamports: 100_000_000n,
      mint: MINT,
      usdcAccount: true,
      usdcBalance: 5_000_000n,
      poolExists: false,
      ticketRent: TICKET_RENT,
      poolRent: POOL_RENT,
    })
    expect(f.checks.sol?.status).toBe('pass')
    expect(f.checks.usdc_account?.status).toBe('pass')
    expect(f.checks.rent_pool?.status).toBe('warn')
    expect(fundingNotice(f)).toBeNull()
  })

  it('asks for SOL when there is no pool and no SOL to start one', async () => {
    state.usdc = 5_000_000n
    const f = await readSolanaFunding(PAYER)
    expect(f.checks.rent_pool?.status).toBe('fail')
    expect(fundingNotice(f)).toMatch(/^Add SOL/)
  })

  it('says the first USDC sent creates the token account', async () => {
    state.lamports = 100_000_000n
    const f = await readSolanaFunding(PAYER)
    expect(f.checks.usdc_account?.status).toBe('fail')
    expect(fundingNotice(f)).toMatch(/^No USDC account yet/)
  })

  it('names a paused program, and drops the notice once it is unpaused', async () => {
    state.lamports = 100_000_000n
    state.usdc = 5_000_000n
    state.paused = true
    expect(fundingNotice(await readSolanaFunding(PAYER))).toMatch(/paused/)
    state.paused = false
    expect(fundingNotice(await readSolanaFunding(PAYER))).toBeNull()
  })

  it('keeps a failed pool read to the pool: the program and the USDC account still read', async () => {
    state.lamports = 100_000_000n
    state.usdc = 5_000_000n
    state.poolDown = true
    const f = await readSolanaFunding(PAYER)
    expect(f.readings.configErr).toBeUndefined()
    expect(f.readings.poolErr).toMatch(/pool timed out/)
    expect(f.readings.usdcBalance).toBe(5_000_000n)
    expect(f.checks.program?.status).toBe('pass')
    expect(f.checks.usdc_account?.status).toBe('pass')
    expect(f.checks.rent_pool?.status).toBe('fail')
    expect(fundingNotice(f)).toMatch(/^Can’t read your payment slots/)
  })

  it('reads no token account when the program read failed: there is no mint to read it under', async () => {
    state.lamports = 100_000_000n
    state.usdc = 5_000_000n
    state.configDown = true
    const f = await readSolanaFunding(PAYER)
    expect(f.readings.configErr).toMatch(/timed out/)
    const tokenAccount = new Addresses(PROGRAM, MINT).tokenAccount(PAYER)
    expect(rpc.getAccountInfo.mock.calls.map(([k]) => k)).not.toContain(tokenAccount)
    expect(f.readings.usdcErr).toBeUndefined()
    expect(f.readings.usdcAccount).toBe(false)
  })

  it('reads an account at the pool’s address that the program doesn’t own as no pool', async () => {
    state.lamports = 100_000_000n
    state.usdc = 5_000_000n
    state.poolForeign = true
    const f = await readSolanaFunding(PAYER)
    expect(f.readings.poolErr).toBeUndefined()
    expect(f.readings.poolExists).toBe(false)
    expect(f.checks.rent_pool?.status).toBe('warn')
  })

  it('says when the RPC serves another cluster than the program', async () => {
    state.lamports = 100_000_000n
    state.usdc = 5_000_000n
    state.configGenesis = 'OtherGenesis1111111111111111111111111111111'
    const f = await readSolanaFunding(PAYER)
    expect(f.checks.program?.status).toBe('fail')
    expect(fundingNotice(f)).toMatch(/serves another cluster/)
  })

  it('says when the SOL balance can’t be read', async () => {
    state.usdc = 5_000_000n
    state.balanceDown = true
    const f = await readSolanaFunding(PAYER)
    expect(f.checks.sol?.status).toBe('fail')
    expect(fundingNotice(f)).toMatch(/^Can’t read your SOL balance/)
  })

  it('stops at an RPC it can’t reach', async () => {
    state.down = true
    const f = await readSolanaFunding(PAYER)
    expect(f.readings.rpcErr).toBe('rpc down')
    expect(rpc.getBalance).not.toHaveBeenCalled()
    expect(fundingNotice(f)).toMatch(/^Can’t reach Solana/)
  })
})
