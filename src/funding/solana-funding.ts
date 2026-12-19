/**
 * What the Solana funding panel shows: the payer's USDC and SOL, its ticket
 * rent pool, and the SDK's verdict on each.
 *
 * The verdicts are the SDK's own (`solanaDoctorChecks`, the rules `zs-proxy
 * doctor` prints), so the panel warns about SOL exactly when the wallet would
 * fail to fund a ticket. The SDK exports the rules but not its reader of the
 * cluster (`rpcDoctorChain`, `gatherSolanaDoctorReadings`), so the readings
 * are gathered here as those gather them. Each read that fails carries its
 * own error and leaves its values zero, and the split between the reads is
 * what the verdicts turn on: the rent quotes belong to the program read, the
 * pool account only to the pool's, and the token account is read whenever
 * the program read succeeded.
 */

import {
  type DoctorCheck,
  type Network as ZsNetwork,
  type SolanaDoctorReadings,
  solanaDoctorChecks,
} from '@txnlab/zerosignal'
import {
  Deployment,
  RENT_POOL_SIZE,
  TICKET_SIZE,
  decodeRentPool,
} from '@txnlab/zs-proto/solana/zsescrow'

import { solanaNetwork } from '../rail/rail.ts'
import {
  type SolanaReader,
  readSolanaProgramConfig,
  solanaReadConfig,
  solanaReader,
} from '../rail/solana-reader.ts'
import { SOLANA_READ_TIMEOUT_MS, readSolanaTokenAccount } from './solana-balances.ts'

/** The checks the panel reads, by the SDK's ids. */
export type SolanaFundingCheckId = 'rpc' | 'program' | 'sol' | 'usdc_account' | 'rent_pool'

export interface SolanaFunding {
  readings: SolanaDoctorReadings
  checks: Partial<Record<SolanaFundingCheckId, DoctorCheck>>
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

export async function readSolanaFunding(
  address: string,
  network: ZsNetwork = solanaNetwork(),
): Promise<SolanaFunding> {
  const { rpc, program } = solanaReader(network)
  const cfg = solanaReadConfig(network)
  const opts = () => ({
    commitment: 'confirmed' as const,
    signal: AbortSignal.timeout(SOLANA_READ_TIMEOUT_MS),
  })
  const r: SolanaDoctorReadings = {
    network: cfg.network.network,
    address,
    slots: BigInt(cfg.concurrentSlots),
    relayRequired: false,
    allowStaging: false,
    blockHeight: 0n,
    genesis: '',
    program,
    configGenesis: '',
    mint: '',
    configPaused: false,
    ticketRent: 0n,
    poolRent: 0n,
    lamports: 0n,
    usdcAccount: false,
    usdcFrozen: false,
    usdcBalance: 0n,
    poolExists: false,
    poolLamports: 0n,
    openTickets: 0n,
    nodes: [],
  }

  try {
    r.blockHeight = await rpc.getBlockHeight(opts())
    r.genesis = await rpc.getGenesisHash({ signal: AbortSignal.timeout(SOLANA_READ_TIMEOUT_MS) })
  } catch (err) {
    // Every other read goes through the same RPC.
    r.rpcErr = message(err)
    return { readings: r, checks: judge(r) }
  }

  const [config, balance, pool] = await Promise.allSettled([
    readProgram(rpc, network),
    rpc.getBalance(address, opts()),
    readPool({ rpc, program }, address),
  ])
  if (config.status === 'fulfilled') {
    r.configGenesis = config.value.config.genesisHash
    r.mint = config.value.config.usdcMint
    r.configPaused = config.value.config.paused
    r.ticketRent = config.value.ticketRent
    r.poolRent = config.value.poolRent
  } else {
    r.configErr = message(config.reason)
  }
  if (balance.status === 'fulfilled') r.lamports = balance.value
  else r.accountErr = message(balance.reason)
  if (pool.status === 'fulfilled') {
    r.poolExists = pool.value.exists
    r.poolLamports = pool.value.lamports
    r.openTickets = pool.value.openTickets
  } else {
    r.poolErr = message(pool.reason)
  }

  if (config.status === 'fulfilled') {
    try {
      const t = await readSolanaTokenAccount(address, r.mint, network)
      r.usdcAccount = t.exists
      r.usdcFrozen = t.frozen
      r.usdcBalance = t.amount
    } catch (err) {
      r.usdcErr = message(err)
    }
  }
  return { readings: r, checks: judge(r) }
}

// The Config is read fresh, not from the page's cached copy, so a pause or an
// unpause shows on the next poll.
async function readProgram(rpc: SolanaReader['rpc'], network: ZsNetwork) {
  const signal = AbortSignal.timeout(SOLANA_READ_TIMEOUT_MS)
  const o = { commitment: 'confirmed', signal } as const
  const config = await readSolanaProgramConfig(network, signal)
  let ticketRent, poolRent
  try {
    ticketRent = await rpc.getMinimumBalanceForRentExemption(TICKET_SIZE, o)
  } catch (err) {
    throw new Error(`ticket rent: ${message(err)}`, { cause: err })
  }
  try {
    poolRent = await rpc.getMinimumBalanceForRentExemption(RENT_POOL_SIZE, o)
  } catch (err) {
    throw new Error(`pool rent: ${message(err)}`, { cause: err })
  }
  return { config, ticketRent, poolRent }
}

async function readPool({ rpc, program }: SolanaReader, address: string) {
  // The pool's address doesn't depend on the mint.
  const acct = await rpc.getAccountInfo(new Deployment(program, '').rentPool(address), {
    commitment: 'confirmed',
    signal: AbortSignal.timeout(SOLANA_READ_TIMEOUT_MS),
  })
  if (acct === null || acct.owner !== program) {
    return { exists: false, lamports: 0n, openTickets: 0n }
  }
  return {
    exists: true,
    lamports: acct.lamports,
    openTickets: decodeRentPool(acct.data).openTickets,
  }
}

function judge(r: SolanaDoctorReadings): SolanaFunding['checks'] {
  const out: SolanaFunding['checks'] = {}
  for (const c of solanaDoctorChecks(r)) {
    if (c.id !== 'operators' && c.id !== 'usdc_balance') out[c.id as SolanaFundingCheckId] = c
  }
  return out
}
