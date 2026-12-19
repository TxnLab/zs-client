/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// Its own file because the verifier mock below fails on load, and a module
// mock holds for the whole file.
//
// The verifier now loads inside discovery.ts, which hands it to the SDK's
// ChainOperatorSource; the badge reads whatever status the SDK files from the
// verdict it returns. So this drives the verifier discovery really passes
// through the SDK's own probe, and reads the result the way the badge does.

import { probeAttestation } from '@txnlab/zerosignal'
import type { Verifier } from '@txnlab/zerosignal/tee'
import { afterEach, expect, it, vi } from 'vitest'

import { teeAttestation, teeBindingFor } from './tee-attestation.ts'

const h = vi.hoisted(() => ({
  loads: 0,
  verifier: undefined as Verifier | undefined,
}))

vi.mock('./tee-verify.ts', () => {
  h.loads++
  throw new Error('failed to fetch the chunk')
})

// Stand-ins that capture the verifier and touch neither the chain nor storage.
vi.mock('@txnlab/zerosignal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@txnlab/zerosignal')>()
  class ChainOperatorSource {
    constructor(opts: { teeVerifier?: Verifier }) {
      h.verifier = opts.teeVerifier
    }
    recallReachable(): undefined {
      return undefined
    }
  }
  class DiscoveryRegistry {
    ready = new Promise<void>(() => {})
    subscribe(): () => void {
      return () => {}
    }
    snapshot(): undefined {
      return undefined
    }
    start(): void {}
    async stop(): Promise<void> {}
  }
  return { ...actual, ChainOperatorSource, DiscoveryRegistry }
})

const EPHEMERAL = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsuqqqq'
const operator = {
  id: 42,
  nodeId: 1,
  baseUrl: 'https://node.example',
  ephemeralRecipient: EPHEMERAL,
}

afterEach(() => {
  vi.restoreAllMocks()
})

// Our browser failing to load the verifier says nothing about the node, and
// the badge must say which side the gap is on.
it('reports a verifier that will not load as unchecked, never as a refusal', async () => {
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', '1')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  // setup-env loaded discovery before the mocks above existed; a fresh copy
  // is the one that sees them.
  vi.resetModules()
  const { tabDiscovery } = await import('./discovery.ts')
  tabDiscovery()
  // Building discovery must not reach for the verifier: it belongs in its own
  // chunk, loaded only once a node advertises a TEE.
  expect(h.verifier).toBeDefined()
  expect(h.loads).toBe(0)

  const fetchBundle = vi.fn(
    async () =>
      new Response(JSON.stringify({ mode: 'dstack-tdx' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  )
  const status = await probeAttestation({
    operator,
    advertised: { mode: 'dstack-tdx' },
    verifier: h.verifier,
    fetch: fetchBundle,
  })
  expect(fetchBundle).toHaveBeenCalledOnce()
  expect(h.loads).toBeGreaterThan(0)
  expect(status).toMatchObject({ verified: false, failureTag: 'collateral_unreachable' })

  const state = teeAttestation(
    teeBindingFor({
      operator: { id: 42n, nodeId: 1n, baseUrl: operator.baseUrl },
      tee: status,
      ephemeralRecipient: EPHEMERAL,
    }),
  )
  expect(state?.status).toBe('unchecked')
  expect(state?.reason).toBe('collateral_unreachable')
  expect(state?.verdict?.verifierId).toBe('dstack-tdx')
})
