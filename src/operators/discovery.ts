/**
 * The tab's operator discovery: the SDK's DiscoveryRegistry over a
 * ChainOperatorSource, built from this app's settings. The catalog the picker
 * renders reads its snapshots, and every SDK Client takes it as
 * Config.registry, so the picker and dispatch see one fleet.
 *
 * One per tab, like the routing stores its probes record to (zs-stores.ts),
 * built at first use, outside React and before login. A change to what it was
 * built from (the algod endpoint or token, the escrow app, the privacy or
 * staging toggle) stops it and builds the next, which boots from the catalog
 * saved for its deployment: the same one, unless the network or the escrow app
 * changed.
 *
 * The cadence is a browser's: a cycle every minute, every node probed while the
 * fleet fits the budget, and each cycle published to the picker at its end.
 */

import {
  ChainOperatorSource,
  DiscoveryRegistry,
  type Network as ZsNetwork,
  type RegistryProvider,
  type RegistrySnapshot,
  SolanaChainReader,
  catalogStorageKey,
  resolveNetwork,
  retryingAlgod,
  solanaRpc,
} from '@txnlab/zerosignal'
import type { Verifier } from '@txnlab/zerosignal/tee'
import { algorandDeploymentId } from '@txnlab/zs-proto/ticket'

import { type Network, resolveAlgodConfig, zsNetwork } from '../algorand/algod.ts'
import {
  ALGOD_CONFIG_CHANGE_EVENT,
  isAlgodOverrideStorageEvent,
} from '../algorand/algod-endpoint-pref.ts'
import { resolveEscrowAppId } from '../algorand/escrow-app-id.ts'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential.ts'
import { storageEventMatches } from '../auth/keyed-localstorage.ts'
import {
  RAIL_CHANGE_EVENT,
  type Rail,
  getRail,
  isRailStorageEvent,
  solanaNetwork,
} from '../rail/rail.ts'
import { solanaReadConfig } from '../rail/solana-reader.ts'
import { zsLogger } from '../stream/zs-logger.ts'
import { discoveryStorage } from './discovery-storage.ts'
import { isAllowLocalhost } from './host-guard.ts'
import { PRIVACY_CHANGE_EVENT, PRIVACY_STORAGE_KEY, isPrivacyEnabled } from './privacy-config.ts'
import { setTargetReachability } from './relay-reputation.ts'
import {
  ALLOW_STAGING_CHANGE_EVENT,
  ALLOW_STAGING_STORAGE_KEY,
  getAllowStaging,
} from './routing-prefs.ts'
import { zsRoutingStores } from './zs-stores.ts'

/**
 * Config.discovery as this app tunes it; the rest are the SDK's defaults.
 *
 * Every open tab runs its own registry, so each cycle costs every tab a chain
 * read and up to probeBudget details and attestation probes, and each node sees
 * one probe per open tab per minute. The budget also bounds the fleet a cycle
 * covers: a node outside it reads as probing until a cycle first reaches it.
 */
export const DISCOVERY_SETTINGS = {
  refreshInterval: 60_000,
  probeBudget: 64,
  targetTopK: 8,
  // The SDK's default, named so the picker's row verdict (catalog-rows.ts)
  // ages a silent node out on the window the registry routes by.
  maxCarryAge: 90 * 60_000,
} as const

/** What the catalog renders. Replaced, never mutated, so React can compare it. */
export interface DiscoveryState {
  /** The latest published cycle, or undefined before boot seeds one. */
  snapshot: RegistrySnapshot | undefined
  /** Boot has finished, with a fleet or without one. */
  settled: boolean
  /** Why a settled boot has no fleet. */
  error: unknown
}

/** The registry the state is read from, as the catalog and the Client see it. */
export interface DiscoverySource {
  ready: Promise<void>
  snapshot(): RegistrySnapshot | undefined
  subscribe(fn: (snap: RegistrySnapshot) => void): () => void
}

/** Bounds the one chain read behind payerDeployment, which a panel waits on. */
const DEPLOYMENT_READ_TIMEOUT_MS = 10_000

interface Built {
  key: string
  deployment: string
  registry: DiscoveryRegistry
  source: ChainOperatorSource
  readDeploymentId: () => Promise<Uint8Array>
  /** The read in flight or done; cleared when it fails, so the next call retries. */
  deploymentId?: Promise<Uint8Array>
}

const INITIAL: DiscoveryState = Object.freeze({
  snapshot: undefined,
  settled: false,
  error: undefined,
})

let built: Built | undefined
let state: DiscoveryState = INITIAL
const listeners = new Set<() => void>()

/**
 * When this page load last tried each node, keyed by `catalogRowKey`, kept
 * across cycles and rebuilds. The catalog's rows read and record it
 * (`catalogRowsOf`); it lives here so a test reset clears it with the rest.
 */
export const discoveryTriedAt = new Map<string, number>()

function setState(next: DiscoveryState): void {
  state = next
  for (const l of [...listeners]) l()
}

// The verifier and the SDK's attest module load only once a node advertises a
// TEE. A failed load, or a verifier that throws, is our browser's, so it reads
// as a check that could not run, never as the node's refusal. Left to throw,
// the registry would give the node no verdict at all, which the connector gate
// reads as a node that advertises none.
const lazyVerifier: Verifier = {
  async verify(advertised, bundle, node, signal) {
    try {
      const { verifyTeeEvidence } = await import('./tee-verify.ts')
      return await verifyTeeEvidence(advertised, bundle, node, signal)
    } catch (err) {
      if (signal?.aborted) throw err
      const unavailable: Verdict = {
        pass: false,
        failureTag: 'collateral_unreachable',
        verifierId: advertised.mode,
        attestedAt: 0,
      }
      return unavailable
    }
  },
}

type Verdict = Awaited<ReturnType<Verifier['verify']>>

interface Inputs {
  rail: Rail
  network: Network
  endpoint: string
  token: string
  appId: bigint
  /** The Solana rail's Network; undefined on Algorand. */
  solana: ZsNetwork | undefined
  privacy: boolean
  allowStaging: boolean
}

function inputsNow(): Inputs {
  const rail = getRail()
  const prefs = { privacy: isPrivacyEnabled(), allowStaging: getAllowStaging() }
  if (rail === 'solana') {
    return {
      rail,
      network: resolveAlgodConfig().network,
      endpoint: '',
      token: '',
      appId: 0n,
      solana: solanaNetwork(),
      ...prefs,
    }
  }
  const a = resolveAlgodConfig()
  return {
    rail,
    network: a.network,
    endpoint: a.endpoint,
    token: a.token,
    appId: resolveEscrowAppId(),
    solana: undefined,
    ...prefs,
  }
}

function keyOf(i: Inputs): string {
  return JSON.stringify([
    i.rail,
    i.network,
    i.endpoint,
    i.token,
    String(i.appId),
    i.solana ?? null,
    i.privacy,
    i.allowStaging,
  ])
}

function chainOf(
  i: Inputs,
  logger: ReturnType<typeof zsLogger>,
): {
  deployment: ReturnType<typeof resolveNetwork>
  chain:
    { algod: ReturnType<typeof retryingAlgod>; escrowAppId: bigint } | { chain: SolanaChainReader }
  readDeploymentId: () => Promise<Uint8Array>
} {
  if (i.solana !== undefined) {
    // Its own client, not solanaReader's: this one logs to the registry's logger.
    const cfg = solanaReadConfig(i.solana, logger)
    const reader = new SolanaChainReader({
      rpc: solanaRpc(cfg),
      programId: cfg.network.program,
      logger,
    })
    return {
      deployment: cfg.network,
      chain: { chain: reader },
      readDeploymentId: () =>
        reader.readDeployment(AbortSignal.timeout(DEPLOYMENT_READ_TIMEOUT_MS)),
    }
  }
  // The Network zs-client.ts hands the Client, so the catalog is saved under
  // the deployment the Client's journal is, and read from the app it pays.
  const deployment = resolveNetwork(zsNetwork(i, i.appId))
  const { escrowAppId } = deployment
  const algod = retryingAlgod({ endpoint: i.endpoint, token: i.token, logger })
  return {
    deployment,
    chain: { algod, escrowAppId },
    readDeploymentId: async () => {
      const { genesisHash } = await algod.getTransactionParams().do(undefined, {
        signal: AbortSignal.timeout(DEPLOYMENT_READ_TIMEOUT_MS),
      })
      if (genesisHash === undefined) throw new Error('algod returned no genesis hash')
      return algorandDeploymentId(genesisHash, escrowAppId)
    },
  }
}

function build(i: Inputs, key: string): Built {
  const logger = zsLogger()
  const stores = zsRoutingStores()
  const { deployment, chain, readDeploymentId } = chainOf(i, logger)
  const source = new ChainOperatorSource({
    ...chain,
    // Privacy on, a probe goes through a relay or not at all, so shopping
    // the directory never shows a node this browser's IP.
    privacy: i.privacy ? 'relay_required' : 'direct',
    // The SDK's default fetch refuses a private or loopback node. The localnet
    // opt-out lets one through, as it does Config.allowPrivateHosts.
    ...(isAllowLocalhost() && { fetch: globalThis.fetch.bind(globalThis) }),
    teeVerifier: lazyVerifier,
    // The tab's stores, which the Client routes with, so a relay the probes
    // charge is the one dispatch avoids.
    relayReputation: stores.relayReputation,
    relayLatency: stores.relayLatency,
    // Both take it: the source probes no staging node without it, and the
    // registry then keeps them out of the probes it plans. Set on one alone,
    // the toggle would offer staging nodes that never answer.
    allowStaging: i.allowStaging,
    logger,
  })
  const registry = new DiscoveryRegistry({
    source,
    allowStaging: i.allowStaging,
    storage: discoveryStorage(),
    storageKey: catalogStorageKey(deployment),
    // Where an earlier build saved it, read once while the new key is empty.
    // Solana has no earlier name.
    ...(deployment.legacyKey !== '' && {
      legacyStorageKey: catalogStorageKey(deployment.legacyKey),
    }),
    discovery: DISCOVERY_SETTINGS,
    logger,
  })
  return { key, deployment: deployment.key, registry, source, readDeploymentId }
}

function track(b: Built, keepSnapshot: boolean): void {
  setTargetReachability((target) => b.source.recallReachable(target))
  // A rebuild over the same deployment is the same fleet, so the picker keeps
  // what it shows until the new registry's boot replaces it.
  setState(keepSnapshot ? { ...state, error: undefined } : INITIAL)
  b.registry.subscribe((snapshot) => {
    if (built === b) setState({ snapshot, settled: state.settled, error: undefined })
  })
  b.registry.ready.then(
    () => {
      if (built !== b) return
      // A rebuild over the same deployment keeps the last registry's fleet when the
      // new one boots with none, and a fleet on screen is not an empty boot.
      const snapshot = b.registry.snapshot() ?? state.snapshot
      setState({
        snapshot,
        settled: true,
        error:
          snapshot === undefined
            ? new Error(
                'operator discovery found no fleet: the chain read failed and no catalog was saved',
              )
            : undefined,
      })
    },
    (err: unknown) => {
      if (built === b) setState({ ...state, settled: true, error: err })
    },
  )
  b.registry.start()
}

/**
 * The tab's registry for the current settings, built on first use and rebuilt
 * when a setting it was built from has changed.
 */
export function tabDiscovery(): DiscoveryRegistry {
  const i = inputsNow()
  const key = keyOf(i)
  if (built?.key === key) return built.registry
  const prev = built
  built = build(i, key)
  if (prev !== undefined) void prev.registry.stop()
  track(built, prev?.deployment === built.deployment)
  return built.registry
}

/**
 * The deployment id a node's signatures must name, for a details fetch made
 * outside the registry. The source reads its own and doesn't expose it.
 * Undefined with no registry running, and the SDK sends no details request
 * without one. Rejects when the chain read fails, so a caller that caches can
 * tell a failure from an answer; the next call reads again.
 */
export async function payerDeployment(): Promise<Uint8Array | undefined> {
  const b = built
  if (b === undefined) return undefined
  const read = (b.deploymentId ??= b.readDeploymentId())
  try {
    return await read
  } catch (err) {
    if (b.deploymentId === read) b.deploymentId = undefined
    throw err
  }
}

/** The state the catalog renders. Stable between changes. */
export function discoveryState(): DiscoveryState {
  return state
}

/**
 * Subscribes to discovery's state, starting discovery if nothing has yet.
 * React's subscribe, so the build runs in an effect, never during a render.
 */
export function subscribeDiscovery(fn: () => void): () => void {
  listeners.add(fn)
  if (built === undefined && test === undefined) startOrReport()
  return () => {
    listeners.delete(fn)
  }
}

// A build fails on a setting it cannot use (no escrow app id, a malformed algod
// override). From React's subscribe or an event handler a throw would surface
// nowhere useful, so it becomes the catalog's error. A registry already running
// keeps running, since nothing replaced it.
function startOrReport(): void {
  try {
    tabDiscovery()
  } catch (err) {
    setState({ ...state, settled: true, error: err })
  }
}

// After a settings change, only a registry already running is rebuilt: a tab
// that never needed discovery doesn't start it.
function rebuildIfRunning(): void {
  if (built !== undefined) startOrReport()
}

if (typeof window !== 'undefined') {
  window.addEventListener(ALGOD_CONFIG_CHANGE_EVENT, rebuildIfRunning)
  window.addEventListener(PRIVACY_CHANGE_EVENT, rebuildIfRunning)
  window.addEventListener(ALLOW_STAGING_CHANGE_EVENT, rebuildIfRunning)
  // A rail change, or an unlock whose passkey pays on another rail or keeps its
  // own staging setting. The key compare in tabDiscovery makes either a no-op
  // when neither is changed.
  window.addEventListener(RAIL_CHANGE_EVENT, rebuildIfRunning)
  window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, rebuildIfRunning)
  window.addEventListener('storage', (event) => {
    if (
      event.key === null ||
      event.key === PRIVACY_STORAGE_KEY ||
      storageEventMatches(event, ALLOW_STAGING_STORAGE_KEY) ||
      isAlgodOverrideStorageEvent(event) ||
      isRailStorageEvent(event)
    ) {
      rebuildIfRunning()
    }
  })
}

/**
 * The tab's discovery as the SDK Client's Config.registry. Each call reads the
 * registry current when it runs, so a Client outlives a rebuild.
 */
export const discoveryRegistry: RegistryProvider = {
  operators: (model, signal) => tabDiscovery().operators(model, signal),
  resolve: (ref, signal) => tabDiscovery().resolve(ref, signal),
  allOperators: (signal) => tabDiscovery().allOperators(signal),
  reprobeEphemeral: (op, signal) => tabDiscovery().reprobeEphemeral(op, signal),
  recordModelDemand: (model) => tabDiscovery().recordModelDemand(model),
}

// ---- tests ----

let test: DiscoverySource | undefined

/**
 * Replaces discovery with source until the next reset, so a suite can hand the
 * catalog the snapshots it needs. Undefined restores the real one.
 */
export function __setDiscoveryForTests(source: DiscoverySource | undefined): void {
  test = source
  if (source === undefined) {
    setState(INITIAL)
    return
  }
  setState({ snapshot: source.snapshot(), settled: false, error: undefined })
  source.subscribe((snapshot) => {
    if (test === source) setState({ snapshot, settled: state.settled, error: undefined })
  })
  source.ready.then(
    () => {
      if (test === source) setState({ ...state, settled: true })
    },
    (err: unknown) => {
      if (test === source) setState({ ...state, settled: true, error: err })
    },
  )
}

/** Stops the real registry, if one was built, and forgets it. */
export function __resetDiscoveryForTests(): void {
  test = undefined
  const b = built
  built = undefined
  if (b !== undefined) void b.registry.stop()
  state = INITIAL
  discoveryTriedAt.clear()
}
