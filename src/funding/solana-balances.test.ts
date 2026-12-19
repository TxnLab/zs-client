import { resolveNetwork, solanaDevnet } from '@txnlab/zerosignal'
import { TOKEN_PROGRAM_ID, publicKeyBytes } from '@txnlab/zs-proto/solana'
import { Addresses, TOKEN_FROZEN, TOKEN_INITIALIZED } from '@txnlab/zs-proto/solana/zsescrow'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readSolanaBalances } from './solana-balances.ts'

const PROGRAM = resolveNetwork(solanaDevnet()).program
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'
const PAYER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'

const accounts = new Map<string, { owner: string; data: Uint8Array; lamports: bigint } | null>()
const rpc = {
  getAccountInfo: vi.fn(async (key: string) => accounts.get(key) ?? null),
}
const readerNetworks: unknown[] = []

vi.mock('../rail/solana-reader.ts', () => ({
  solanaReader: (network: unknown) => {
    readerNetworks.push(network)
    return { rpc, program: PROGRAM }
  },
  solanaProgramConfig: async () => ({ usdcMint: MINT }),
}))

// An SPL token account's 165 bytes: mint, owner, amount, delegate, state,
// is_native, delegated_amount, close_authority.
function tokenAccountData(amount: bigint, state: number): Uint8Array {
  const b = new Uint8Array(165)
  b.set(publicKeyBytes(MINT), 0)
  b.set(publicKeyBytes(PAYER), 32)
  new DataView(b.buffer).setBigUint64(64, amount, true)
  b[108] = state
  return b
}

const tokenAccount = () => new Addresses(PROGRAM, MINT).tokenAccount(PAYER)

beforeEach(() => {
  accounts.clear()
  vi.clearAllMocks()
})

describe('readSolanaBalances', () => {
  it('reads the USDC in the payer’s token account under the program’s mint', async () => {
    accounts.set(tokenAccount(), {
      owner: TOKEN_PROGRAM_ID,
      data: tokenAccountData(7_500_000n, TOKEN_INITIALIZED),
      lamports: 2_039_280n,
    })
    const network = solanaDevnet()
    expect(await readSolanaBalances(PAYER, network)).toEqual({
      usdcAccount: true,
      usdcBaseUnits: 7_500_000n,
    })
    expect(readerNetworks.at(-1)).toBe(network)
    expect(rpc.getAccountInfo).toHaveBeenCalledWith(tokenAccount(), {
      commitment: 'confirmed',
      signal: expect.any(AbortSignal),
    })
  })

  it('reads no token account as none, holding nothing', async () => {
    expect(await readSolanaBalances(PAYER)).toEqual({ usdcAccount: false, usdcBaseUnits: 0n })
  })

  it('counts nothing in a frozen token account', async () => {
    accounts.set(tokenAccount(), {
      owner: TOKEN_PROGRAM_ID,
      data: tokenAccountData(7_500_000n, TOKEN_FROZEN),
      lamports: 2_039_280n,
    })
    expect(await readSolanaBalances(PAYER)).toMatchObject({
      usdcAccount: true,
      usdcBaseUnits: 0n,
    })
  })

  it('refuses an account at the token address the token program doesn’t own', async () => {
    accounts.set(tokenAccount(), {
      owner: PAYER,
      data: tokenAccountData(7_500_000n, TOKEN_INITIALIZED),
      lamports: 1n,
    })
    await expect(readSolanaBalances(PAYER)).rejects.toThrow(/not a token account/)
  })
})
