import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZsError, type Event } from '@txnlab/zerosignal'

import { clearPrivacyOverride, setPrivacyEnabled } from '../operators/privacy-config'
import { receiptVerified, type ScriptedRound } from '../test/zs-stream.ts'
import { ZsServerError } from './error-catalog.ts'

const { createMock, refreshMock, unlocked } = vi.hoisted(() => ({
  createMock: vi.fn(),
  refreshMock: vi.fn(async () => {}),
  unlocked: vi.fn(() => true),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o), {
    refresh: refreshMock,
    unlocked: () => unlocked(),
  }),
)

import { runImageGeneration, type RunImageGenerationOptions } from './image-client.ts'

const opts = (over: Partial<RunImageGenerationOptions> = {}): RunImageGenerationOptions => ({
  model: 'gpt-image-1',
  prompt: 'a cat astronaut',
  node: '3:2',
  requireTee: false,
  signal: new AbortController().signal,
  ...over,
})

const request = () => createMock.mock.calls[0][1].request

const buffered = (body: unknown, status = 200): ScriptedRound => ({ reply: { status, body } })

beforeEach(() => {
  createMock.mockReset()
  refreshMock.mockClear()
  unlocked.mockReset().mockReturnValue(true)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  clearPrivacyOverride()
  vi.restoreAllMocks()
})

describe('runImageGeneration', () => {
  it('sends {model, prompt, n:1, stream} pinned to the chosen node', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageGeneration(opts())
    const req = request()
    expect(req.endpoint).toBe('/v1/images/generations')
    expect(JSON.parse(req.body)).toEqual({
      model: 'gpt-image-1',
      prompt: 'a cat astronaut',
      n: 1,
      stream: true,
      provider: { only: ['3:2'], allow_fallbacks: false },
    })
    expect(req).not.toHaveProperty('contentType')
  })

  it.each([
    [true, 'required'],
    [false, 'off'],
  ])('relays per the privacy setting (on: %s)', async (on, relay) => {
    setPrivacyEnabled(on)
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageGeneration(opts())
    expect(request().relay).toBe(relay)
  })

  it.each([true, false])('passes the attested-only requirement (%s)', async (requireTee) => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageGeneration(opts({ requireTee }))
    expect(request().requireTee).toBe(requireTee)
  })

  it('reads the balance before the request', async () => {
    const order: string[] = []
    refreshMock.mockImplementationOnce(async () => {
      order.push('refresh')
    })
    createMock.mockImplementationOnce(async () => {
      order.push('request')
      return buffered({ data: [{ b64_json: 'AAAA' }] })
    })
    await runImageGeneration(opts())
    expect(order).toEqual(['refresh', 'request'])
  })

  it('sends nothing while locked', async () => {
    unlocked.mockReturnValue(false)
    const err = await runImageGeneration(opts()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ZsServerError)
    expect((err as ZsServerError).code).toBe('chat_unauthenticated')
    expect(createMock).not.toHaveBeenCalled()
  })

  it('reads a buffered reply’s b64_json entries into png data URLs, in order', async () => {
    createMock.mockResolvedValue(
      buffered({ created: 1, data: [{ b64_json: 'AAAA' }, {}, { b64_json: 'BBBB' }] }),
    )
    const { images } = await runImageGeneration(opts())
    expect(images).toEqual([
      { mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      { mime: 'image/png', dataUrl: 'data:image/png;base64,BBBB' },
    ])
  })

  it('reads a stream: forwards progress + preview, returns the final image', async () => {
    createMock.mockResolvedValue({
      events: [
        { type: 'response.zs_image.progress', item_id: 'x', value: 10, max: 20, node: 'KSampler' },
        { type: 'response.zs_image.progress', item_id: 'x', value: 0, max: 0 },
        {
          type: 'response.zs_image.partial',
          item_id: 'x',
          partial_image_b64: 'UFJFVg==',
          mime: 'image/jpeg',
        },
        {
          type: 'response.zs_image.completed',
          item_id: 'x',
          response: { created: 1, data: [{ b64_json: 'RklOQUw=', output_format: 'image/webp' }] },
        },
      ],
    })
    const progress: Array<{ value: number; max: number; node?: string }> = []
    const partials: Array<{ b64: string; mime?: string }> = []
    const { images } = await runImageGeneration(
      opts({ onImageProgress: (p) => progress.push(p), onImagePartial: (p) => partials.push(p) }),
    )
    // A progress without a total has nothing to draw.
    expect(progress).toEqual([{ value: 10, max: 20, node: 'KSampler' }])
    expect(partials).toEqual([{ b64: 'UFJFVg==', mime: 'image/jpeg' }])
    // output_format from the completed frame drives the mime.
    expect(images).toEqual([{ mime: 'image/webp', dataUrl: 'data:image/webp;base64,RklOQUw=' }])
  })

  const paidBefore = (ticketId: string): Event[] => [
    {
      type: 'reserve.succeeded',
      ticketId,
      target: { op: 3, node: 2 },
      model: 'gpt-image-1',
      maxPrice: 10,
      expiresAt: new Date(),
    },
    { type: 'payment.committed', ticketId, openTxId: 'OPEN', feesMicroAlgos: 0, networkFees: 0 },
  ]

  // A single-body reply is settled after it is handed over, so no event
  // reports that submit: the SDK's Stream.wait is the only word of it.
  it('reports the request’s payment milestones, the settle of a single-body reply too', async () => {
    createMock.mockResolvedValue({
      ...buffered({ data: [{ b64_json: 'AAAA' }] }),
      before: paidBefore('t1'),
      after: [receiptVerified({ ticketId: 't1', input: 0, output: 1, charged: 40_000 })],
      settled: { ticketId: 't1', txId: 'SETTLE' },
    })
    const log: string[] = []
    await runImageGeneration(
      opts({
        onReserved: (t) => log.push(`reserved ${t.operatorId}:${t.nodeId}`),
        onPaymentCommitted: () => log.push('paid'),
        onTicketPaid: (id) => log.push(`ticket-paid ${id}`),
        onRoundEnded: (id) => log.push(`round-ended ${id}`),
        onReceipt: (v) => log.push(`receipt ${v.ticketId} ${v.microUsdcCharged}`),
        onSettleSubmitted: ({ ticketId, txId }) => log.push(`settle ${ticketId} ${txId}`),
      }),
    )
    await vi.waitFor(() =>
      expect(log).toEqual([
        'reserved 3:2',
        'paid',
        'ticket-paid t1',
        'receipt t1 40000',
        'round-ended t1',
        'settle t1 SETTLE',
      ]),
    )
  })

  it('reports the end and the settle of a paid request that failed', async () => {
    createMock.mockResolvedValue({
      ...buffered({ error: { code: 'comfy_failed', message: 'x' } }, 502),
      before: paidBefore('t2'),
      settled: { ticketId: 't2', txId: 'SETTLE2' },
    })
    const onSettleSubmitted = vi.fn()
    const onRoundEnded = vi.fn()
    await expect(runImageGeneration(opts({ onSettleSubmitted, onRoundEnded }))).rejects.toThrow()
    expect(onRoundEnded).toHaveBeenCalledExactlyOnceWith('t2')
    await vi.waitFor(() =>
      expect(onSettleSubmitted).toHaveBeenCalledWith({ ticketId: 't2', txId: 'SETTLE2' }),
    )
  })

  it('reports no end for a request that was never paid', async () => {
    createMock.mockResolvedValue(buffered({ error: { code: 'comfy_failed', message: 'x' } }, 502))
    const onRoundEnded = vi.fn()
    await expect(runImageGeneration(opts({ onRoundEnded }))).rejects.toThrow()
    expect(onRoundEnded).not.toHaveBeenCalled()
  })

  it('surfaces the node’s coded error reply with its status', async () => {
    createMock.mockResolvedValue(
      buffered({ error: { code: 'content_policy_violation', message: 'refused' } }, 400),
    )
    const err = await runImageGeneration(opts()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ZsServerError)
    expect(err).toMatchObject({ code: 'content_policy_violation', message: 'refused', status: 400 })
    expect((err as ZsServerError).zs?.code).toBe('upstream_error')
  })

  it('surfaces an error frame inside a stream, in the shape the node sends', async () => {
    createMock.mockResolvedValue({
      events: [
        { error: { type: 'server_error', code: 'comfy_failed', message: 'sampler crashed' } },
      ],
    })
    const err = await runImageGeneration(opts()).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'comfy_failed', message: 'sampler crashed' })
  })

  const completedThenBreak = async function* () {
    yield {
      type: 'response.zs_image.completed',
      response: { data: [{ b64_json: 'RklOQUw=' }] },
    }
    throw new ZsError({ kind: 'interrupted', code: 'stream_interrupted', message: 'broke' })
  }

  it('keeps an image that arrived before the stream broke', async () => {
    createMock.mockResolvedValue({ events: completedThenBreak() })
    const { images } = await runImageGeneration(opts())
    expect(images).toEqual([{ mime: 'image/png', dataUrl: 'data:image/png;base64,RklOQUw=' }])
  })

  it('surfaces a break before any image arrived', async () => {
    createMock.mockResolvedValue({
      events: (async function* () {
        yield { type: 'response.zs_image.progress', value: 1, max: 2 }
        throw new ZsError({ kind: 'interrupted', code: 'stream_interrupted', message: 'broke' })
      })(),
    })
    const err = await runImageGeneration(opts()).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'stream_interrupted' })
  })

  it('surfaces a break after the image when the user stopped the request', async () => {
    const ctl = new AbortController()
    ctl.abort()
    createMock.mockResolvedValue({ events: completedThenBreak() })
    const err = await runImageGeneration(opts({ signal: ctl.signal })).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ZsServerError)
  })

  // A stopped request was still paid for, and its settle still closes the
  // balance freeze.
  it('reports the settle of a request the user stopped', async () => {
    const ctl = new AbortController()
    ctl.abort()
    createMock.mockResolvedValue({
      events: completedThenBreak(),
      settled: { ticketId: 't3', txId: 'SETTLE3' },
    })
    const onSettleSubmitted = vi.fn()
    await runImageGeneration(opts({ signal: ctl.signal, onSettleSubmitted })).catch(() => {})
    await vi.waitFor(() =>
      expect(onSettleSubmitted).toHaveBeenCalledWith({ ticketId: 't3', txId: 'SETTLE3' }),
    )
  })

  // Only what the node sealed is its answer; a plaintext frame is anyone's.
  it('takes no image from an unsealed frame', async () => {
    createMock.mockResolvedValue({
      ...buffered({ data: [{ b64_json: 'SEALED' }] }),
      after: [
        {
          type: 'frame',
          event: '',
          id: '',
          data: new TextEncoder().encode(JSON.stringify({ data: [{ b64_json: 'PLAIN' }] })),
          comment: '',
          retry: 0,
          sealed: false,
        },
      ],
    })
    const { images } = await runImageGeneration(opts())
    expect(images).toEqual([{ mime: 'image/png', dataUrl: 'data:image/png;base64,SEALED' }])
  })

  it('keeps the completed frame’s image past the frames that follow it', async () => {
    createMock.mockResolvedValue({
      events: [
        { type: 'response.zs_image.completed', response: { data: [{ b64_json: 'RklOQUw=' }] } },
        { type: 'response.completed', response: { status: 'completed', data: [] } },
      ],
    })
    const { images } = await runImageGeneration(opts())
    expect(images).toEqual([{ mime: 'image/png', dataUrl: 'data:image/png;base64,RklOQUw=' }])
  })

  // The listener defaults a missing mime; an empty one would build `data:;base64,`.
  it('passes a preview without a mime as one with none', async () => {
    createMock.mockResolvedValue({
      events: [
        { type: 'response.zs_image.partial', partial_image_b64: 'UFJFVg==' },
        { type: 'response.zs_image.completed', response: { data: [{ b64_json: 'AAAA' }] } },
      ],
    })
    const partials: Array<{ b64: string; mime?: string }> = []
    await runImageGeneration(opts({ onImagePartial: (p) => partials.push(p) }))
    expect(partials).toEqual([{ b64: 'UFJFVg==', mime: undefined }])
  })

  it('maps a refusal the SDK throws through the catalog', async () => {
    createMock.mockRejectedValue(
      new ZsError({ kind: 'busy', code: 'operators_busy', message: 'busy', retryAfter: 2000 }),
    )
    const err = await runImageGeneration(opts()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ZsServerError)
    expect(err).toMatchObject({ code: 'no_capacity', retryAfterMs: 2000 })
  })

  it('throws when the reply has no usable image', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: '' }] }))
    await expect(runImageGeneration(opts())).rejects.toThrow(
      'image generation response: no images returned',
    )
  })
})
