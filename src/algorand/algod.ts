/**
 * AlgorandClient wrapper for the app's own chain calls: balance and opt-in
 * reads, box reads, funding, typed-client app calls. A paid turn's open and
 * settle groups are not among them: the SDK hands those to the serving node
 * (proto 9.12+) or submits them through the algod it is given. The
 * underlying `algosdk.Algodv2` is still reachable via
 * `getAlgorandClient().client.algod` for surfaces that haven't been lifted
 * to the typed client.
 *
 * Network defaults match zerosignal/go/algod/config.go exactly so the
 * frontend cannot drift from backend on what "testnet" or "mainnet"
 * points at.
 */

import { AlgorandClient } from '@algorandfoundation/algokit-utils'
import type { AlgoConfig } from '@algorandfoundation/algokit-utils/types/network-client'
import type { Network as ZsNetwork } from '@txnlab/zerosignal'
import { Algodv2 } from 'algosdk'
import type algosdk from 'algosdk'

import {
  ALGOD_CONFIG_CHANGE_EVENT,
  getAlgodEndpointOverride,
  getAlgodTokenOverride,
  isAlgodOverrideStorageEvent,
} from './algod-endpoint-pref.ts'
import { resolveNetwork, type Network } from './network.ts'

export type { Network }

interface NetworkDefault {
  endpoint: string
  token: string
}

const NETWORK_DEFAULTS: Record<Network, NetworkDefault> = {
  localnet: { endpoint: 'http://localhost:4001', token: 'a'.repeat(64) },
  testnet: { endpoint: 'https://testnet-api.4160.nodely.dev', token: '' },
  mainnet: { endpoint: 'https://mainnet-api.4160.nodely.dev', token: '' },
}

export interface AlgodConfig {
  network: Network
  endpoint: string
  token: string
}

/**
 * The algod endpoint BEFORE the runtime user override — the "default" the
 * Settings → IP Privacy field displays as its placeholder. Precedence
 * (low → high): network preset → `VITE_ALGOD_ENDPOINT` (legacy) →
 * `VITE_ZS_ALGOD_ENDPOINT` (the ZS-namespaced default). Trailing slashes are
 * stripped so it composes with algosdk's path joins.
 */
export function defaultAlgodEndpoint(): string {
  return defaultAlgodEndpointForNetwork(resolveNetwork())
}

function defaultAlgodEndpointForNetwork(network: Network): string {
  const raw = import.meta.env.VITE_ZS_ALGOD_ENDPOINT || import.meta.env.VITE_ALGOD_ENDPOINT
  return raw ? raw.replace(/\/+$/, '') : NETWORK_DEFAULTS[network].endpoint
}

/**
 * Resolves env-driven configuration. Endpoint precedence (low → high):
 *   network preset → `VITE_ALGOD_ENDPOINT` (legacy) → `VITE_ZS_ALGOD_ENDPOINT`
 *   → runtime user override (Settings → IP Privacy, `algod-endpoint-pref.ts`).
 * The runtime override lets a user point the client at their own algod node —
 * with the API token that node requires — so the node runner can't tie their IP
 * to on-chain queries.
 *
 * The token FOLLOWS the endpoint rather than resolving independently. On the
 * deployment's own endpoint the precedence is the familiar one (network preset
 * → `VITE_ALGOD_TOKEN` → runtime user override), but a user-chosen endpoint
 * gets only a user-chosen token. Otherwise a deployment configured against a
 * private node (the `VITE_ALGOD_ENDPOINT` + `VITE_ALGOD_TOKEN` pair documented
 * in `.env.example`) would send that node's credential to whatever host the
 * user typed into a settings field that never mentions tokens — the token is
 * the deployment's, not theirs, and it would leave on every request.
 *
 * Defaults to testnet.
 */
export function resolveAlgodConfig(): AlgodConfig {
  const network = resolveNetwork()
  const endpointOverride = getAlgodEndpointOverride()
  const tokenOverride = getAlgodTokenOverride()
  return {
    network,
    endpoint: endpointOverride ?? defaultAlgodEndpointForNetwork(network),
    token: endpointOverride
      ? (tokenOverride ?? '')
      : (tokenOverride ?? import.meta.env.VITE_ALGOD_TOKEN ?? NETWORK_DEFAULTS[network].token),
  }
}

/**
 * The SDK Network for these chain settings and escrow app. The Client pays on
 * it and discovery saves its catalog under its deployment, so both build it
 * here: two copies that drifted would file the catalog and the ticket journal
 * under different deployments.
 */
export function zsNetwork(a: AlgodConfig, escrowAppId: bigint): ZsNetwork {
  return {
    network: a.network,
    algodEndpoint: a.endpoint,
    algodToken: a.token,
    escrowAppId,
  }
}

/**
 * Builds a Lora block-explorer URL for a transaction on the resolved
 * network. Lora's URL path segment matches the `Network` type values 1:1
 * (`mainnet` / `testnet` / `localnet`), so the resolved network drops in
 * directly. Single source of truth for explorer links — keep all call sites
 * routed through here so testnet/mainnet links can't drift.
 */
export function explorerTxUrl(txid: string): string {
  return `https://lora.algokit.io/${resolveAlgodConfig().network}/transaction/${txid}`
}

function toAlgoConfig(cfg: AlgodConfig): AlgoConfig {
  return {
    algodConfig: {
      server: cfg.endpoint,
      token: cfg.token,
    },
  }
}

let cached: { config: AlgodConfig; client: AlgorandClient } | undefined

/**
 * Registered payer signers, held HERE rather than only on the client instance.
 * The client is rebuilt whenever the user changes their algod endpoint or
 * token, and a rebuilt `AlgorandClient` starts with an empty `AccountManager` —
 * so a registry that lives on the instance would leave every call site between
 * the rebuild and the next re-registration throwing "No signer found". Keeping
 * the mapping module-level and re-applying it at construction closes that
 * window: the signer is present on the new client before it is ever returned.
 */
const signers = new Map<string, algosdk.TransactionSigner>()

/**
 * Register (or replace) the signer for `address` so escrow-side call sites can
 * resolve it from the runtime mapping instead of rebuilding it per call.
 * Survives an endpoint/token change. De-registration is a replacement with a
 * throw-on-call stub — algokit 9.2.0 has no removal API, and a locked session
 * must fail loudly at signing time rather than silently sign.
 */
export function registerAlgodSigner(address: string, signer: algosdk.TransactionSigner): void {
  signers.set(address, signer)
  cached?.client.setSigner(address, signer)
}

/**
 * Returns the process-wide `AlgorandClient`. Constructed lazily on first
 * call from resolveAlgodConfig(); cached until the resolved config changes.
 *
 * `AlgorandClient` is the algokit-utils entry point used by the typed
 * `ZeroSignalEscrowClient` for app calls and resource auto-population via
 * `populateAppCallResources`. Surfaces that still need raw algod (box
 * reads, raw txn submit) reach for `.client.algod`.
 */
export function getAlgorandClient(): AlgorandClient {
  if (!cached) {
    const config = resolveAlgodConfig()
    const client = AlgorandClient.fromConfig(toAlgoConfig(config))
    for (const [address, signer] of signers) client.setSigner(address, signer)
    cached = { config, client }
  }
  return cached.client
}

/**
 * Returns the underlying `algosdk.Algodv2` from the cached `AlgorandClient`.
 *
 * Reserved for surfaces that genuinely need the raw algod (e.g.
 * account/balance reads and submission in `auth/sign-submit.ts`). Prefer the typed-client /
 * `AlgorandClient` surfaces when they fit; reach for raw algod only when
 * they don't.
 */
export function getAlgodClient(): algosdk.Algodv2 {
  return getAlgorandClient().client.algod
}

/**
 * An algod for the same setting as getAlgodClient(), that sends each request
 * once. getAlgodClient()'s client resends a POST on a 408, 413, 429 or 5xx, so
 * the answer it reports for a submit can be a resend's: a refusal of the
 * resend, while the first attempt reached a node and may still land. A caller
 * that reads "refused" as "nothing moved" submits through this instead.
 * Built fresh each call, so it follows the setting as it is now.
 */
export function getAlgodClientNoRetry(): algosdk.Algodv2 {
  const { endpoint, token } = resolveAlgodConfig()
  return new Algodv2(token, endpoint)
}

/**
 * Drop the cached client so the next getAlgorandClient()/getAlgodClient() call
 * re-resolves from config. Registered signers survive — they are keyed by
 * address, not by client instance. Also used by Vitest setup to isolate
 * per-suite env.
 */
export function resetAlgodClient(): void {
  cached = undefined
}

// Cache invalidation belongs with the cache. `algod-endpoint-pref.ts` persists
// the user's endpoint/token override and announces it; this module decides what
// that means, so the change lands regardless of which components happen to be
// mounted (and the import edge stays one-way — see that file's header). The
// custom event covers writes in this tab; `storage` covers writes and clears in
// another tab, where this JavaScript realm must drop its own cache.
if (typeof window !== 'undefined') {
  window.addEventListener(ALGOD_CONFIG_CHANGE_EVENT, () => resetAlgodClient())
  window.addEventListener('storage', (event) => {
    if (isAlgodOverrideStorageEvent(event)) resetAlgodClient()
  })
}

/** Test-only: read the resolved config without forcing client construction. */
export function __getResolvedConfigForTests(): AlgodConfig | undefined {
  return cached?.config
}
