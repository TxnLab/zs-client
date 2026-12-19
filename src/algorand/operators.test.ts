import algosdk from 'algosdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ZsServerError } from '../stream/error-catalog.ts'
import type { OperatorRecord as ContractOperatorRecord } from '@txnlab/zerosignal/escrow-client'

const ESCROW_APP_ID = 1234n

// Operator boxes: `client.state.box.operators.value(id)` returns an
// ARC-56-decoded OperatorRecord (operator/node split: owner + status + node
// counters + rolled-up metrics, NO signing/baseUrl/age) or throws an Error.
const opBoxById = new Map<bigint, ContractOperatorRecord | Error>()
let opValueCalls = 0

vi.mock('./algod.ts', () => ({
  getAlgorandClient: () => ({}),
}))

vi.mock('@txnlab/zerosignal/escrow-client', () => ({
  ZeroSignalEscrowClient: class {
    constructor(_args: unknown) {}
    state = {
      box: {
        operators: {
          value: async (id: bigint | number): Promise<ContractOperatorRecord | undefined> => {
            opValueCalls++
            const r = opBoxById.get(BigInt(id))
            if (r instanceof Error) throw r
            return r ?? undefined
          },
        },
      },
    }
  },
}))

beforeEach(() => {
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', ESCROW_APP_ID.toString())
  opBoxById.clear()
  opValueCalls = 0
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  const { __resetOperatorCacheForTests } = await import('./operators.ts')
  __resetOperatorCacheForTests()
})

const ZERO_BUCKETS = new Array(30).fill(0n) as unknown as ContractOperatorRecord['revenueBuckets']

function addrFromFill(byte: number): string {
  return algosdk.encodeAddress(new Uint8Array(32).fill(byte))
}

// Build a generated OperatorRecord (operator box) — owner + status + node
// counters + a zeroed metrics tail (the chat client ignores the metrics).
const OPERATOR_STATUS_ACTIVE = 1
function makeOperator(opts: { owner: string }): ContractOperatorRecord {
  return {
    owner: opts.owner,
    status: OPERATOR_STATUS_ACTIVE,
    nfdAppId: 0n,
    nextNodeId: 2n,
    liveNodeCount: 1n,
    lastActivityAt: 0n,
    ticketsOpened: 0n,
    ticketsSettled: 0n,
    ticketsLapsedSettled: 0n,
    ticketsRefundedInactive: 0n,
    totalRefundedInactiveUsdc: 0n,
    ticketsProtested: 0n,
    totalProtestedUsdc: 0n,
    ticketsFrozenDispute: 0n,
    totalFrozenDisputeUsdc: 0n,
    latencyTotalMs: 0n,
    latencyEwmaMs: 0n,
    totalRevenueGross: 0n,
    bucketsLastDay: 0n,
    revenueBuckets: ZERO_BUCKETS,
    totalInputTokens: 0n,
    outputUnits: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
    tokensPerSecEwma: 0n,
    usdcEscrowed: 0n,
    ticketsResolvedAdmin: 0,
    totalResolvedUsdc: 0n,
    reservedSlots: new Uint8Array(14),
    latencySamples: 0n,
  }
}

const BOX_NOT_FOUND = new Error('failed to fetch box: status 404 box not found')

describe('getOperatorPaymentAddr', () => {
  it('returns the OPERATOR record owner address', async () => {
    opBoxById.set(1n, makeOperator({ owner: addrFromFill(0x33) }))
    const { getOperatorPaymentAddr } = await import('./operators.ts')
    const got = await getOperatorPaymentAddr(1n)
    expect(got).toBe(addrFromFill(0x33))
    expect(got.length).toBe(58)
  })

  it('reads the operator box once and caches it', async () => {
    opBoxById.set(2n, makeOperator({ owner: addrFromFill(0x77) }))
    const { getOperatorPaymentAddr } = await import('./operators.ts')
    expect(await getOperatorPaymentAddr(2n)).toBe(addrFromFill(0x77))
    await getOperatorPaymentAddr(2n)
    expect(opValueCalls).toBe(1)
  })

  it('throws ZsServerError(operator_box_missing) when the operator box is absent', async () => {
    const { getOperatorPaymentAddr } = await import('./operators.ts')
    await expect(getOperatorPaymentAddr(98n)).rejects.toBeInstanceOf(ZsServerError)
  })

  it('throws operator_box_missing on a 404', async () => {
    opBoxById.set(99n, BOX_NOT_FOUND)
    const { getOperatorPaymentAddr } = await import('./operators.ts')
    await expect(getOperatorPaymentAddr(99n)).rejects.toMatchObject({
      code: 'operator_box_missing',
      status: 502,
    })
  })
})
