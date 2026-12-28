import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { NodeRef, RegistrySnapshot } from '@txnlab/zerosignal'
import { algorandDeploymentId } from '@txnlab/zs-proto/ticket'

// Lightweight stand-ins for the SDK's source and registry: they record what
// discovery built them with and let a test drive boot and publication.
const sdk = vi.hoisted(() => {
  class FakeSource {
    static instances: FakeSource[] = []
    recallReachable = vi.fn((_target: { op: number; node: number }) => false)
    constructor(public opts: Record<string, unknown>) {
      FakeSource.instances.push(this)
    }
  }
  class FakeRegistry {
    static instances: FakeRegistry[] = []
    started = 0
    stopped = 0
    current: unknown
    listeners = new Set<(s: unknown) => void>()
    ready: Promise<void>
    settle!: () => void
    fail!: (err: unknown) => void
    operators = vi.fn(async () => ['ops'])
    resolve = vi.fn(async () => 'resolved')
    allOperators = vi.fn(async () => ['all'])
    reprobeEphemeral = vi.fn(async () => 'reprobed')
    recordModelDemand = vi.fn()
    constructor(public opts: Record<string, unknown>) {
      this.ready = new Promise<void>((resolve, reject) => {
        this.settle = resolve
        this.fail = reject
      })
      FakeRegistry.instances.push(this)
    }
    start() {
      this.started++
    }
    stop() {
      this.stopped++
      return Promise.resolve()
    }
    snapshot() {
      return this.current
    }
    subscribe(fn: (s: unknown) => void) {
      this.listeners.add(fn)
      return () => this.listeners.delete(fn)
    }
    publish(snap: unknown) {
      this.current = snap
      for (const l of [...this.listeners]) l(snap)
    }
  }
  const verifier = { failLoad: false, verify: vi.fn(async () => 'delegated') }
  return { FakeSource, FakeRegistry, verifier }
})

vi.mock('@txnlab/zerosignal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@txnlab/zerosignal')>()),
  ChainOperatorSource: sdk.FakeSource,
  DiscoveryRegistry: sdk.FakeRegistry,
}))

// A chunk that fails to load is the case under test; the flag decides per test.
vi.mock('./tee-verify.ts', () => {
  if (sdk.verifier.failLoad) throw new Error('chunk load failed')
  return { verifyTeeEvidence: sdk.verifier.verify }
})

import type { Verifier } from '@txnlab/zerosignal/tee'

// setup-env imported discovery.ts, and with it the real SDK, before the mocks
// above existed. A fresh module graph is the one that sees them, so everything
// these tests share state with comes from it.
vi.resetModules()
const { __resetEscrowAppIdCacheForTests } = await import('../algorand/escrow-app-id.ts')
const {
  DISCOVERY_SETTINGS,
  __resetDiscoveryForTests,
  __setDiscoveryForTests,
  discoveryRegistry,
  discoveryState,
  payerDeployment,
  subscribeDiscovery,
} = await import('./discovery.ts')
const { PRIVACY_CHANGE_EVENT, setPrivacyEnabled } = await import('./privacy-config.ts')
const { ALLOW_STAGING_STORAGE_KEY, setAllowStaging } = await import('./routing-prefs.ts')
const { setAlgodEndpointOverride } = await import('../algorand/algod-endpoint-pref.ts')
const { setRail } = await import('../rail/rail.ts')
const { setActiveCredentialId } = await import('../auth/active-credential.ts')
const { SolanaChainReader, resolveNetwork, solanaDevnet } = await import('@txnlab/zerosignal')
const {
  __relayStreakCountsForTests,
  __resetRelayReputationForTests,
  recordRelayOutcome,
  recordRelayUpstreamUnreachable,
} = await import('./relay-reputation.ts')

type Source = InstanceType<typeof sdk.FakeSource>
type Registry = InstanceType<typeof sdk.FakeRegistry>

const sources = () => sdk.FakeSource.instances
const registries = () => sdk.FakeRegistry.instances
const last = <T>(xs: T[]): T => xs[xs.length - 1]

function snap(tag: number): RegistrySnapshot {
  return { operators: [], fetchedAt: tag }
}

function useAppId(id: string): void {
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', id)
  __resetEscrowAppIdCacheForTests()
}

/** Starts discovery as the catalog does, returning what it built. */
function start(): { registry: Registry; source: Source; notified: () => number } {
  let n = 0
  subscribeDiscovery(() => n++)
  return { registry: last(registries()), source: last(sources()), notified: () => n }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  sdk.FakeSource.instances.length = 0
  sdk.FakeRegistry.instances.length = 0
  sdk.verifier.failLoad = false
  // The storage keys name it, and a developer's .env may say mainnet.
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  useAppId('1234')
})

afterEach(() => {
  localStorage.clear()
  setActiveCredentialId(null)
  __resetDiscoveryForTests()
  __resetRelayReputationForTests()
  __resetEscrowAppIdCacheForTests()
})

describe('building', () => {
  it('builds and starts one registry on the first subscriber, and no more on the next', () => {
    expect(registries()).toHaveLength(0)
    const { registry } = start()
    subscribeDiscovery(() => {})
    expect(registries()).toHaveLength(1)
    expect(sources()).toHaveLength(1)
    expect(registry.started).toBe(1)
    expect(registry.opts.source).toBe(sources()[0])
  })

  it('builds nothing while a test source stands in', () => {
    __setDiscoveryForTests({
      ready: new Promise(() => {}),
      snapshot: () => undefined,
      subscribe: () => () => {},
    })
    subscribeDiscovery(() => {})
    expect(registries()).toHaveLength(0)
  })

  it('tunes the registry with the app’s settings, keyed by the deployment', () => {
    const { registry } = start()
    expect(registry.opts.discovery).toBe(DISCOVERY_SETTINGS)
    expect(registry.opts.storageKey).toBe('zs.catalog.algorand-testnet-1234')
    expect(sources()[0].opts.escrowAppId).toBe(1234n)
  })

  // A catalog saved before deployment keys is read once rather than lost.
  it('names the app-id key the catalog was saved under before', () => {
    const { registry } = start()
    expect(registry.opts.legacyStorageKey).toBe('zs.catalog.1234')
  })

  // An app id of 0 is the preset's app, which the Client pays: the source
  // reads that app's operators, and the catalog is saved under its deployment.
  it('reads the preset’s app for an app id of 0', () => {
    useAppId('0')
    const { registry } = start()
    expect(sources()[0].opts.escrowAppId).toBe(765860477n)
    expect(registry.opts.storageKey).toBe('zs.catalog.algorand-testnet-765860477')
  })

  // App ids are per network: testnet's 1234 is not localnet's.
  it('keys the same app id on another network apart', () => {
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    const { registry } = start()
    expect(registry.opts.storageKey).toBe('zs.catalog.algorand-localnet-1234')
  })

  it('probes directly with privacy off', () => {
    start()
    expect(sources()[0].opts.privacy).toBe('direct')
  })

  it('probes only through a relay with privacy on', () => {
    setPrivacyEnabled(true)
    start()
    expect(sources()[0].opts.privacy).toBe('relay_required')
  })

  // The SDK sends a staging node nothing unless its source and its registry
  // are both told to.
  it('leaves staging nodes alone unless the user allows them', () => {
    const { registry, source } = start()
    expect(source.opts.allowStaging).toBe(false)
    expect(registry.opts.allowStaging).toBe(false)
  })

  it('has the source and the registry both take staging nodes when allowed', () => {
    setAllowStaging(true)
    const { registry, source } = start()
    expect(source.opts.allowStaging).toBe(true)
    expect(registry.opts.allowStaging).toBe(true)
  })

  // The SDK's own fetch refuses a private node; only the localnet opt-out may
  // replace it.
  it('passes a fetch only under the localnet opt-out', () => {
    start()
    expect(typeof sources()[0].opts.fetch).toBe('function')
  })

  it('leaves the SDK its own fetch without the opt-out', () => {
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '')
    start()
    expect(sources()[0].opts).not.toHaveProperty('fetch')
  })
})

describe('payerDeployment', () => {
  const genesisHash = new Uint8Array(32).fill(3)
  const algodOf = (s: Source) =>
    s.opts.algod as { getTransactionParams: () => { do: () => Promise<unknown> } }

  it('is unknown until discovery runs, and starts nothing itself', async () => {
    expect(await payerDeployment()).toBeUndefined()
    expect(registries()).toHaveLength(0)
  })

  it('derives the id from the genesis hash and the app it reads, once', async () => {
    const { source } = start()
    const read = vi.fn(async () => ({ genesisHash }))
    vi.spyOn(algodOf(source), 'getTransactionParams').mockReturnValue({ do: read })
    const want = algorandDeploymentId(genesisHash, 1234n)
    expect(await Promise.all([payerDeployment(), payerDeployment()])).toEqual([want, want])
    expect(await payerDeployment()).toEqual(want)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('rejects when the read fails, and reads again on the next call', async () => {
    const { source } = start()
    const read = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('algod down'))
      .mockResolvedValue({ genesisHash })
    vi.spyOn(algodOf(source), 'getTransactionParams').mockReturnValue({ do: read })
    await expect(payerDeployment()).rejects.toThrow('algod down')
    expect(await payerDeployment()).toEqual(algorandDeploymentId(genesisHash, 1234n))
  })

  // A node signs for one deployment, so an id kept across a switch would
  // refuse every node on the network switched to.
  it('reads the new deployment after a rebuild, on either rail', async () => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
    const { source } = start()
    vi.spyOn(algodOf(source), 'getTransactionParams').mockReturnValue({
      do: async () => ({ genesisHash }),
    })
    expect(await payerDeployment()).toEqual(algorandDeploymentId(genesisHash, 1234n))
    setRail('solana', null)
    const id = new Uint8Array(32).fill(4)
    const reader = last(sources()).opts.chain as InstanceType<typeof SolanaChainReader>
    vi.spyOn(reader, 'readDeployment').mockResolvedValue(id)
    expect(await payerDeployment()).toBe(id)
  })
})

describe('on the Solana rail', () => {
  const devnetKey = `zs.catalog.${resolveNetwork(solanaDevnet()).key}`

  beforeEach(() => {
    vi.stubEnv('VITE_ZS_SOLANA', '1')
  })

  it('reads the program through a SolanaChainReader, keyed by its deployment', () => {
    setRail('solana', null)
    const { registry } = start()
    const opts = sources()[0].opts
    expect(opts.chain).toBeInstanceOf(SolanaChainReader)
    expect(opts).not.toHaveProperty('algod')
    expect(opts).not.toHaveProperty('escrowAppId')
    expect(registry.opts.storageKey).toBe(devnetKey)
    expect(registry.opts).not.toHaveProperty('legacyStorageKey')
  })

  it('stays on Algorand in a build without the flag', () => {
    setRail('solana', null)
    vi.stubEnv('VITE_ZS_SOLANA', '')
    start()
    expect(sources()[0].opts.escrowAppId).toBe(1234n)
  })

  it('rebuilds on a rail change, and drops the other rail’s fleet', async () => {
    const { registry } = start()
    registry.publish(snap(1))
    registry.settle()
    await flush()
    setRail('solana', null)
    expect(registry.stopped).toBe(1)
    expect(last(registries()).opts.storageKey).toBe(devnetKey)
    expect(discoveryState()).toEqual({ snapshot: undefined, settled: false, error: undefined })
  })

  it('rebuilds when a passkey on the other rail unlocks', () => {
    setRail('solana', 'cred-a')
    setRail('algorand', null)
    start()
    expect(sources()[0].opts.escrowAppId).toBe(1234n)
    setActiveCredentialId('cred-a')
    expect(registries()).toHaveLength(2)
    expect(last(sources()).opts.chain).toBeInstanceOf(SolanaChainReader)
  })

  it('does not rebuild when an unlock keeps the rail', () => {
    start()
    setActiveCredentialId('cred-b')
    expect(registries()).toHaveLength(1)
  })
})

describe('state', () => {
  it('hands a published snapshot to the state and its subscribers', () => {
    const { registry, notified } = start()
    const s = snap(1)
    const before = notified()
    registry.publish(s)
    expect(discoveryState().snapshot).toBe(s)
    expect(discoveryState().settled).toBe(false)
    expect(notified()).toBeGreaterThan(before)
  })

  it('settles with the snapshot boot left', async () => {
    const { registry } = start()
    const s = snap(1)
    registry.current = s
    registry.settle()
    await flush()
    expect(discoveryState()).toEqual({ snapshot: s, settled: true, error: undefined })
  })

  it('settles with an error when boot found no fleet', async () => {
    const { registry } = start()
    registry.settle()
    await flush()
    expect(discoveryState().settled).toBe(true)
    expect(discoveryState().snapshot).toBeUndefined()
    expect(discoveryState().error).toBeInstanceOf(Error)
  })

  it('settles with the error boot rejected with', async () => {
    const { registry } = start()
    const err = new Error('chain read failed')
    registry.fail(err)
    await flush()
    expect(discoveryState().settled).toBe(true)
    expect(discoveryState().error).toBe(err)
  })

  // A throw from React's subscribe would surface nowhere the user sees.
  it('settles with the error a build threw, instead of throwing', () => {
    useAppId('')
    let n = 0
    expect(() => subscribeDiscovery(() => n++)).not.toThrow()
    expect(registries()).toHaveLength(0)
    expect(discoveryState().settled).toBe(true)
    expect(discoveryState().error).toBeInstanceOf(Error)
    expect(n).toBeGreaterThan(0)
  })

  it('keeps the running registry when a rebuild throws, and reports the error', async () => {
    const { registry } = start()
    const s = snap(1)
    registry.publish(s)
    useAppId('')
    expect(() => setPrivacyEnabled(true)).not.toThrow()
    expect(registry.stopped).toBe(0)
    expect(registries()).toHaveLength(1)
    expect(discoveryState()).toMatchObject({ snapshot: s, settled: true })
    expect(discoveryState().error).toBeInstanceOf(Error)
  })
})

describe('rebuilding on a settings change', () => {
  it('does not start discovery in a tab that never needed it', () => {
    setPrivacyEnabled(true)
    expect(registries()).toHaveLength(0)
  })

  it('stops the old registry and builds and starts the next', () => {
    const { registry: first } = start()
    setPrivacyEnabled(true)
    expect(registries()).toHaveLength(2)
    const next = last(registries())
    expect(first.stopped).toBe(1)
    expect(next.started).toBe(1)
    expect(last(sources()).opts.privacy).toBe('relay_required')
  })

  it('rebuilds when staging nodes are allowed, in this tab or another', () => {
    start()
    setAllowStaging(true)
    expect(registries()).toHaveLength(2)
    expect(last(sources()).opts.allowStaging).toBe(true)

    localStorage.setItem(ALLOW_STAGING_STORAGE_KEY, '0')
    window.dispatchEvent(new StorageEvent('storage', { key: ALLOW_STAGING_STORAGE_KEY }))
    expect(registries()).toHaveLength(3)
    expect(last(sources()).opts.allowStaging).toBe(false)
  })

  // The setting is kept per passkey, so the one that unlocks may differ from
  // what discovery started with before login.
  it('rebuilds when a passkey that allows staging nodes unlocks', () => {
    setAllowStaging(true, 'cred-a')
    start()
    expect(last(sources()).opts.allowStaging).toBe(false)
    setActiveCredentialId('cred-a')
    expect(registries()).toHaveLength(2)
    expect(last(sources()).opts.allowStaging).toBe(true)
  })

  it('does not rebuild when nothing it was built from changed', () => {
    start()
    window.dispatchEvent(new Event(PRIVACY_CHANGE_EVENT))
    expect(registries()).toHaveLength(1)
  })

  it('keeps the snapshot over the same deployment', async () => {
    const { registry } = start()
    const s = snap(1)
    registry.publish(s)
    registry.settle()
    await flush()
    setPrivacyEnabled(true)
    expect(discoveryState().snapshot).toBe(s)
  })

  it('reports no error when the rebuild boots empty but the kept fleet is on screen', async () => {
    const { registry } = start()
    const s = snap(1)
    registry.publish(s)
    registry.settle()
    await flush()
    setPrivacyEnabled(true)
    last(registries()).settle()
    await flush()
    expect(discoveryState()).toEqual({ snapshot: s, settled: true, error: undefined })
  })

  it('clears the snapshot when the escrow app changed', async () => {
    const { registry } = start()
    registry.publish(snap(1))
    registry.settle()
    await flush()
    useAppId('5678')
    setPrivacyEnabled(true)
    expect(discoveryState()).toEqual({ snapshot: undefined, settled: false, error: undefined })
    expect(last(registries()).opts.storageKey).toBe('zs.catalog.algorand-testnet-5678')
  })

  // Another algod for the same chain is the same deployment and the same fleet.
  it('keeps the snapshot when only the algod endpoint changed', async () => {
    const { registry } = start()
    const s = snap(1)
    registry.publish(s)
    registry.settle()
    await flush()
    setAlgodEndpointOverride('https://algod.example')
    expect(registries()).toHaveLength(2)
    expect(last(registries()).opts.storageKey).toBe('zs.catalog.algorand-testnet-1234')
    expect(discoveryState().snapshot).toBe(s)
  })

  it('clears the snapshot when the same app id is on another network', async () => {
    const { registry } = start()
    registry.publish(snap(1))
    registry.settle()
    await flush()
    vi.stubEnv('VITE_ALGOD_NETWORK', 'localnet')
    setPrivacyEnabled(true)
    expect(discoveryState()).toEqual({ snapshot: undefined, settled: false, error: undefined })
  })

  it('ignores a stopped registry’s late publish and boot', async () => {
    const { registry: old } = start()
    setPrivacyEnabled(true)
    const next = last(registries())
    const s = snap(2)
    next.publish(s)
    old.publish(snap(1))
    old.current = snap(1)
    old.settle()
    await flush()
    expect(discoveryState().snapshot).toBe(s)
    expect(discoveryState().settled).toBe(false)
  })

  it('ignores a stopped registry’s late failure', async () => {
    const { registry: old } = start()
    setPrivacyEnabled(true)
    old.fail(new Error('late'))
    await flush()
    expect(discoveryState().settled).toBe(false)
    expect(discoveryState().error).toBeUndefined()
  })
})

describe('discoveryRegistry', () => {
  it('delegates each method to the current registry', async () => {
    const { registry } = start()
    const signal = new AbortController().signal
    const ref = { op: 1, node: 2 }
    const op = { id: 1 } as never

    expect(await discoveryRegistry.operators('m', signal)).toEqual(['ops'])
    expect(registry.operators).toHaveBeenCalledWith('m', signal)
    expect(await discoveryRegistry.resolve(ref, signal)).toBe('resolved')
    expect(registry.resolve).toHaveBeenCalledWith(ref, signal)
    expect(await discoveryRegistry.allOperators(signal)).toEqual(['all'])
    expect(registry.allOperators).toHaveBeenCalledWith(signal)
    expect(await discoveryRegistry.reprobeEphemeral(op, signal)).toBe('reprobed')
    expect(registry.reprobeEphemeral).toHaveBeenCalledWith(op, signal)
    discoveryRegistry.recordModelDemand('m')
    expect(registry.recordModelDemand).toHaveBeenCalledWith('m')
  })

  it('follows a rebuild', async () => {
    const { registry: first } = start()
    setPrivacyEnabled(true)
    const next = last(registries())
    await discoveryRegistry.operators('m')
    expect(next.operators).toHaveBeenCalledTimes(1)
    expect(first.operators).not.toHaveBeenCalled()
  })
})

describe('target reachability', () => {
  // The relay store charges a relay that called a target down only when the
  // target was independently reached; the recall is where it asks.
  function charged(): number {
    recordRelayOutcome(2, 0, false)
    recordRelayUpstreamUnreachable(2, 0, 7, 0)
    return __relayStreakCountsForTests(2, 0).failures
  }

  it('reads the built source’s recall', () => {
    const { source } = start()
    source.recallReachable.mockImplementation((t: NodeRef) => t.op === 7 && t.node === 0)
    expect(charged()).toBeGreaterThan(0)
    expect(source.recallReachable).toHaveBeenCalledWith({ op: 7, node: 0 })
  })

  it('reads the rebuilt source’s recall, not the stopped one’s', () => {
    const { source: old } = start()
    old.recallReachable.mockReturnValue(true)
    setPrivacyEnabled(true)
    const next = last(sources())
    expect(charged()).toBe(0)
    expect(next.recallReachable).toHaveBeenCalled()
  })
})

describe('the lazy TEE verifier', () => {
  const advertised = { mode: 'dstack-tdx' } as Parameters<Verifier['verify']>[0]
  const verifierOf = (s: Source) => s.opts.teeVerifier as Verifier

  // A chunk our browser could not load is our outage, never the node's refusal.
  it('reads a failed load as a check that could not run', async () => {
    sdk.verifier.failLoad = true
    const { source } = start()
    const verdict = await verifierOf(source).verify(advertised, {} as never, {} as never)
    expect(verdict).toEqual({
      pass: false,
      failureTag: 'collateral_unreachable',
      verifierId: 'dstack-tdx',
      attestedAt: 0,
    })
    expect(sdk.verifier.verify).not.toHaveBeenCalled()
  })

  // Left to throw, the registry would file no verdict, which reads as a node
  // that advertises no TEE.
  it('reads a verifier that throws as a check that could not run', async () => {
    const { source } = start()
    sdk.verifier.verify.mockRejectedValueOnce(new Error('verifier broke'))
    const verdict = await verifierOf(source).verify(advertised, {} as never, {} as never)
    expect(verdict).toMatchObject({ pass: false, failureTag: 'collateral_unreachable' })
  })

  it('rethrows when the check was cancelled', async () => {
    const { source } = start()
    const ac = new AbortController()
    ac.abort()
    const err = new Error('aborted')
    sdk.verifier.verify.mockRejectedValueOnce(err)
    await expect(
      verifierOf(source).verify(advertised, {} as never, {} as never, ac.signal),
    ).rejects.toBe(err)
  })

  it('delegates to the loaded verifier', async () => {
    const { source } = start()
    const bundle = {} as never
    const node = {} as never
    const signal = new AbortController().signal
    expect(await verifierOf(source).verify(advertised, bundle, node, signal)).toBe('delegated')
    expect(sdk.verifier.verify).toHaveBeenCalledWith(advertised, bundle, node, signal)
  })
})
