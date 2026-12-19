/**
 * Test fleets for the catalog: SDK operators as the registry publishes them,
 * and a stand-in discovery the catalog renders, so a suite sets up the nodes
 * it needs without a chain or a probe.
 */

import algosdk from 'algosdk'
import type { ModelCapacity, Operator, RegistrySnapshot, TEEStatus } from '@txnlab/zerosignal'
import { PROTO_VERSION } from '@txnlab/zs-proto/wire'

import { __setDiscoveryForTests, type DiscoverySource } from '../operators/discovery.ts'
import { catalogRowsOf } from '../operators/catalog-rows.ts'
import type { CatalogRow } from '../operators/catalog.ts'

/** A model capacity with every rate and flag undeclared, then `over`. */
export function fakeCapacity(over: Partial<ModelCapacity> = {}): ModelCapacity {
  return {
    contextWindow: 0,
    maxOutputTokens: 0,
    inputUsdPer1m: 0,
    outputUsdPer1m: 0,
    longContextThresholdTokens: 0,
    weightsDigest: '',
    weightsUnverifiable: false,
    source: '',
    canonicalId: '',
    retention: '',
    imageToolRateMicroUsdc: 0,
    imageEditToolRateMicroUsdc: 0,
    imageToolBaseMicroUsdc: 0,
    imageEditToolBaseMicroUsdc: 0,
    imageRateMicroUsdc: 0,
    imageEditRateMicroUsdc: 0,
    imageDefaultMicroUsdc: 0,
    imageEditDefaultMicroUsdc: 0,
    imageCapMicroUsdc: 0,
    imageEditCapMicroUsdc: 0,
    advertisesImageGen: false,
    advertisesImageEdit: false,
    vendorToolCatchAllMicroUsdc: 0,
    vendorToolCallCap: 0,
    vendorToolTokensPerCall: 0,
    ...over,
  }
}

/** A deterministic 32-byte signing key per (operator, node). */
function signingKey(id: number, nodeId: number): Uint8Array {
  const key = new Uint8Array(32)
  key[0] = id & 0xff
  key[1] = (id >> 8) & 0xff
  key[2] = nodeId & 0xff
  key[31] = 1
  return key
}

export interface FakeOperatorInit extends Partial<Omit<Operator, 'modelCapacities'>> {
  id: number
  /** Model ids, or ids with their capacities. Sets `models` too. */
  serves?: string[] | Record<string, Partial<ModelCapacity>>
  modelCapacities?: Record<string, ModelCapacity>
}

/**
 * A node the registry probed this cycle and reached, speaking this build's wire
 * version, serving `serves`, with a funded signer and no TEE, then the rest of
 * `init`.
 */
export function fakeOperator(init: FakeOperatorInit, nowMs: number = Date.now()): Operator {
  const { serves, ...rest } = init
  const nodeId = init.nodeId ?? 1
  const key = signingKey(init.id, nodeId)
  const caps: Record<string, ModelCapacity> = Object.create(null) as Record<string, ModelCapacity>
  const models: string[] = []
  if (Array.isArray(serves)) {
    for (const m of serves) {
      models.push(m)
      caps[m] = fakeCapacity()
    }
  } else if (serves !== undefined) {
    for (const [m, c] of Object.entries(serves)) {
      models.push(m)
      caps[m] = fakeCapacity(c)
    }
  }
  return {
    nodeId,
    ownerAddr: algosdk.encodeAddress(signingKey(init.id, 0)),
    signingAddr: algosdk.encodeAddress(key),
    ticketSigningKey: key,
    baseUrl: `https://op${init.id}-n${nodeId}.example`,
    models,
    staging: false,
    ephemeralRecipient: `age1fake${init.id}x${nodeId}`,
    ephemeralExpiry: Math.floor(nowMs / 1000) + 1800,
    ephemeralIssuedAt: Math.floor(nowMs / 1000),
    modelCapacities: caps,
    builtinTools: [],
    maxToolIters: 0,
    toolHeadroomPerIteration: 0,
    protoVersion: PROTO_VERSION,
    reachable: true,
    probed: true,
    lastRefreshAt: nowMs,
    reachableAsOf: nowMs,
    metrics: { latencyEwmaMs: 0, tokensPerSecEwma: 0 },
    minChargeOutputTokens: 0,
    minChargeAlgoTxns: 0,
    minChargeMicroUsdc: 0,
    ...rest,
  }
}

/** A TEE verdict: attested unless `over` says otherwise. */
export function fakeTeeStatus(over: Partial<TEEStatus> = {}): TEEStatus {
  return {
    mode: 'dstack-tdx',
    attestedAt: Date.now(),
    verifierId: 'dstack-tdx',
    verified: true,
    failureTag: '',
    osImageChecked: true,
    composeReleaseChecked: true,
    ...over,
  }
}

/** The catalog rows these operators render as, outside React. */
export function fakeRows(ops: Operator[], nowMs: number = Date.now()): CatalogRow[] {
  return catalogRowsOf(ops, nowMs)
}

export interface FakeDiscovery extends DiscoverySource {
  /** Publishes a cycle, as the registry does at a cycle's end. */
  publish(ops: Operator[]): RegistrySnapshot
  /** Ends boot: resolves `ready`. */
  settle(): void
  /** Ends boot with no fleet. */
  fail(err: unknown): void
}

/**
 * Replaces the tab's discovery until the test ends (setup-env resets it).
 * With `ops`, the fleet is published and boot has settled, the state a page is
 * in once the first chain read is in; without, boot is still running.
 */
export function seedDiscovery(ops?: Operator[]): FakeDiscovery {
  let current: RegistrySnapshot | undefined
  const listeners = new Set<(s: RegistrySnapshot) => void>()
  let settle!: () => void
  let fail!: (err: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  // A rejected boot is the test's subject, never an unhandled rejection.
  ready.catch(() => {})
  const fake: FakeDiscovery = {
    ready,
    snapshot: () => current,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    publish(next) {
      current = Object.freeze({ operators: Object.freeze([...next]), fetchedAt: Date.now() })
      for (const l of [...listeners]) l(current)
      return current
    },
    settle: () => settle(),
    fail: (err) => fail(err),
  }
  if (ops !== undefined) fake.publish(ops)
  __setDiscoveryForTests(fake)
  if (ops !== undefined) fake.settle()
  return fake
}
