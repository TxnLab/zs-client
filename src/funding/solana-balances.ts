/**
 * The Solana payer's USDC: its associated token account under the program's
 * mint, the account the SDK's Solana wallet pays turns from.
 */

import type { Network as ZsNetwork } from '@txnlab/zerosignal'
import { TOKEN_PROGRAM_ID } from '@txnlab/zs-proto/solana'
import { Addresses, TOKEN_FROZEN, decodeTokenAccount } from '@txnlab/zs-proto/solana/zsescrow'

import { solanaNetwork } from '../rail/rail.ts'
import { solanaProgramConfig, solanaReader } from '../rail/solana-reader.ts'

export interface SolanaBalances {
  /** The USDC token account exists, which a paid turn needs before it opens. */
  usdcAccount: boolean
  /** USDC the account can pay with, in base units. */
  usdcBaseUnits: bigint
}

export interface SolanaTokenAccount {
  exists: boolean
  frozen: boolean
  amount: bigint
}

// Each turn waits on this read before it sends (the spend guard's refresh),
// and the SDK's RPC client retries a rate-limited read for over a minute. A
// read cut short leaves the balance unknown, which lets the turn through.
export const SOLANA_READ_TIMEOUT_MS = 10_000

/** The payer's USDC token account under mint, as the token program holds it. */
export async function readSolanaTokenAccount(
  address: string,
  mint: string,
  network: ZsNetwork = solanaNetwork(),
): Promise<SolanaTokenAccount> {
  const { rpc, program } = solanaReader(network)
  const tokenAccount = new Addresses(program, mint).tokenAccount(address)
  const account = await rpc.getAccountInfo(tokenAccount, {
    commitment: 'confirmed',
    signal: AbortSignal.timeout(SOLANA_READ_TIMEOUT_MS),
  })
  if (account === null) return { exists: false, frozen: false, amount: 0n }
  if (account.owner !== TOKEN_PROGRAM_ID) {
    throw new Error(`${tokenAccount} is not a token account`)
  }
  const token = decodeTokenAccount(account.data)
  return { exists: true, frozen: token.state === TOKEN_FROZEN, amount: token.amount }
}

export async function readSolanaBalances(
  address: string,
  network: ZsNetwork = solanaNetwork(),
): Promise<SolanaBalances> {
  const { usdcMint } = await solanaProgramConfig(network)
  const t = await readSolanaTokenAccount(address, usdcMint, network)
  // A frozen account can't pay, so none of what it holds is spendable.
  return { usdcAccount: t.exists, usdcBaseUnits: t.frozen ? 0n : t.amount }
}
