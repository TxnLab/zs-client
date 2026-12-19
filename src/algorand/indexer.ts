/**
 * Indexer client — the read-only counterpart to `./algod.ts` for queries algod
 * physically cannot answer.
 *
 * Algod serves current on-chain state addressed by key (a box, an account, an
 * app), which covers every existing chain read in this app. It cannot
 * *enumerate* accounts by predicate — "which accounts are opted in to app X" has
 * no algod endpoint. That question is the indexer's job, and
 * `./app-optins.ts` is (so far) its only caller.
 *
 * Deliberately a sibling module rather than an `indexerConfig` bolted onto
 * `./algod.ts`: that file documents its network presets as matching
 * zerosignal/go/algod/config.go exactly, and the Go side has no indexer
 * config to match. Keeping the two resolvers separate lets this one carry its
 * own defaults without weakening that parity claim.
 *
 * The network itself is NOT re-resolved from env here — it comes from
 * `resolveAlgodConfig()`, so an indexer can never be pointed at a different
 * chain than the algod the rest of the app reads.
 */

import algosdk from 'algosdk'

import { resolveAlgodConfig, type Network } from './algod.ts'

interface IndexerDefault {
  endpoint: string
  token: string
}

// Nodely's public indexers, the read-only twins of the algod endpoints in
// `./algod.ts`. Localnet is the AlgoKit default indexer port (8980).
const NETWORK_DEFAULTS: Record<Network, IndexerDefault> = {
  localnet: { endpoint: 'http://localhost:8980', token: 'a'.repeat(64) },
  testnet: { endpoint: 'https://testnet-idx.4160.nodely.dev', token: '' },
  mainnet: { endpoint: 'https://mainnet-idx.4160.nodely.dev', token: '' },
}

export interface IndexerConfig {
  network: Network
  endpoint: string
  token: string
}

/**
 * Resolves env-driven indexer configuration. The network comes from
 * `resolveAlgodConfig()` (so `VITE_ALGOD_NETWORK` governs both clients);
 * `VITE_INDEXER_ENDPOINT` / `VITE_INDEXER_TOKEN` override the per-network
 * preset, with trailing slashes trimmed — mirroring `resolveAlgodConfig()`.
 */
export function resolveIndexerConfig(): IndexerConfig {
  const { network } = resolveAlgodConfig()
  const def = NETWORK_DEFAULTS[network]
  const endpointOverride = import.meta.env.VITE_INDEXER_ENDPOINT
  const tokenOverride = import.meta.env.VITE_INDEXER_TOKEN
  return {
    network,
    endpoint: endpointOverride ? endpointOverride.replace(/\/+$/, '') : def.endpoint,
    token: tokenOverride ?? def.token,
  }
}

/**
 * The port to hand algosdk for a given endpoint: whatever the URL already
 * carries, or '' when it carries none.
 *
 * Both halves matter, and each covers a bug the other doesn't:
 *   - algosdk's Indexer constructor defaults `port` to **8080** (Algodv2's
 *     defaults to ''), so omitting it turns
 *     `https://mainnet-idx.4160.nodely.dev` into `…nodely.dev:8080` and every
 *     request dies with ERR_SSL_PROTOCOL_ERROR.
 *   - but it applies the port as `new URL(baseServer).port = String(port)`, so
 *     a hardcoded '' *clears* a port the endpoint already had — breaking
 *     localnet's `http://localhost:8980`.
 * Echoing the endpoint's own port back is the only value that's correct for
 * both. A non-URL endpoint falls through to '' and fails loudly at request
 * time rather than being silently rewritten here.
 */
function portForEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).port
  } catch {
    return ''
  }
}

let cached: { config: IndexerConfig; client: algosdk.Indexer } | undefined

/**
 * Returns the process-wide `algosdk.Indexer`. Constructed lazily on first call
 * from `resolveIndexerConfig()`; cached for the life of the process, like
 * `getAlgorandClient()`.
 */
export function getIndexerClient(): algosdk.Indexer {
  if (!cached) {
    const config = resolveIndexerConfig()
    cached = {
      config,
      // The explicit port is load-bearing — see portForEndpoint.
      client: new algosdk.Indexer(config.token, config.endpoint, portForEndpoint(config.endpoint)),
    }
  }
  return cached.client
}

/**
 * Test-only: drop the cached client so the next getIndexerClient() call
 * re-resolves from env.
 */
export function __resetIndexerClientForTests(): void {
  cached = undefined
}

/** Test-only: read the resolved config without forcing client construction. */
export function __getResolvedIndexerConfigForTests(): IndexerConfig | undefined {
  return cached?.config
}
