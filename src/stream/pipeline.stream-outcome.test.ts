import { beforeEach, describe, expect, it, vi } from 'vitest'

// How a round ends now that the SDK's StreamDecoder reads the stream, under
// the Go SDK's rules: a body that stops without a terminal frame is an error,
// whitespace is not an answer, a progress frame without a total draws
// nothing, and an in-stream error keeps the node's own code for the copy.

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { runZsStream } from './pipeline'
import { ZsServerError, SERVER_ERROR_CATALOG, toErrorPayload } from './error-catalog'

type Ev = { type: string; [k: string]: unknown }

function makeStreamMock(events: Ev[]) {
  return {
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          if (i >= events.length) return { value: undefined, done: true }
          return { value: events[i++], done: false }
        },
      }
    },
  }
}

async function run(events: Ev[]) {
  createMock.mockResolvedValue(makeStreamMock(events))

  const out = {
    emptyCompletions: 0,
    done: 0,
    error: null as unknown,
    progress: [] as Array<{ itemId: string; value: number; max: number }>,
  }
  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onEmptyCompletion: () => {
        out.emptyCompletions += 1
      },
      onImageProgress: ({ itemId, value, max }) => out.progress.push({ itemId, value, max }),
      onDone: () => {
        out.done += 1
        resolve()
      },
      onError: (err) => {
        out.error = err
        resolve()
      },
    })
  })
  return out
}

const completed: Ev = { type: 'response.completed', response: { status: 'completed' } }

describe('runZsStream round outcome', () => {
  beforeEach(() => {
    createMock.mockReset()
  })

  it('a stream that ends without a terminal frame is an interrupted error', async () => {
    const r = await run([
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Half an ans' },
    ])
    expect(r.done).toBe(0)
    expect(r.error).toBeInstanceOf(ZsServerError)
    expect((r.error as ZsServerError).code).toBe('stream_interrupted')
    expect(toErrorPayload(r.error).copy).toBe(SERVER_ERROR_CATALOG.stream_interrupted!.copy)
  })

  it('the same text closed by response.completed finishes cleanly', async () => {
    const r = await run([
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Half an ans' },
      completed,
    ])
    expect(r.error).toBeNull()
    expect(r.done).toBe(1)
    expect(r.emptyCompletions).toBe(0)
  })

  it("an in-stream error keeps the node's code and message", async () => {
    const r = await run([
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'partial' },
      { type: 'error', code: 'provider_overloaded', message: 'upstream busy' },
    ])
    expect(r.error).toBeInstanceOf(ZsServerError)
    const err = r.error as ZsServerError
    expect(err.code).toBe('provider_overloaded')
    expect(err.message).toBe('upstream busy')
    expect(toErrorPayload(err).copy).toBe(SERVER_ERROR_CATALOG.provider_overloaded!.copy)
  })

  it('a turn whose only text is whitespace returned nothing', async () => {
    const r = await run([
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: ' \n\t ' },
      completed,
    ])
    expect(r.error).toBeNull()
    expect(r.emptyCompletions).toBe(1)
  })

  it('draws image progress only when it has a total and an item', async () => {
    const r = await run([
      { type: 'response.zs_image.progress', item_id: 'ig_1', value: 1, max: 0 },
      { type: 'response.zs_image.progress', item_id: '', value: 1, max: 4 },
      { type: 'response.zs_image.progress', item_id: 'ig_1', value: 2, max: 4 },
      completed,
    ])
    expect(r.progress).toEqual([{ itemId: 'ig_1', value: 2, max: 4 }])
  })
})
