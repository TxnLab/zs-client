import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZsError, type Event } from '@txnlab/zerosignal'

import { setActiveOperatorBinding } from '../operators/active-binding'
import { clearPrivacyOverride, setPrivacyEnabled } from '../operators/privacy-config'
import { receiptVerified, type ScriptedRound } from '../test/zs-stream.ts'
import { ZsServerError } from './error-catalog.ts'

const { createMock, refreshMock, unlocked, getMock, journalMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  refreshMock: vi.fn(async () => {}),
  unlocked: vi.fn(() => true),
  getMock: vi.fn(),
  journalMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o), {
    refresh: refreshMock,
    unlocked: () => unlocked(),
    onGet: () => getMock(),
  }),
)

vi.mock('../diagnostics/journal.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../diagnostics/journal.ts')>()),
  recordJournalEvent: journalMock,
}))

// The catalog here is empty, so with privacy on the precheck finds no relay and
// would end every turn before the SDK; the SDK picks the turn's own relay.
vi.mock('../operators/relay-decision.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/relay-decision.ts')>()),
  relayHopForInferenceOrThrow: () => null,
}))

import { runZsStream, type RunStreamOptions } from './pipeline'

const completed = { type: 'response.completed', response: { status: 'completed' } }

function bind(over: { requireTee?: boolean } = {}) {
  setActiveOperatorBinding({
    operatorId: 3n,
    modelId: 'test-model',
    nodeId: 2n,
    baseUrl: 'http://test.invalid',
    contextWindow: null,
    maxOutputTokens: null,
    outputModalities: [],
    inputModalities: [],
    ...over,
  })
}

async function run(
  round: ScriptedRound,
  extra: Partial<RunStreamOptions> = {},
): Promise<{ log: string[]; error: unknown }> {
  createMock.mockResolvedValue(round)
  const log: string[] = []
  let error: unknown
  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onReserveStart: () => log.push('reserve-start'),
      onReserveSuccess: () => log.push('reserve-success'),
      onPaymentCommitted: () => log.push('paid'),
      onTicketPaid: (id) => log.push(`ticket-paid ${id}`),
      onRoundEnded: (id) => log.push(`round-ended ${id}`),
      onReceipt: (v) => log.push(`receipt ${v.ticketId}`),
      onSettleSubmitted: ({ ticketId, txId }) => log.push(`settle ${ticketId} ${txId}`),
      onDone: () => resolve(),
      onError: (err) => {
        error = err
        resolve()
      },
      ...extra,
    })
  })
  return { log, error }
}

const request = () => createMock.mock.calls[0][1].request

beforeEach(() => {
  createMock.mockReset()
  refreshMock.mockClear()
  unlocked.mockReset().mockReturnValue(true)
  getMock.mockReset()
  journalMock.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  bind()
})

afterEach(() => {
  clearPrivacyOverride()
  vi.restoreAllMocks()
})

const journalled = (type: string) => journalMock.mock.calls.filter(([e]) => e.type === type)

describe('runZsStream through the SDK', () => {
  it('pins each round to the attempt’s node', async () => {
    await run({ events: [completed] })
    const req = request()
    expect(req.endpoint).toBe('/v1/responses')
    const body = JSON.parse(req.body)
    expect(body.provider).toEqual({ only: ['3:2'], allow_fallbacks: false })
    expect(body.model).toBe('test-model')
    // No image tool is offered, so no budget rides the body.
    expect(body).not.toHaveProperty('tool_budgets')
  })

  it.each([
    [true, 'required'],
    [false, 'off'],
  ])('relays per the privacy setting (on: %s)', async (on, relay) => {
    setPrivacyEnabled(on)
    await run({ events: [completed] })
    expect(request().relay).toBe(relay)
  })

  it.each([
    [true, true],
    [false, false],
  ])('asks for an attested node when the selection does (%s)', async (requireTee, want) => {
    bind({ requireTee })
    await run({ events: [completed] })
    expect(request().requireTee).toBe(want)
  })

  it('reports the turn’s payment milestones in order, the reserve phase once', async () => {
    const target = { operatorId: 3, nodeId: 2 }
    const { log } = await run({
      before: [
        { type: 'reserve.started', target, relay: null, attempt: 1 },
        { type: 'reserve.started', target, relay: null, attempt: 2 },
        {
          type: 'reserve.succeeded',
          ticketId: 't1',
          target,
          model: 'test-model',
          maxPrice: 10,
          expiresAt: new Date(),
        },
        {
          type: 'payment.committed',
          ticketId: 't1',
          openTxId: 'OPEN',
          feesMicroAlgos: 0,
          networkFees: 0,
        },
      ] as unknown as Event[],
      events: [completed],
      after: [
        receiptVerified({ ticketId: 't1', input: 1, output: 2, charged: 3 }),
        {
          type: 'settle.submitted',
          ticketId: 't1',
          txId: 'SETTLE',
          feesMicroAlgos: 0,
          networkFees: 0,
          atomic: true,
        },
      ],
    })
    expect(log).toEqual([
      'reserve-start',
      'reserve-success',
      'paid',
      'ticket-paid t1',
      'receipt t1',
      'round-ended t1',
      'settle t1 SETTLE',
    ])
  })

  // The listener times a window's abandonment from here, so a failed round
  // must report it too.
  it('reports the end of a paid round that failed', async () => {
    const { log, error } = await run({
      before: [
        {
          type: 'payment.committed',
          ticketId: 't6',
          openTxId: 'OPEN',
          feesMicroAlgos: 0,
          networkFees: 0,
        },
      ] as unknown as Event[],
      events: (async function* () {
        yield completed
        throw new ZsError({ kind: 'interrupted', code: 'stream_interrupted', message: 'broke' })
      })(),
    })
    expect(error).toBeDefined()
    expect(log.filter((l) => l.startsWith('round-ended'))).toEqual(['round-ended t6'])
  })

  it('reports no round end when nothing was paid', async () => {
    const { log } = await run({ events: [completed] })
    expect(log.some((l) => l.startsWith('round-ended'))).toBe(false)
  })

  it('reads the balance before each round', async () => {
    const order: string[] = []
    refreshMock.mockImplementationOnce(async () => {
      order.push('refresh')
    })
    createMock.mockImplementationOnce(async () => {
      order.push('round')
      return { events: [completed] }
    })
    await run({ events: [completed] })
    expect(order).toEqual(['refresh', 'round'])
  })

  it('sends nothing while locked', async () => {
    unlocked.mockReturnValue(false)
    const { error } = await run({ events: [completed] })
    expect(error).toBeInstanceOf(ZsServerError)
    expect((error as ZsServerError).code).toBe('chat_unauthenticated')
    expect(createMock).not.toHaveBeenCalled()
  })

  it('checks the session again at each round, so a lock mid-turn sends nothing more', async () => {
    unlocked.mockReturnValueOnce(true).mockReturnValue(false)
    const { error } = await run({ events: [completed] })
    expect((error as ZsServerError).code).toBe('chat_unauthenticated')
    expect(getMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
  })

  it('asks the slot for the Client at the round, so a rebuilt one is used', async () => {
    await run({ events: [completed] })
    expect(getMock).toHaveBeenCalledTimes(1)
    expect(createMock).toHaveBeenCalledTimes(1)
  })

  it('ends the turn when the Client can’t be built', async () => {
    getMock.mockImplementation(() => {
      throw new Error('read escrow config: fetch failed')
    })
    const { error } = await run({ events: [completed] })
    expect(error).toBeInstanceOf(ZsServerError)
    expect(error).toMatchObject({
      code: 'algorand_payment_failed',
      message: 'read escrow config: fetch failed',
    })
    expect(createMock).not.toHaveBeenCalled()
  })

  // A single-body reply's settle has no event; Stream.wait reports it.
  it('reports a settle that came with no event', async () => {
    const { log } = await run({ events: [completed], settled: { ticketId: 't4', txId: 'S4' } })
    await vi.waitFor(() => expect(log).toContain('settle t4 S4'))
  })

  // A stopped round was still paid for, and its settle still closes the
  // balance freeze.
  it('reports the settle of a round the user stopped', async () => {
    const ctl = new AbortController()
    createMock.mockImplementation(async () => {
      ctl.abort()
      return { events: [completed], settled: { ticketId: 't5', txId: 'S5' } }
    })
    const onSettleSubmitted = vi.fn()
    runZsStream({
      messages: [{ role: 'user', content: 'hi' }],
      signal: ctl.signal,
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onSettleSubmitted,
      onDone: () => {},
      onError: () => {},
    })
    await vi.waitFor(() =>
      expect(onSettleSubmitted).toHaveBeenCalledWith({ ticketId: 't5', txId: 'S5' }),
    )
  })

  it('notes a round that ended without the node’s receipt', async () => {
    await run({ events: [completed] })
    expect(journalled('request:receipt-missing')).toHaveLength(1)
  })

  it.each([
    ['verified', receiptVerified({ input: 1, output: 2, charged: 3 })],
    ['violated', { type: 'receipt.violated', violation: 'amount', protestTxId: 'P' } as Event],
  ])('notes nothing when the receipt arrived (%s)', async (_, receipt) => {
    await run({ events: [completed], after: [receipt] })
    expect(journalled('request:receipt-missing')).toHaveLength(0)
  })
})
