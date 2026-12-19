import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createMock, nodeBuiltinToolsMock, nodeModelInfoMock, retrieveDocsMock } = vi.hoisted(
  () => ({
    createMock: vi.fn(),
    nodeBuiltinToolsMock: vi.fn(),
    nodeModelInfoMock: vi.fn(),
    retrieveDocsMock: vi.fn(),
  }),
)

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)
vi.mock('../operators/catalog-snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/catalog-snapshot.ts')>()),
  nodeBuiltinTools: nodeBuiltinToolsMock,
  nodeModelInfo: nodeModelInfoMock,
}))
// Mock only retrieveDocs (the on-device execution) — keep the real tool
// definition, name, query parser, and result formatter so the wire shape and
// the branch key are exercised for real.
vi.mock('../docs-corpus/docs-retrieval.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docs-corpus/docs-retrieval.ts')>()
  return { ...actual, retrieveDocs: retrieveDocsMock }
})

import type { RunStreamOptions } from './pipeline.ts'
import { runTurn } from '../test/run-turn.ts'
import { setDocsToolEnabled } from './docs-tool-toggle.ts'
import type { ModelInfo } from './operator-details.ts'
import { ZEROSIGNAL_DOCS_TOOL_NAME } from '../docs-corpus/docs-retrieval.ts'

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

const docsCallEvents = (query: string, callId = 'call_1') => [
  {
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      id: callId.replace('call', 'fc'),
      call_id: callId,
      name: ZEROSIGNAL_DOCS_TOOL_NAME,
      arguments: JSON.stringify({ query }),
    },
  },
  { type: 'response.completed', response: {} },
]

const answerEvents = [
  { type: 'response.output_text.delta', item_id: 'm1', delta: 'Here is the answer.' },
  { type: 'response.completed', response: {} },
]

async function run(opts: {
  events: Array<Array<{ type: string; [k: string]: unknown }>>
  modelInfo?: ModelInfo | null
  docsTool?: boolean
  overrides?: Partial<RunStreamOptions>
}) {
  const {
    events,
    modelInfo = { toolUse: true } as ModelInfo,
    docsTool = true,
    overrides = {},
  } = opts
  createMock.mockReset()
  nodeBuiltinToolsMock.mockReset()
  nodeModelInfoMock.mockReset()
  retrieveDocsMock.mockReset()

  setDocsToolEnabled(docsTool)
  nodeBuiltinToolsMock.mockReturnValue([])
  nodeModelInfoMock.mockReturnValue(modelInfo)
  retrieveDocsMock.mockResolvedValue([
    { page: 'Funding', heading: 'Funding › Buy with card', url: 'https://x/funding', text: 'card' },
  ])
  // Each createMock call returns the next scripted round of events.
  let round = 0
  createMock.mockImplementation(() => Promise.resolve(makeStreamMock(events[round++] ?? [])))

  await runTurn({
    messages: [{ role: 'user', content: 'how do I fund with a card?' }],
    signal: new AbortController().signal,
    onItemOpened: () => {},
    onTextDelta: () => {},
    onReasoningDelta: () => {},
    onToolCallDelta: () => {},
    onItemClosed: () => {},
    ...overrides,
  })

  return createMock.mock.calls.map((c) => c[0] as Record<string, unknown>)
}

const toolsOf = (body: Record<string, unknown>) =>
  (body.tools as Array<{ type: string; name?: string }> | undefined) ?? []
const hasDocsTool = (body: Record<string, unknown>) =>
  toolsOf(body).some((t) => t.type === 'function' && t.name === ZEROSIGNAL_DOCS_TOOL_NAME)

describe('zerosignal_docs advertisement gating', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('advertises the full-schema function tool when tool-capable and toggle on', async () => {
    const bodies = await run({ events: [answerEvents], docsTool: true })
    expect(hasDocsTool(bodies[0])).toBe(true)
    const tool = toolsOf(bodies[0]).find((t) => t.name === ZEROSIGNAL_DOCS_TOOL_NAME)!
    expect(tool.type).toBe('function')
    expect((tool as { parameters?: unknown }).parameters).toBeTruthy()
  })

  it('does not advertise when the toggle is off', async () => {
    const bodies = await run({ events: [answerEvents], docsTool: false })
    expect(hasDocsTool(bodies[0])).toBe(false)
  })

  it('does not advertise for a non-tool model (toolUse:false)', async () => {
    const bodies = await run({
      events: [answerEvents],
      docsTool: true,
      modelInfo: { toolUse: false } as ModelInfo,
    })
    expect(hasDocsTool(bodies[0])).toBe(false)
  })

  it('is suppressed on the summariser path (suppressTools)', async () => {
    const bodies = await run({
      events: [answerEvents],
      docsTool: true,
      overrides: { suppressTools: true },
    })
    expect(hasDocsTool(bodies[0])).toBe(false)
  })
})

describe('zerosignal_docs bounded round loop', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('runs local retrieval and a single follow-up round carrying the tool result', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const bodies = await run({ events: [docsCallEvents('fund with a card'), answerEvents] })

    // Two paid rounds: the tool-call round and the grounded-answer round.
    expect(bodies).toHaveLength(2)
    // Retrieval ran locally with the model's query — and no network dispatch.
    expect(retrieveDocsMock).toHaveBeenCalledWith('fund with a card')
    expect(fetchSpy).not.toHaveBeenCalled()

    // Round 2 input carries the function_call + function_call_output pair.
    const input = bodies[1].input as Array<{ type: string; call_id?: string }>
    const call = input.find((i) => i.type === 'function_call')
    const output = input.find((i) => i.type === 'function_call_output')
    expect(call?.call_id).toBe('call_1')
    expect(output?.call_id).toBe('call_1')

    // Round 2 drops the docs tool so it can't be re-called.
    expect(hasDocsTool(bodies[1])).toBe(false)
  })

  it('caps retrieval at one lookup even when the model re-calls docs', async () => {
    // Rounds 1 and 2 both emit a docs call; round 3 (recovery) answers. The cost
    // cap means retrieval runs exactly once — the second call is NOT retrieved.
    await run({
      events: [docsCallEvents('first'), docsCallEvents('second'), answerEvents],
    })
    expect(retrieveDocsMock).toHaveBeenCalledTimes(1)
    expect(retrieveDocsMock).toHaveBeenCalledWith('first')
    expect(retrieveDocsMock).not.toHaveBeenCalledWith('second')
  })

  it('runs exactly one force-answer recovery round on a second docs call', async () => {
    // Round 1 calls docs (retrieval + follow-up), round 2 re-calls docs, round 3
    // is the forced-answer recovery round.
    const bodies = await run({
      events: [docsCallEvents('first', 'call_1'), docsCallEvents('second', 'call_2'), answerEvents],
    })
    expect(bodies).toHaveLength(3)

    // Round 3 pairs the SECOND function_call (call_2) with a synthetic
    // function_call_output carrying the force-answer instruction, and drops the
    // docs tool so it can't be re-called.
    const input = bodies[2].input as Array<{
      type: string
      call_id?: string
      output?: string
    }>
    const output = input.find((i) => i.type === 'function_call_output' && i.call_id === 'call_2')
    expect(output).toBeTruthy()
    expect(output?.output).toContain('one lookup per turn')
    expect(output?.output).toContain('Do not call zerosignal_docs again')
    expect(hasDocsTool(bodies[2])).toBe(false)

    // Chaining: round 3 accumulates from the round-2 follow-up body — it carries
    // BOTH the first retrieval pair (call_1) and the recovery pair (call_2).
    const callIds = input.filter((i) => i.type === 'function_call').map((i) => i.call_id)
    expect(callIds).toEqual(['call_1', 'call_2'])
  })

  it('caps the recovery at one round (a third docs call is not retried)', async () => {
    // Every round emits a docs call: round 1 retrieval + follow-up, round 2 →
    // recovery, round 3 re-calls docs again → the loop stops (no fourth round).
    const secondCall = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          id: 'fc_3',
          call_id: 'call_3',
          name: ZEROSIGNAL_DOCS_TOOL_NAME,
          arguments: JSON.stringify({ query: 'third' }),
        },
      },
      { type: 'response.completed', response: {} },
    ]
    const bodies = await run({
      events: [docsCallEvents('first'), docsCallEvents('second'), secondCall, answerEvents],
    })
    expect(bodies).toHaveLength(3)
    expect(retrieveDocsMock).toHaveBeenCalledTimes(1)
  })

  it('does not run a follow-up round when the model makes no docs call', async () => {
    const bodies = await run({ events: [answerEvents] })
    expect(bodies).toHaveLength(1)
    expect(retrieveDocsMock).not.toHaveBeenCalled()
  })

  it('makes no second round when the tool is toggled off even if a call somehow arrives', async () => {
    // Tool off ⇒ not advertised ⇒ offerDocsTool false ⇒ the loop never executes
    // retrieval or a follow-up, even if a stray function_call event appears.
    const bodies = await run({ events: [docsCallEvents('x'), answerEvents], docsTool: false })
    expect(bodies).toHaveLength(1)
    expect(retrieveDocsMock).not.toHaveBeenCalled()
  })
})

describe('docs-unanswered no-answer signal', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  // A visible-answer message whose content is only whitespace — the captured
  // glm-4.5-flash "\n" case. Counts as NO answer.
  const whitespaceAnswer = [
    { type: 'response.output_text.delta', item_id: 'm1', delta: '\n' },
    { type: 'response.completed', response: {} },
  ]

  // A follow-up round whose only output is a server-side tool round — a non-text
  // renderable answer. Counts as an answer.
  const serverToolAnswer = [
    {
      type: 'response.zs_tool_call.in_progress',
      item_id: 'zt1',
      tool: 'zs_web_search',
      call_id: 'ct1',
    },
    { type: 'response.completed', response: {} },
  ]

  const runFired = async (events: Array<Array<{ type: string; [k: string]: unknown }>>) => {
    let fired = 0
    await run({ events, overrides: { onToolUnanswered: () => (fired += 1) } })
    return fired
  }

  it('fires when the recovery round still returns no answer (re-call + whitespace)', async () => {
    const fired = await runFired([
      docsCallEvents('first'),
      docsCallEvents('second'),
      whitespaceAnswer,
    ])
    expect(fired).toBe(1)
  })

  it('treats a whitespace-only ("\\n") follow-up message as no answer', async () => {
    const fired = await runFired([docsCallEvents('first'), whitespaceAnswer])
    expect(fired).toBe(1)
  })

  it('does NOT fire when the docs turn answers normally', async () => {
    const fired = await runFired([docsCallEvents('first'), answerEvents])
    expect(fired).toBe(0)
  })

  it('does NOT fire on a plain turn that never calls docs', async () => {
    const fired = await runFired([answerEvents])
    expect(fired).toBe(0)
  })

  it('does NOT fire when a docs turn answers with a non-text renderable (server tool)', async () => {
    const fired = await runFired([docsCallEvents('first'), serverToolAnswer])
    expect(fired).toBe(0)
  })
})
