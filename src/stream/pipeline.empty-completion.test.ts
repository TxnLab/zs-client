import { beforeEach, describe, expect, it, vi } from 'vitest'

// A clean-but-empty reasoning-only turn (DeepSeek-R1 streams its scratchpad,
// ends mid-thought, and closes on `response.completed` with NO message/tool/
// image output) must fire `onEmptyCompletion` so the listener can surface a
// footer notice — and must NOT fire `onIncomplete` (that's the orthogonal
// upstream-truncation signal). Any renderable output suppresses the signal.

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { runTurn } from '../test/run-turn.ts'

function makeStreamMock(events: Array<{ type: string; [k: string]: unknown }>) {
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

async function run(events: Array<{ type: string; [k: string]: unknown }>): Promise<{
  emptyCompletions: number
  incompletes: Array<{ reason: string }>
}> {
  createMock.mockResolvedValue(makeStreamMock(events))

  let emptyCompletions = 0
  const incompletes: Array<{ reason: string }> = []
  const controller = new AbortController()
  await runTurn({
    messages: [{ role: 'user', content: 'hi' }],
    signal: controller.signal,
    onItemOpened: () => {},
    onTextDelta: () => {},
    onReasoningDelta: () => {},
    onToolCallDelta: () => {},
    onItemClosed: () => {},
    onEmptyCompletion: () => {
      emptyCompletions += 1
    },
    onIncomplete: (info) => incompletes.push(info),
  })
  return { emptyCompletions, incompletes }
}

describe('runZsStream clean-but-empty completion', () => {
  beforeEach(() => {
    createMock.mockReset()
  })

  it('fires onEmptyCompletion once on a reasoning-only clean completion', async () => {
    // Mirrors the captured DeepSeek-R1 diagnostic: reasoning deltas, a reasoning
    // item close, then a clean `response.completed` carrying only the reasoning
    // item — no message text, no tool call.
    const { emptyCompletions, incompletes } = await run([
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', delta: 'We are given a ' },
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', delta: 'question about MU…' },
      {
        type: 'response.output_item.done',
        item: { type: 'reasoning', id: 'rs_1', content: [] },
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 20, output_tokens: 600, total_tokens: 620 },
        },
      },
    ])
    expect(emptyCompletions).toBe(1)
    // The clean-but-empty signal is distinct from truncation.
    expect(incompletes).toEqual([])
  })

  it('does NOT fire onEmptyCompletion when the turn produced visible answer text', async () => {
    const { emptyCompletions } = await run([
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', delta: 'thinking…' },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Here is my answer.' },
      {
        type: 'response.output_item.done',
        item: { type: 'message', id: 'msg_1', content: [] },
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 },
        },
      },
    ])
    expect(emptyCompletions).toBe(0)
  })

  it('does NOT fire onEmptyCompletion when the turn emitted a function call', async () => {
    // A tool/function call is renderable output that did work — even with no
    // visible answer text, the turn is not "empty".
    const { emptyCompletions } = await run([
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', delta: 'need a search' },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'c1',
          name: 'some_tool',
          arguments: '',
        },
      },
      {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'c1',
          name: 'some_tool',
          arguments: '{}',
        },
      },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: { input_tokens: 20, output_tokens: 40, total_tokens: 60 },
        },
      },
    ])
    expect(emptyCompletions).toBe(0)
  })
})
