import { beforeEach, describe, expect, it, vi } from 'vitest'

// SPEC §5.3 "Consuming the settlement tail": a terminal frame is followed on
// the wire by `zs-settle-group`, `zs-receipt`, `[DONE]` — the settlement tail.
// The SDK's receipt verification and ack-settle only advance while something
// downstream keeps pulling its events, so leaving the event loop the moment an
// error event arrives cancels the reader mid-tail: the receipt is never
// opened, ack-settle never fires, and the ticket sits PENDING(operator) until
// settleLapsed finalizes whatever the operator claimed — with the payer
// holding no receipt to verify or protest it, because settleLapsed reads payer
// silence as acceptance.
//
// So a terminal error must be LATCHED and surfaced after the stream ends, not
// thrown from inside the loop. These tests pin that by counting how far the
// node's events were pulled: every event after the error must still be consumed.

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { runZsStream } from './pipeline'

// Counts pulls and records whether the consumer bailed early. `return()` is
// what a `throw`/`break` inside `for await` invokes on the iterator — the exact
// signal that the underlying reader is being cancelled.
function makeCountingStreamMock(events: Array<{ type: string; [k: string]: unknown }>) {
  const state = { pulled: 0, returned: false }
  const stream = {
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          if (i >= events.length) return { value: undefined, done: true }
          state.pulled += 1
          return { value: events[i++], done: false }
        },
        async return() {
          state.returned = true
          return { value: undefined, done: true }
        },
      }
    },
  }
  return { stream, state }
}

async function run(events: Array<{ type: string; [k: string]: unknown }>): Promise<{
  pulled: number
  returned: boolean
  error: unknown
  done: boolean
  emptyCompletions: number
  incompletes: number
}> {
  const { stream, state } = makeCountingStreamMock(events)
  createMock.mockResolvedValue(stream)

  let error: unknown = null
  let done = false
  let emptyCompletions = 0
  let incompletes = 0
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
        emptyCompletions += 1
      },
      onIncomplete: () => {
        incompletes += 1
      },
      onDone: () => {
        done = true
        resolve()
      },
      onError: (err) => {
        error = err
        resolve()
      },
    })
  })
  return {
    pulled: state.pulled,
    returned: state.returned,
    error,
    done,
    emptyCompletions,
    incompletes,
  }
}

describe('runZsStream drains the settlement tail past a terminal error', () => {
  beforeEach(() => {
    createMock.mockReset()
  })

  it('keeps reading after an in-stream error event, then surfaces it', async () => {
    // The shape that stranded ticket ldHkQ5X…: an upstream 400 the node sealed
    // as an error frame. The two events after it stand in for the frames the
    // envelope layer needs to see (settle group, receipt) before `[DONE]`.
    const { pulled, error, done, emptyCompletions } = await run([
      { type: 'response.created', response: { id: 'resp_1' } },
      {
        type: 'error',
        code: 'invalid_request_error',
        message: 'invalid temperature: only 1 is allowed for this model',
      },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: '' },
      { type: 'response.completed', response: { status: 'completed' } },
    ])
    expect(pulled).toBe(4) // every event consumed — nothing abandoned
    expect(done).toBe(false)
    expect(error).toBeTruthy()
    expect((error as { message?: string }).message).toContain('invalid temperature')
    // Reading on is for the settlement tail, not for narrating the tail's
    // events: a completion behind a latched error must not add a "returned
    // nothing" notice to a turn whose real cause is the error.
    expect(emptyCompletions).toBe(0)
  })

  it('suppresses the truncation notice when response.incomplete trails an error', async () => {
    const { error, incompletes } = await run([
      { type: 'error', code: 'server_error', message: 'boom' },
      {
        type: 'response.incomplete',
        response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
      },
    ])
    expect((error as { message?: string }).message).toContain('boom')
    expect(incompletes).toBe(0)
  })

  it('still reports an empty clean completion when no error is latched', async () => {
    // The suppression must be scoped to the latched-error case — a genuinely
    // empty reasoning-only turn still needs its footer notice.
    const { emptyCompletions, done } = await run([
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.completed', response: { status: 'completed' } },
    ])
    expect(emptyCompletions).toBe(1)
    expect(done).toBe(true)
  })

  it('keeps reading after response.failed, then surfaces it', async () => {
    const { pulled, error } = await run([
      { type: 'response.created', response: { id: 'resp_1' } },
      {
        type: 'response.failed',
        response: { error: { code: 'server_error', message: 'upstream exploded' } },
      },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: '' },
    ])
    expect(pulled).toBe(3)
    expect((error as { message?: string }).message).toContain('upstream exploded')
    expect((error as { code?: string }).code).toBe('server_error')
  })

  it('reports the FIRST terminal error when several arrive', async () => {
    // Latching must not let a later, less informative error overwrite the cause.
    const { error } = await run([
      { type: 'error', code: 'a', message: 'first cause' },
      { type: 'error', code: 'b', message: 'second cause' },
    ])
    expect((error as { message?: string }).message).toContain('first cause')
  })

  it('still completes normally when no error arrives', async () => {
    const { pulled, error, done } = await run([
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'hi' },
      { type: 'response.completed', response: { status: 'completed' } },
    ])
    expect(pulled).toBe(3)
    expect(error).toBeNull()
    expect(done).toBe(true)
  })
})
