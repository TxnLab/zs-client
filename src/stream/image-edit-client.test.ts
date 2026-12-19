import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseImageEditMultipart, type Request } from '@txnlab/zerosignal'

import type { ScriptedRound } from '../test/zs-stream.ts'
import { ZsServerError } from './error-catalog.ts'

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { runImageEdit, type RunImageEditOptions } from './image-edit-client.ts'

// 'hi' base64-encoded — small, deterministic seed payload.
const SEED_DATA_URL = 'data:image/png;base64,aGk='

const opts = (over: Partial<RunImageEditOptions> = {}): RunImageEditOptions => ({
  model: 'flux-edit',
  prompt: 'make it red',
  seedDataUrl: SEED_DATA_URL,
  seedMime: 'image/png',
  requireTee: false,
  signal: new AbortController().signal,
  ...over,
})

const request = (): Request => createMock.mock.calls[0][1].request

const bodyText = (req: Request) =>
  req.body instanceof Uint8Array ? new TextDecoder().decode(req.body) : String(req.body)

const buffered = (body: unknown, status = 200): ScriptedRound => ({ reply: { status, body } })

beforeEach(() => {
  createMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('runImageEdit', () => {
  it('sends a multipart body the SDK reads the edit’s fields from', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageEdit(opts())
    const req = request()
    expect(req.endpoint).toBe('/v1/images/edits')
    expect(req.body).toBeInstanceOf(Uint8Array)
    // The SDK sizes the reserve from these, so its own parser must read them.
    expect(parseImageEditMultipart(req.contentType ?? '', req.body)).toMatchObject({
      model: 'flux-edit',
      n: 1,
      stream: true,
    })
    const text = bodyText(req)
    // First line is the dash-boundary the node sniffs from the opened body.
    const firstLine = text.split('\r\n', 1)[0]
    expect(firstLine.startsWith('--')).toBe(true)
    expect(req.contentType).toBe(`multipart/form-data; boundary=${firstLine.slice(2)}`)
    expect(text).toContain('name="image"; filename="image.png"')
    expect(text).toContain('Content-Type: image/png')
    expect(text).toContain('make it red')
    // Decoded seed bytes ('hi') appear in the image part.
    expect(text).toContain('hi')
  })

  it('carries no node pin: a multipart body has nowhere to put one', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageEdit(opts())
    expect(bodyText(request())).not.toContain('provider')
  })

  it('reports the node the SDK reserved with', async () => {
    createMock.mockResolvedValue({
      ...buffered({ data: [{ b64_json: 'AAAA' }] }),
      before: [
        {
          type: 'reserve.succeeded',
          ticketId: 't1',
          target: { op: 7, node: 4 },
          model: 'flux-edit',
          maxPrice: 10,
          expiresAt: new Date(),
        },
      ],
    })
    const onReserved = vi.fn()
    await runImageEdit(opts({ onReserved }))
    expect(onReserved).toHaveBeenCalledWith({ operatorId: 7, nodeId: 4 })
  })

  it('derives the filename extension from the seed MIME', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }] }))
    await runImageEdit(opts({ seedDataUrl: 'data:image/webp;base64,aGk=', seedMime: 'image/webp' }))
    const text = bodyText(request())
    expect(text).toContain('filename="image.webp"')
    expect(text).toContain('Content-Type: image/webp')
  })

  it('returns the reply’s images', async () => {
    createMock.mockResolvedValue(buffered({ data: [{ b64_json: 'AAAA' }, { b64_json: 'BBBB' }] }))
    const { images } = await runImageEdit(opts())
    expect(images).toEqual([
      { mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      { mime: 'image/png', dataUrl: 'data:image/png;base64,BBBB' },
    ])
  })

  it('surfaces the node’s coded error reply', async () => {
    createMock.mockResolvedValue(
      buffered({ error: { code: 'unsupported_image', message: 'bad seed' } }, 422),
    )
    const err = await runImageEdit(opts()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ZsServerError)
    expect(err).toMatchObject({ code: 'unsupported_image', status: 422 })
  })

  it('throws, labelled as an edit, when the reply has no usable image', async () => {
    createMock.mockResolvedValue(buffered({ data: [{}] }))
    await expect(runImageEdit(opts())).rejects.toThrow('image edit response: no images returned')
  })

  it('rejects a seed that is not a base64 data URL, sending nothing', async () => {
    await expect(runImageEdit(opts({ seedDataUrl: 'https://example.com/x.png' }))).rejects.toThrow(
      /data URL/,
    )
    expect(createMock).not.toHaveBeenCalled()
  })
})
