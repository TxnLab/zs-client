import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TicketRecord } from '@txnlab/zerosignal/escrow-client'

const ESCROW_APP_ID = 1234n

// Mirrors operators.test.ts's posture: a map of ticketIdRaw → record |
// Error backs the mocked `state.box.tickets.value(id)`. Missing key ⇒
// undefined (treated as null by the reader); an Error throws.
const boxByTicketId = new Map<string, TicketRecord | Error>()
let getMapResult: Map<Uint8Array, TicketRecord> | Error = new Map()

function key(id: Uint8Array | string): string {
  if (typeof id === 'string') return id
  return Array.from(id, (b) => b.toString(16).padStart(2, '0')).join('')
}

vi.mock('./algod.ts', () => ({
  getAlgorandClient: () => ({}),
  getAlgodClient: () => ({
    status: () => ({ do: async () => ({ lastRound: 100 }) }),
  }),
  resolveAlgodConfig: () => ({
    network: 'testnet' as const,
    endpoint: 'https://stub-algod.example',
    token: '',
  }),
}))

vi.mock('@txnlab/zerosignal/escrow-client', () => ({
  ZeroSignalEscrowClient: class {
    constructor(_args: unknown) {}
    state = {
      box: {
        tickets: {
          value: async (id: Uint8Array | string): Promise<TicketRecord | undefined> => {
            const r = boxByTicketId.get(key(id))
            if (r instanceof Error) throw r
            return r ?? undefined
          },
          getMap: async (): Promise<Map<Uint8Array, TicketRecord>> => {
            if (getMapResult instanceof Error) throw getMapResult
            return getMapResult
          },
        },
      },
    }
  },
}))

beforeEach(() => {
  vi.stubEnv('VITE_ZS_ESCROW_APP_ID', ESCROW_APP_ID.toString())
  boxByTicketId.clear()
  getMapResult = new Map()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const BOX_NOT_FOUND = new Error('failed to fetch box: status 404 box not found')

function makeTicketRecord(): TicketRecord {
  return {
    payer: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
    operatorId: 42n,
    nodeId: 1n,
    operatorOwner: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
    nodeSigning: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
    maxPrice: 4500n,
    openedAt: 1_700_000_000n,
    expiresAt: 1_700_000_300n,
    settlementGraceSeconds: 60n,
    status: 1,
    pendingAmount: 0n,
    pendingBy: 0,
    pendingDigest: new Uint8Array(32),
    pendingTtftMs: 0n,
    pendingDecodeMs: 0n,
    pendingInputCount: 0n,
    pendingOutputCount: 0n,
    pendingOutputUsageType: 0,
    pendingAuxOutputUsageType: 0,
    pendingAuxOutputCount: 0n,
    feeBps: 0,
    discountBps: 0,
    frozenAt: 0n,
    freezeOrigin: 0,
    grantId: 0n,
    reservedSlots: new Uint8Array(15),
  }
}

describe('readTicketBox', () => {
  it('returns the ARC-56-decoded record on a hit', async () => {
    const id = new Uint8Array(16).fill(0x42)
    const rec = makeTicketRecord()
    boxByTicketId.set(key(id), rec)
    const { readTicketBox } = await import('./ticket-box.ts')
    expect(await readTicketBox(id)).toEqual(rec)
  })

  it('returns null when the box is absent (undefined from accessor)', async () => {
    const { readTicketBox } = await import('./ticket-box.ts')
    expect(await readTicketBox(new Uint8Array(16))).toBeNull()
  })

  it('returns null on a 404 from algod (box-not-found)', async () => {
    const id = new Uint8Array(16).fill(0x99)
    boxByTicketId.set(key(id), BOX_NOT_FOUND)
    const { readTicketBox } = await import('./ticket-box.ts')
    expect(await readTicketBox(id)).toBeNull()
  })

  it('rethrows non-404 transport errors', async () => {
    const id = new Uint8Array(16).fill(0x77)
    boxByTicketId.set(key(id), new Error('connection refused'))
    const { readTicketBox } = await import('./ticket-box.ts')
    await expect(readTicketBox(id)).rejects.toThrow(/connection refused/)
  })
})

describe('getChainTimeSeconds', () => {
  it('hits algod /v2/blocks/{lastRound}?format=json and returns block.ts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ block: { ts: 1_700_000_500 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const { getChainTimeSeconds } = await import('./ticket-box.ts')
    expect(await getChainTimeSeconds()).toBe(1_700_000_500)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [calledUrl] = fetchSpy.mock.calls[0]
    expect(String(calledUrl)).toBe('https://stub-algod.example/v2/blocks/100?format=json')
  })

  it('throws on non-2xx algod responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"message":"bad round"}', { status: 400 }),
    )
    const { getChainTimeSeconds } = await import('./ticket-box.ts')
    await expect(getChainTimeSeconds()).rejects.toThrow(/400/)
  })

  it('throws when the response is missing block.ts', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ block: {} }), { status: 200 }),
    )
    const { getChainTimeSeconds } = await import('./ticket-box.ts')
    await expect(getChainTimeSeconds()).rejects.toThrow(/missing header timestamp/)
  })
})

describe('status / pendingBy constants', () => {
  it('match the contract wire values', async () => {
    // status / pendingBy are arc4.Uint8 on-chain → decoded as number.
    const m = await import('./ticket-box.ts')
    expect(m.STATUS_OPEN).toBe(1)
    expect(m.STATUS_SETTLED).toBe(2)
    expect(m.STATUS_REFUNDED).toBe(3)
    expect(m.STATUS_FROZEN).toBe(4)
    expect(m.STATUS_PENDING_SETTLE).toBe(5)
    expect(m.PENDING_NONE).toBe(0)
    expect(m.PENDING_BY_OPERATOR).toBe(1)
    expect(m.PENDING_BY_PAYER).toBe(2)
  })
})
