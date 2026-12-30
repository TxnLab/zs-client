/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// The verifier's checks are the SDK's and are pinned there, by verdict vectors
// Go generates. What this file pins is the wiring the client owns: that the
// tab's verifier is the SDK's with this build's references, that it refuses a
// stub, and that one instance is reused so its collateral cache survives.

import { nodeReleasePolicy, trustedDstackOSImages, reportDataB64 } from '@txnlab/zs-proto/attest'
import type { TEEEvidenceBundle } from '@txnlab/zs-proto/inject'
import { defaultComposePolicy, type BundleVerifierOptions } from '@txnlab/zerosignal/tee'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetTeeVerifierForTests, buildTeeVerifier, verifyTeeEvidence } from './tee-verify.ts'

const built = vi.hoisted(() => ({ opts: [] as BundleVerifierOptions[], pccs: [] as unknown[] }))
vi.mock('@txnlab/zerosignal/tee', async (importOriginal) => {
  const real = await importOriginal<typeof import('@txnlab/zerosignal/tee')>()
  class RecordingVerifier extends real.BundleVerifier {
    constructor(opts: BundleVerifierOptions = {}) {
      super(opts)
      built.opts.push(opts)
    }
  }
  return {
    ...real,
    BundleVerifier: RecordingVerifier,
    pccsChainVerifier: (opts: Parameters<typeof real.pccsChainVerifier>[0]) => {
      built.pccs.push(opts)
      return real.pccsChainVerifier(opts)
    },
  }
})

const EPHEMERAL = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsuqqqq'
const NODE = { operatorId: 42n, nodeId: 1n, ephemeralRecipientPubkey: EPHEMERAL }

/** A stub bundle whose key binding holds, so the stub gate is what decides. */
function stubBundle(): TEEEvidenceBundle {
  return {
    mode: 'dstack-tdx',
    cpu_report: '',
    gpu_eat: '',
    event_log: '',
    app_compose: '',
    posture: undefined,
    node_pubkey: EPHEMERAL,
    operator_id: 42,
    report_data: reportDataB64(EPHEMERAL, 42n),
    app_models: undefined,
    nonce: undefined,
    generated_at: new Date().toISOString(),
    refresh_seconds: 1200,
    stub: true,
  }
}

beforeEach(() => {
  built.opts.length = 0
  built.pccs.length = 0
  __resetTeeVerifierForTests()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('buildTeeVerifier', () => {
  it('runs the SDK verifier on the SDK references with the real chain steps', () => {
    buildTeeVerifier()
    const [opts] = built.opts
    expect(opts).toBeDefined()
    expect(opts!.trustedOSImages).toEqual(trustedDstackOSImages())
    expect(opts!.composePolicy).toEqual(defaultComposePolicy())
    expect(opts!.releases).toEqual(nodeReleasePolicy())
    expect(opts!.verifyChain).toBeTypeOf('function')
    // Without the carried step a PCCS outage would refuse every node, even
    // one whose own collateral is fresh enough to judge it on.
    expect(opts!.verifyChainCarried).toBeTypeOf('function')
    expect(opts!.allowStub).toBe(false)
  })

  it('takes the dev references when the switch is on', () => {
    const devImage = 'c'.repeat(64)
    vi.stubEnv('VITE_ZS_DEV_TEE_UNPUBLISHED', '1')
    vi.stubEnv('VITE_ZS_DEV_TEE_OS_IMAGES', devImage)
    const devSkeleton = 'd'.repeat(64)
    vi.stubEnv('VITE_ZS_DEV_TEE_SKELETONS', devSkeleton)
    buildTeeVerifier()
    expect(built.opts[0]!.trustedOSImages).toEqual([...trustedDstackOSImages(), devImage])
    expect(built.opts[0]!.composePolicy?.trustedComposeSkeletons).toEqual([
      ...(defaultComposePolicy().trustedComposeSkeletons ?? []),
      devSkeleton,
    ])
  })

  it('hands a PCCS override to the chain step, and the SDK default otherwise', () => {
    buildTeeVerifier({ pccsUrl: 'https://pccs.example' })
    buildTeeVerifier()
    expect(built.pccs).toHaveLength(2)
    expect(built.pccs[0]).toMatchObject({ pccsUrl: 'https://pccs.example' })
    expect(built.pccs[1]).not.toHaveProperty('pccsUrl')
  })

  // The SDK's warning is a payer's only record of why a node was refused.
  it('logs the verifier’s warnings to the console by default', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    buildTeeVerifier()
    built.opts[0]!.log!.warn('attestation: refused')
    expect(warn).toHaveBeenCalledWith('[zs/tee]: attestation: refused', '')
    warn.mockRestore()
  })
})

describe('verifyTeeEvidence', () => {
  /**
   * Through the real verifier, unmocked past construction. A stub bundle has
   * no quote, so accepting one would let a dev fixture satisfy `require_tee`.
   */
  it('refuses a stub bundle', async () => {
    const v = await verifyTeeEvidence({ mode: 'dstack-tdx' }, stubBundle(), NODE)
    expect(v).toMatchObject({ pass: false, failureTag: 'stub_not_allowed' })
  })

  it('accepts one only where a caller asked for it', async () => {
    const v = await buildTeeVerifier({ allowStub: true }).verify(
      { mode: 'dstack-tdx' },
      stubBundle(),
      NODE,
    )
    expect(v.pass).toBe(true)
  })

  /** The Intel collateral cache lives in the verifier, so a fresh one per
   *  check would start cold every time and, during a PCCS outage, judge every
   *  node on the collateral the node itself carried. */
  it('reuses one verifier across checks', async () => {
    await verifyTeeEvidence({ mode: 'dstack-tdx' }, stubBundle(), NODE)
    await verifyTeeEvidence({ mode: 'dstack-tdx' }, stubBundle(), NODE)
    expect(built.opts).toHaveLength(1)
  })
})
