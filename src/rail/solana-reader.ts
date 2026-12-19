/**
 * Read-only access to the Solana rail's cluster, for what reads it outside a
 * Client: discovery, which runs before any passkey unlocks, and the payer's
 * balance and the program's Config, which the app reads between turns.
 */

import {
  type Config,
  type Network as ZsNetwork,
  type SolanaSigner,
  readSolanaConfig,
  resolveConfig,
  solanaRpc,
} from '@txnlab/zerosignal'
import { Deployment, type Config as ProgramConfig } from '@txnlab/zs-proto/solana/zsescrow'

import { solanaNetwork } from './rail.ts'

// The SDK builds a Solana RPC client only from a resolved Config, which needs a
// signer. Nothing here signs.
const READ_ONLY_SOLANA_SIGNER: SolanaSigner = {
  address: '11111111111111111111111111111111',
  signBytes: () => Promise.reject(new Error('a read-only Solana client does not sign')),
  signTransactionMessage: () =>
    Promise.reject(new Error('a read-only Solana client does not sign')),
}

/** A resolved Config for network that reads and never signs. */
export function solanaReadConfig(network: ZsNetwork, logger?: Config['logger']) {
  return resolveConfig({
    network,
    solanaSigner: READ_ONLY_SOLANA_SIGNER,
    ...(logger !== undefined && { logger }),
  })
}

export interface SolanaReader {
  rpc: ReturnType<typeof solanaRpc>
  program: string
}

let reader: { key: string; reader: SolanaReader } | undefined

/** The RPC client and program id for network, one per network for the tab. */
export function solanaReader(network: ZsNetwork = solanaNetwork()): SolanaReader {
  const key = JSON.stringify(network)
  if (reader?.key !== key) {
    const cfg = solanaReadConfig(network)
    reader = { key, reader: { rpc: solanaRpc(cfg), program: cfg.network.program } }
  }
  return reader.reader
}

/** The program's Config account as it is now, for what has to see a pause. */
export function readSolanaProgramConfig(
  network: ZsNetwork = solanaNetwork(),
  signal?: AbortSignal,
): Promise<ProgramConfig> {
  const { rpc, program } = solanaReader(network)
  return readSolanaConfig(rpc, new Deployment(program, ''), signal)
}

const programConfigs = new Map<string, Promise<ProgramConfig>>()

/**
 * The program's Config account, read once per network for the page, as the
 * Algorand app's globals are (resolveEscrowGlobals): the USDC mint never
 * moves, and a fee changed since only errs an estimate, which the open's own
 * check bounds. A pause doesn't reach this copy; the funding panel reads its
 * own. A failed read is dropped, so the next caller reads again.
 */
export function solanaProgramConfig(network: ZsNetwork = solanaNetwork()): Promise<ProgramConfig> {
  const key = JSON.stringify(network)
  let p = programConfigs.get(key)
  if (p === undefined) {
    p = readSolanaProgramConfig(network)
    programConfigs.set(key, p)
    p.catch(() => {
      if (programConfigs.get(key) === p) programConfigs.delete(key)
    })
  }
  return p
}

/** Forgets the cached reader and Config reads. */
export function __resetSolanaReaderForTests(): void {
  reader = undefined
  programConfigs.clear()
}
