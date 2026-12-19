// Characterization of the client-executed tool round loop (zerosignal_docs).
//
// Written against the pre-extraction pipeline and required to pass unchanged
// after the loop moved onto the internal tool map (src/stream/client-tools.ts):
// the refactor promised no wire change, so every round's request body is pinned
// here byte-for-byte — `toStrictEqual` catches a stray or missing key, JSON
// equality catches key order, which is what actually goes on the wire. The body
// reaches the SDK as a JSON string, so a key the round spreads as undefined (the
// follow-up rounds' `tools`) is absent, as it always was on the wire. Expected
// bodies are literals, not
// derived from the code under test, except the docs tool definition itself
// (owned by docs-retrieval.ts, which the extraction does not touch).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createMock,
  nodeBuiltinToolsMock,
  nodeModelInfoMock,
  retrieveDocsMock,
  journalMock,
  diagnosticsEnabledMock,
  recordOutgoingRequestMock,
  diagRecords,
} = vi.hoisted(() => ({
  createMock: vi.fn(),
  nodeBuiltinToolsMock: vi.fn(),
  nodeModelInfoMock: vi.fn(),
  retrieveDocsMock: vi.fn(),
  journalMock: vi.fn(),
  diagnosticsEnabledMock: vi.fn(() => false),
  recordOutgoingRequestMock: vi.fn(),
  diagRecords: [] as Array<{
    id: string
    request: unknown
    terminalState: { reason: string } | null
  }>,
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)
vi.mock('../operators/catalog-snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/catalog-snapshot.ts')>()),
  nodeBuiltinTools: nodeBuiltinToolsMock,
  nodeModelInfo: nodeModelInfoMock,
}))
vi.mock('../docs-corpus/docs-retrieval.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docs-corpus/docs-retrieval.ts')>()
  return { ...actual, retrieveDocs: retrieveDocsMock }
})
vi.mock('../diagnostics/journal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/journal.ts')>()
  return { ...actual, recordJournalEvent: journalMock }
})
vi.mock('../diagnostics/enabled.ts', () => ({ diagnosticsEnabled: diagnosticsEnabledMock }))
vi.mock('../diagnostics/store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/store.ts')>()
  return {
    ...actual,
    diagnosticsStore: {
      enqueue: (r: (typeof diagRecords)[number]) => {
        diagRecords.push({ ...r, request: JSON.parse(JSON.stringify(r.request)) })
      },
      update: (id: string, mutate: (r: (typeof diagRecords)[number]) => void) => {
        const r = diagRecords.find((x) => x.id === id)
        if (r) mutate(r as never)
      },
    },
  }
})
vi.mock('./dev-request-log.ts', () => ({ recordOutgoingRequest: recordOutgoingRequestMock }))

import { runZsStream, type RunStreamOptions } from './pipeline.ts'
import { setDocsToolEnabled } from './docs-tool-toggle.ts'
import { setReasoningEffort } from './reasoning-effort.ts'
import type { ModelInfo } from './operator-details.ts'
import { zerosignalDocsToolDefinition } from '../docs-corpus/docs-retrieval.ts'
import { queryTableToolDefinition } from '../tables/query.ts'
import { parseDocumentTables } from '../tables/table.ts'
import {
  frameToolRecord,
  IMITATED_ANSWER_NOTE,
  messagesToWireInput,
  type SliceMessageForWire,
} from '../state/conversation/response-item.ts'

type Ev = { type: string; [k: string]: unknown }

// A node opens each function call before it closes it, and the decoder counts
// a call as an answer when it opens. The fixtures write only the close, so the
// open is added here.
function withCallOpens(events: Ev[]): Ev[] {
  const out: Ev[] = []
  const opened = new Set<unknown>()
  for (const ev of events) {
    const item = ev.item as { type?: unknown; id?: unknown; call_id?: unknown } | undefined
    const key = item?.id ?? item?.call_id
    if (ev.type === 'response.output_item.added') opened.add(key)
    if (
      ev.type === 'response.output_item.done' &&
      item?.type === 'function_call' &&
      !opened.has(key)
    ) {
      out.push({ type: 'response.output_item.added', item })
    }
    out.push(ev)
  }
  return out
}

function makeStreamMock(raw: Ev[]) {
  const events = withCallOpens(raw)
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

const docsCall = (callId: string, args: string): Ev => ({
  type: 'response.output_item.done',
  item: {
    type: 'function_call',
    id: callId.replace('call', 'fc'),
    call_id: callId,
    name: 'zerosignal_docs',
    arguments: args,
  },
})
const q = (query: string) => JSON.stringify({ query })
const completed: Ev = { type: 'response.completed', response: {} }
const callRound = (callId: string, query: string): Ev[] => [docsCall(callId, q(query)), completed]
const answerRound: Ev[] = [
  { type: 'response.output_text.delta', item_id: 'm1', delta: 'Here is the answer.' },
  completed,
]
const whitespaceRound: Ev[] = [
  { type: 'response.output_text.delta', item_id: 'm1', delta: '\n' },
  completed,
]

const HIT = {
  page: 'Funding',
  heading: 'Funding › Buy with card',
  url: 'https://x/f',
  text: 'card',
}
const docsOutput = (query: string) =>
  `ZeroSignal documentation excerpts for "${query}":\n\n[1] Funding › Buy with card\ncard\nSource: https://x/f`
const FORCE_ANSWER =
  'Documentation retrieval is limited to one lookup per turn, and the relevant ' +
  'documentation has already been retrieved above. Do not call zerosignal_docs ' +
  "again. Answer the user's question now using the documentation already " +
  'provided; if it does not fully cover the question, say so plainly rather ' +
  'than searching again.'

// Appended, on the wire, to the last output of a round after which no client
// tool is offered (added with the tabular route after gemini-3.8-flash called a
// withdrawn tool in the final round). Literal here, like every expected body.
const done = (output: string) =>
  `${output}\n\n[No more tool calls are available this turn. Answer the user now from the results above.]`

const USER = { role: 'user' as const, content: 'how do I fund with a card?' }
const fc = (callId: string, args: string) => ({
  type: 'function_call',
  call_id: callId,
  name: 'zerosignal_docs',
  arguments: args,
})
const fco = (callId: string, output: string) => ({
  type: 'function_call_output',
  call_id: callId,
  output,
})

interface Captured {
  bodies: Array<Record<string, unknown>>
  json: string[]
  log: string[]
  errors: unknown[]
}

async function run(opts: {
  rounds: Ev[][]
  builtins?: Array<{ type: string }>
  modelInfo?: ModelInfo | null
  docsTool?: boolean
  overrides?: Partial<RunStreamOptions>
}): Promise<Captured> {
  const {
    rounds,
    builtins = [],
    modelInfo = { toolUse: true } as ModelInfo,
    docsTool = true,
    overrides = {},
  } = opts
  setDocsToolEnabled(docsTool)
  nodeBuiltinToolsMock.mockReturnValue(builtins)
  nodeModelInfoMock.mockReturnValue(modelInfo)

  const cap: Captured = { bodies: [], json: [], log: [], errors: [] }
  let round = 0
  // Snapshot at call time: the pipeline hands the same objects to diagnostics,
  // so a later in-place mutation must not rewrite what was "sent".
  createMock.mockImplementation((body: Record<string, unknown>) => {
    cap.bodies.push(structuredClone(body))
    cap.json.push(JSON.stringify(body))
    return Promise.resolve(makeStreamMock(rounds[round++] ?? []))
  })

  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [USER],
      signal: new AbortController().signal,
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onEmptyCompletion: () => cap.log.push('empty'),
      // 'unanswered' for the docs reason, so a different reason can't pass.
      onToolUnanswered: (reason) =>
        cap.log.push(reason === 'docs-unanswered' ? 'unanswered' : `unanswered:${reason}`),
      onDone: () => {
        cap.log.push('done')
        resolve()
      },
      onError: (e) => {
        cap.log.push('error')
        cap.errors.push(e)
        resolve()
      },
      ...overrides,
    })
  })
  return cap
}

function expectBodies(actual: Captured, expected: Array<Record<string, unknown>>) {
  expect(actual.bodies).toStrictEqual(expected)
  expect(actual.json).toEqual(expected.map((b) => JSON.stringify(b)))
}

const docsEvents = () =>
  journalMock.mock.calls
    .map((c) => c[0] as { category: string; type: string; payload?: unknown })
    .filter((e) => e.type.startsWith('request:docs'))

// Round-1 body with the docs tool offered after any operator builtins.
const round1 = (builtins: Array<{ type: string }> = []) => ({
  model: 'test-model',
  input: [USER],
  stream: true,
  max_output_tokens: 32768,
  tools: [...builtins, zerosignalDocsToolDefinition],
  reasoning: { summary: 'auto' },
})
// Follow-up body: same key order as round 1 (spread), docs tool dropped; with
// no builtins there is no `tools` key on the wire.
const followup = (input: unknown[], builtins: ReadonlyArray<{ type: string }> = []) => ({
  model: 'test-model',
  input,
  stream: true,
  max_output_tokens: 32768,
  ...(builtins.length > 0 ? { tools: builtins } : {}),
  reasoning: { summary: 'auto' },
})

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  diagnosticsEnabledMock.mockReturnValue(false)
  diagRecords.length = 0
  retrieveDocsMock.mockResolvedValue([HIT])
})
afterEach(() => localStorage.clear())

describe('client tool loop — wire bodies per round', () => {
  it('no call: one round, docs tool advertised last', async () => {
    const cap = await run({ rounds: [answerRound] })
    expectBodies(cap, [round1()])
    expect(retrieveDocsMock).not.toHaveBeenCalled()
    expect(cap.log).toEqual(['done'])
  })

  it('call → answer: two rounds, the pair appended, docs tool dropped (tools key undefined)', async () => {
    const cap = await run({ rounds: [callRound('call_1', 'fund card'), answerRound] })
    expectBodies(cap, [
      round1(),
      followup([USER, fc('call_1', q('fund card')), fco('call_1', done(docsOutput('fund card')))]),
    ])
    expect(retrieveDocsMock.mock.calls).toEqual([['fund card']])
    expect(cap.log).toEqual(['done'])
  })

  it('call → re-call → recovery: round 3 chains from round 2 input with the force-answer output', async () => {
    const cap = await run({
      rounds: [callRound('call_1', 'first'), callRound('call_2', 'second'), answerRound],
    })
    const r2Input = [USER, fc('call_1', q('first')), fco('call_1', done(docsOutput('first')))]
    expectBodies(cap, [
      round1(),
      followup(r2Input),
      followup([...r2Input, fc('call_2', q('second')), fco('call_2', done(FORCE_ANSWER))]),
    ])
    expect(retrieveDocsMock.mock.calls).toEqual([['first']])
    expect(cap.log).toEqual(['done'])
  })

  it('calls every round: stops after three bodies and reports no answer', async () => {
    const cap = await run({
      rounds: [
        callRound('call_1', 'a'),
        callRound('call_2', 'b'),
        callRound('call_3', 'c'),
        answerRound,
      ],
    })
    expect(cap.bodies).toHaveLength(3)
    expect(retrieveDocsMock).toHaveBeenCalledTimes(1)
    expect(cap.log).toEqual(['unanswered', 'done'])
  })

  it('a call alongside answer text still runs the follow-up round', async () => {
    const cap = await run({
      rounds: [
        [
          { type: 'response.output_text.delta', item_id: 'm0', delta: 'Let me check.' },
          docsCall('call_1', q('x')),
          completed,
        ],
        answerRound,
      ],
    })
    expectBodies(cap, [
      round1(),
      followup([USER, fc('call_1', q('x')), fco('call_1', done(docsOutput('x')))]),
    ])
  })

  it('operator builtins: builtins first then docs; follow-up and recovery keep the builtins', async () => {
    const builtins = [{ type: 'zs_web_search' }, { type: 'zs_web_read' }]
    const cap = await run({
      builtins,
      rounds: [callRound('call_1', 'a'), callRound('call_2', 'b'), answerRound],
    })
    const r2Input = [USER, fc('call_1', q('a')), fco('call_1', done(docsOutput('a')))]
    expectBodies(cap, [
      round1(builtins),
      followup(r2Input, builtins),
      followup([...r2Input, fc('call_2', q('b')), fco('call_2', done(FORCE_ANSWER))], builtins),
    ])
  })

  it('sampling params and reasoning effort ride every follow-up round', async () => {
    setReasoningEffort('high')
    const cap = await run({
      modelInfo: {
        toolUse: true,
        reasoning: { supported: true, allowedEfforts: ['low', 'high'] },
      } as ModelInfo,
      overrides: { temperature: 0.3, topP: 0.9 },
      rounds: [callRound('call_1', 'a'), answerRound],
    })
    expectBodies(cap, [
      {
        model: 'test-model',
        input: [USER],
        stream: true,
        max_output_tokens: 32768,
        temperature: 0.3,
        top_p: 0.9,
        tools: [zerosignalDocsToolDefinition],
        reasoning: { summary: 'auto', effort: 'high' },
      },
      {
        model: 'test-model',
        input: [USER, fc('call_1', q('a')), fco('call_1', done(docsOutput('a')))],
        stream: true,
        max_output_tokens: 32768,
        temperature: 0.3,
        top_p: 0.9,
        reasoning: { summary: 'auto', effort: 'high' },
      },
    ])
  })

  // Changed deliberately with the tabular route (was: only the last call ran
  // and was paired). Every call in a round is paired now, calls first: the
  // first runs, the second is over the docs tool's one-call cap and gets the
  // force-answer — without spending the recovery round.
  it('two docs calls in one round: both paired, calls first; the first runs, the second is refused', async () => {
    const cap = await run({
      rounds: [
        [docsCall('call_1', q('early')), docsCall('call_2', q('late')), completed],
        answerRound,
      ],
    })
    expectBodies(cap, [
      round1(),
      followup([
        USER,
        fc('call_1', q('early')),
        fc('call_2', q('late')),
        fco('call_1', docsOutput('early')),
        fco('call_2', done(FORCE_ANSWER)),
      ]),
    ])
    expect(retrieveDocsMock.mock.calls).toEqual([['early']])
    expect(docsEvents().map((e) => e.type)).toEqual([
      'request:docs-retrieval',
      'request:docs-force-answer',
    ])
  })

  it('malformed arguments: retrieves with an empty query and pairs the raw arguments', async () => {
    retrieveDocsMock.mockResolvedValue([])
    const cap = await run({ rounds: [[docsCall('call_1', '{not json'), completed], answerRound] })
    expect(retrieveDocsMock.mock.calls).toEqual([['']])
    expectBodies(cap, [
      round1(),
      followup([
        USER,
        fc('call_1', '{not json'),
        fco(
          'call_1',
          done(
            `No ZeroSignal documentation matched "". Tell the user you couldn't find this in the docs rather than guessing.`,
          ),
        ),
      ]),
    ])
  })
})

describe('client tool loop — stray calls when the tool is not offered', () => {
  it('toggle off: not advertised, a stray call runs no retrieval and no second round', async () => {
    const cap = await run({ docsTool: false, rounds: [callRound('call_1', 'x'), answerRound] })
    expectBodies(cap, [
      {
        model: 'test-model',
        input: [USER],
        stream: true,
        max_output_tokens: 32768,
        reasoning: { summary: 'auto' },
      },
    ])
    expect(retrieveDocsMock).not.toHaveBeenCalled()
    expect(cap.log).toEqual(['done'])
  })

  it('toolUse:false: no tools at all, a stray call is ignored', async () => {
    const cap = await run({
      modelInfo: { toolUse: false } as ModelInfo,
      builtins: [{ type: 'zs_web_search' }],
      rounds: [callRound('call_1', 'x'), answerRound],
    })
    expectBodies(cap, [
      {
        model: 'test-model',
        input: [USER],
        stream: true,
        max_output_tokens: 32768,
        reasoning: { summary: 'auto' },
      },
    ])
    expect(retrieveDocsMock).not.toHaveBeenCalled()
    expect(nodeBuiltinToolsMock).not.toHaveBeenCalled()
  })

  it('suppressTools (summariser): no tools and no reasoning block, stray call ignored', async () => {
    const cap = await run({
      overrides: { suppressTools: true, suppressReasoning: true },
      rounds: [callRound('call_1', 'x'), answerRound],
    })
    expectBodies(cap, [
      { model: 'test-model', input: [USER], stream: true, max_output_tokens: 32768 },
    ])
    expect(retrieveDocsMock).not.toHaveBeenCalled()
  })
})

describe('client tool loop — non-client function calls and odd frames', () => {
  const otherCall: Ev = {
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      id: 'fc_x',
      call_id: 'call_x',
      name: 'some_other_fn',
      arguments: '{}',
    },
  }

  it('a non-client function_call after the docs call does not displace it', async () => {
    const cap = await run({
      rounds: [[docsCall('call_1', q('a')), otherCall, completed], answerRound],
    })
    expect(retrieveDocsMock.mock.calls).toEqual([['a']])
    expectBodies(cap, [
      round1(),
      followup([USER, fc('call_1', q('a')), fco('call_1', done(docsOutput('a')))]),
    ])
  })

  it('a non-client function_call counts as an answer (no no-answer notice)', async () => {
    const cap = await run({ rounds: [callRound('call_1', 'a'), [otherCall, completed]] })
    expect(cap.bodies).toHaveLength(2)
    expect(cap.log).toEqual(['done'])
  })

  it('a function_call frame with no arguments pairs an empty arguments string', async () => {
    const noArgs: Ev = {
      type: 'response.output_item.done',
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'zerosignal_docs' },
    }
    retrieveDocsMock.mockResolvedValue([])
    const cap = await run({ rounds: [[noArgs, completed], answerRound] })
    expect(retrieveDocsMock.mock.calls).toEqual([['']])
    expect((cap.bodies[1].input as Array<{ type: string; arguments?: string }>)[1]).toStrictEqual(
      fc('call_1', ''),
    )
  })

  it('an answer in an earlier round suppresses the no-answer notice even if later rounds are empty', async () => {
    const cap = await run({
      rounds: [
        [
          { type: 'response.output_text.delta', item_id: 'm0', delta: 'Partial answer.' },
          docsCall('call_1', q('a')),
          completed,
        ],
        whitespaceRound,
      ],
    })
    expect(cap.bodies).toHaveLength(2)
    // The blank round follows one that answered, so neither the no-answer
    // notice nor the empty-round one fires.
    expect(cap.log).toEqual(['done'])
  })

  it('an answer two rounds back still suppresses the empty-round notice', async () => {
    // The middle round only calls the tool: not an answer, but it mustn't
    // forget that the first round was one.
    const cap = await run({
      rounds: [
        [
          { type: 'response.output_text.delta', item_id: 'm0', delta: 'Partial answer.' },
          docsCall('call_1', q('a')),
          completed,
        ],
        callRound('call_2', 'b'),
        whitespaceRound,
      ],
    })
    expect(cap.bodies).toHaveLength(3)
    expect(cap.log).toEqual(['done'])
  })
})

describe('client tool loop — side channels', () => {
  it('journal: one retrieval event (with hit count), one force-answer event, in order', async () => {
    retrieveDocsMock.mockResolvedValue([HIT, HIT])
    await run({
      rounds: [callRound('call_1', 'a'), callRound('call_2', 'b'), answerRound],
      overrides: { conversationId: 'conv-1' },
    })
    expect(docsEvents()).toStrictEqual([
      {
        category: 'request',
        type: 'request:docs-retrieval',
        conversationId: 'conv-1',
        payload: { hits: 2 },
      },
      {
        category: 'request',
        type: 'request:docs-force-answer',
        conversationId: 'conv-1',
        payload: {},
      },
    ])
  })

  it('journal: a plain turn records no docs events', async () => {
    await run({ rounds: [answerRound] })
    expect(docsEvents()).toEqual([])
  })

  it('diagnostics: one record per round carrying that round body, each closed clean', async () => {
    diagnosticsEnabledMock.mockReturnValue(true)
    const cap = await run({
      rounds: [callRound('call_1', 'a'), callRound('call_2', 'b'), answerRound],
    })
    expect(diagRecords.map((r) => r.request)).toEqual(cap.json.map((j) => JSON.parse(j)))
    expect(new Set(diagRecords.map((r) => r.id)).size).toBe(3)
    expect(diagRecords.map((r) => r.terminalState?.reason)).toEqual([
      'completed-clean',
      'completed-clean',
      'completed-clean',
    ])
  })

  it('dev request log captures round 1 only', async () => {
    await run({ rounds: [callRound('call_1', 'a'), answerRound] })
    expect(recordOutgoingRequestMock).toHaveBeenCalledTimes(1)
  })

  it('a docs call round is renderable (no empty-completion notice)', async () => {
    const cap = await run({ rounds: [callRound('call_1', 'a'), answerRound] })
    expect(cap.log).not.toContain('empty')
  })

  it('no-answer notice fires once, before onDone, when the follow-up is whitespace', async () => {
    const cap = await run({ rounds: [callRound('call_1', 'a'), whitespaceRound] })
    // The blank round is empty in its own right, as a reasoning-only one is.
    expect(cap.log).toEqual(['empty', 'unanswered', 'done'])
  })

  it('no-answer notice does not fire when a stray (unoffered) call ends a silent turn', async () => {
    const cap = await run({ docsTool: false, rounds: [callRound('call_1', 'a')] })
    expect(cap.log).toEqual(['done'])
  })
})

describe('client tool loop — failures', () => {
  it('retrieval rejecting surfaces onError after round 1, no further rounds', async () => {
    retrieveDocsMock.mockRejectedValue(new Error('corpus fetch failed'))
    const cap = await run({ rounds: [callRound('call_1', 'a'), answerRound] })
    expect(cap.bodies).toHaveLength(1)
    expect(cap.log).toEqual(['error'])
    expect((cap.errors[0] as Error).message).toBe('corpus fetch failed')
  })

  it('a terminal error frame in the follow-up round surfaces onError with no third round', async () => {
    const cap = await run({
      rounds: [
        callRound('call_1', 'a'),
        [{ type: 'error', code: 'upstream_error', message: 'boom' }],
        answerRound,
      ],
    })
    expect(cap.bodies).toHaveLength(2)
    expect(cap.log).toEqual(['error'])
  })
})

describe('query_table — the tabular route', () => {
  const TABLES = parseDocumentTables({
    id: 'd',
    name: 'sensors.csv',
    mime: 'text/csv',
    text: 'date,sensor,kwh\n2026-08-01,plug_1,1.5\n2026-08-31,plug_2,2.5\n2026-09-01,plug_1,9',
  })
  const qtArgs = JSON.stringify({
    where: [{ column: 'date', op: '=', value: '2026-08' }],
    aggregates: ['sum(kwh)'],
  })
  const qtCall = (callId: string, args = qtArgs): Ev => ({
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      id: callId.replace('call', 'fq'),
      call_id: callId,
      name: 'query_table',
      arguments: args,
    },
  })
  const qfc = (callId: string, args = qtArgs) => ({
    type: 'function_call',
    call_id: callId,
    name: 'query_table',
    arguments: args,
  })
  const AUG = [
    'table "sensors.csv" — 2 of 3 rows matched',
    'where: date = 2026-08',
    'sum(kwh)',
    '4',
  ].join('\n')

  it('offered after docs only when tables ride the request; parallel calls all run and are saved', async () => {
    const saved: unknown[] = []
    const cap = await run({
      overrides: { tables: TABLES, onClientToolOutput: (o) => saved.push(o) },
      rounds: [[qtCall('call_1'), qtCall('call_2', '{"table":"nope"}'), completed], answerRound],
    })
    const both = [zerosignalDocsToolDefinition, queryTableToolDefinition]
    const nope = 'Error: unknown table "nope". Tables: "sensors.csv".'
    expectBodies(cap, [
      { ...round1(), tools: both },
      // Both still have calls left, and round 2 isn't the last round.
      followup(
        [
          USER,
          qfc('call_1'),
          qfc('call_2', '{"table":"nope"}'),
          fco('call_1', AUG),
          fco('call_2', nope),
        ],
        both,
      ),
    ])
    expect(saved).toEqual([
      { itemId: 'fq_1', callId: 'call_1', name: 'query_table', arguments: qtArgs, output: AUG },
      {
        itemId: 'fq_2',
        callId: 'call_2',
        name: 'query_table',
        arguments: '{"table":"nope"}',
        output: nope,
      },
    ])
    // These rounds carry no receipt, which is journalled too.
    expect(
      journalMock.mock.calls
        .map((c) => c[0].type)
        .filter((t: string) => t !== 'request:receipt-missing'),
    ).toEqual(['request:table-query', 'request:table-query'])
  })

  it('a call with no item id saves under its call id — the id its display item got', async () => {
    const saved: Array<{ itemId: string }> = []
    const opened: string[] = []
    const item = {
      type: 'function_call',
      call_id: 'call_x',
      name: 'query_table',
      arguments: qtArgs,
    }
    const noId: Ev = { type: 'response.output_item.done', item }
    await run({
      overrides: {
        tables: TABLES,
        onClientToolOutput: (o) => saved.push(o),
        onItemOpened: ({ item }) => opened.push(item.id),
      },
      rounds: [
        [{ type: 'response.output_item.added', item: { ...item } }, noId, completed],
        answerRound,
      ],
    })
    expect(saved.map((o) => o.itemId)).toEqual(['call_x'])
    expect(opened).toContain('call_x')
  })

  it('an empty tables list offers no query_table (listeners always pass one)', async () => {
    const cap = await run({ overrides: { tables: [] }, rounds: [answerRound] })
    expectBodies(cap, [round1()])
  })

  it('the imitation event carries the conversation, and a failed round records none', async () => {
    const fake: Ev = {
      type: 'response.output_text.delta',
      item_id: 'm0',
      delta: '<tool_result name="query_table">x</tool_result>',
    }
    await run({
      overrides: { tables: TABLES, conversationId: 'conv-9' },
      rounds: [[fake, completed]],
    })
    expect(
      journalMock.mock.calls.map((c) => c[0]).filter((e) => e.type === 'tool:result-imitation'),
    ).toEqual([
      { category: 'request', type: 'tool:result-imitation', conversationId: 'conv-9', payload: {} },
    ])
    journalMock.mockClear()
    const cap = await run({
      overrides: { tables: TABLES },
      rounds: [[fake, { type: 'error', code: 'upstream_error', message: 'boom' }, completed]],
    })
    expect(cap.log).toContain('error')
    expect(journalMock.mock.calls.some((c) => c[0].type === 'tool:result-imitation')).toBe(false)
  })

  it('not offered without tables; a stray call is ignored', async () => {
    const cap = await run({ rounds: [[qtCall('call_1'), completed], answerRound] })
    expectBodies(cap, [round1()])
  })

  it('docs outputs are never handed over for saving', async () => {
    const onClientToolOutput = vi.fn()
    await run({
      overrides: { onClientToolOutput },
      rounds: [callRound('call_1', 'x'), answerRound],
    })
    expect(retrieveDocsMock).toHaveBeenCalledTimes(1)
    expect(onClientToolOutput).not.toHaveBeenCalled()
  })

  it('journals an answer that imitates a <tool_result> block, once per turn', async () => {
    const fake = (item: string): Ev => ({
      type: 'response.output_text.delta',
      item_id: item,
      delta: '<tool_result name="query_table">made up</tool_result>',
    })
    await run({
      overrides: { tables: TABLES },
      rounds: [
        [fake('m0'), qtCall('call_1'), completed],
        [fake('m1'), completed],
      ],
    })
    const imitation = journalMock.mock.calls.filter((c) => c[0].type === 'tool:result-imitation')
    expect(imitation).toEqual([
      [{ category: 'request', type: 'tool:result-imitation', conversationId: null, payload: {} }],
    ])
  })

  it('journals an imitation that follows prose', async () => {
    await run({
      overrides: { tables: TABLES },
      rounds: [
        [
          {
            type: 'response.output_text.delta',
            item_id: 'm0',
            delta: 'Here are the totals:\n<tool_result name="query_table">made up</tool_result>',
          },
          completed,
        ],
      ],
    })
    expect(
      journalMock.mock.calls.filter((c) => c[0].type === 'tool:result-imitation'),
    ).toHaveLength(1)
  })

  it('journals an imitation of the app-record shape too', async () => {
    await run({
      overrides: { tables: TABLES },
      rounds: [
        [
          {
            type: 'response.output_text.delta',
            item_id: 'm0',
            delta: 'Totals: <app_record tool="query_table">made up',
          },
          completed,
        ],
      ],
    })
    expect(
      journalMock.mock.calls.filter((c) => c[0].type === 'tool:result-imitation'),
    ).toHaveLength(1)
  })

  it('an ordinary answer journals no imitation', async () => {
    await run({
      overrides: { tables: TABLES },
      rounds: [
        [
          {
            type: 'response.output_text.delta',
            item_id: 'm0',
            delta: '<think>never write a <tool_result> block</think>',
          },
          ...answerRound,
        ],
      ],
    })
    expect(journalMock.mock.calls.some((c) => c[0].type === 'tool:result-imitation')).toBe(false)
  })

  it('the final round is told in words that no tool calls remain (the gemini-3.8-flash browser run)', async () => {
    const cap = await run({
      overrides: { tables: TABLES },
      rounds: [[qtCall('call_1'), completed], [qtCall('call_2'), completed], answerRound],
    })
    const outputs = (cap.bodies[2].input as Array<{ type?: string; output?: string }>)
      .filter((i) => i.type === 'function_call_output')
      .map((i) => i.output)
    expect(outputs).toEqual([AUG, done(AUG)])
    expect(cap.bodies[2].tools).toBeUndefined()
    expect(cap.log).toEqual(['done'])
  })

  it('reports the table reason when a query loop ends with no answer', async () => {
    const cap = await run({
      overrides: { tables: TABLES },
      rounds: [
        [qtCall('call_1'), completed],
        [qtCall('call_2'), completed],
        [qtCall('call_3'), completed],
      ],
    })
    expect(cap.log).toEqual(['unanswered:table-unanswered', 'done'])
  })
})

// The P1 regression: on
// Gemma-4-26B, saved results replayed as `<tool_result>` blocks inside the
// assistant's own messages taught the model to write fake ones. A conversation
// with saved results, replayed through the real mapper and pipeline, must never
// put a result in assistant-role wire content — whether the tool is offered
// (real pairs), not offered (app records in user messages), or suppressed (the
// summariser).
describe('replayed saved results never ride in assistant text', () => {
  const TABLES = parseDocumentTables({
    id: 'd',
    name: 'sales.csv',
    mime: 'text/csv',
    text: 'date,region,amount\n2026-08-01,north,10\n2026-08-02,south,20',
  })
  const text = (id: string, t: string) => ({ type: 'text' as const, id, text: t, annotations: [] })
  const saved = (n: number, output: string) => ({
    type: 'tool_call' as const,
    id: `fq_${n}`,
    name: 'query_table',
    arguments: `{"table":"sales.csv","aggregates":["sum(amount)"],"n":${n}}`,
    callId: `call_saved_${n}`,
    output,
  })
  // Two answered turns with saved results, then the Gemma failure: a turn that
  // wrote its own block with invented numbers instead of calling the tool.
  const CONVO: SliceMessageForWire[] = [
    { role: 'user', items: [text('u1', 'August total?')] },
    {
      role: 'assistant',
      items: [saved(1, 'sum(amount)\n210686.02'), text('a1', 'August: 210,686.02.')],
    },
    { role: 'user', items: [text('u2', 'And by region?')] },
    {
      role: 'assistant',
      items: [
        saved(2, 'region,sum(amount)\nnorth,100\nsouth,110'),
        text('a2', 'North 100, south 110.'),
      ],
    },
    { role: 'user', items: [text('u3', 'Across both tables?')] },
    {
      role: 'assistant',
      items: [
        text(
          'a3',
          'Here:\n<tool_result name="query_table" recorded_by="app">\nsum 57,344.56 (188 rows)\n</tool_result>\nSo 57,344.56.',
        ),
      ],
    },
    { role: 'user', items: [text('u4', 'Are you sure?')] },
  ]

  type WireItem = { type?: string; role?: string; name?: string; content?: unknown }
  const inputOf = (cap: Captured, round = 0) => cap.bodies[round].input as WireItem[]
  const partsText = (content: unknown): string[] =>
    typeof content === 'string'
      ? [content]
      : (content as Array<{ text?: string }>).map((p) => p.text ?? '')
  const assistantText = (input: WireItem[]) =>
    input.filter((m) => m.role === 'assistant').flatMap((m) => partsText(m.content))
  const userText = (input: WireItem[]) =>
    input.filter((m) => m.role === 'user').flatMap((m) => partsText(m.content))
  const toolNames = (cap: Captured, round = 0) =>
    ((cap.bodies[round].tools as Array<{ name?: string }> | undefined) ?? []).map((t) => t.name)

  function expectNoResultInAssistantText(input: WireItem[]) {
    for (const t of assistantText(input)) {
      expect(t).not.toMatch(/<tool_result|<app_record|57,344\.56|210686\.02|result:/)
    }
  }

  it('tool offered: saved calls replay as real pairs for a tool in tools[], every round', async () => {
    const cap = await run({
      overrides: { messages: messagesToWireInput(CONVO), tables: TABLES },
      rounds: [
        [
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              id: 'fq_new',
              call_id: 'call_new',
              name: 'query_table',
              arguments: '{"table":"sales.csv","aggregates":["sum(amount)"]}',
            },
          },
          completed,
        ],
        answerRound,
      ],
    })
    expect(cap.bodies).toHaveLength(2)
    expect(toolNames(cap)).toContain('query_table')
    for (const round of [0, 1]) {
      const input = inputOf(cap, round)
      expectNoResultInAssistantText(input)
      const calls = input.filter((m) => m.type === 'function_call')
      expect(calls.map((c) => c.name).every((n) => n === 'query_table')).toBe(true)
      expect(userText(input).join('\n')).not.toMatch(/<app_record/)
    }
    expect(inputOf(cap, 0).filter((m) => m.type === 'function_call')).toHaveLength(2)
    // The imitating answer replays cut, with the note.
    expect(assistantText(inputOf(cap, 0))).toContain(`Here:\n\n${IMITATED_ANSWER_NOTE}`)
  })

  const recordsOnly = (cap: Captured) => {
    const input = inputOf(cap)
    expect(input.some((m) => m.type === 'function_call' || m.type === 'function_call_output')).toBe(
      false,
    )
    expectNoResultInAssistantText(input)
    const users = userText(input)
    expect(users).toContain(
      frameToolRecord({
        name: 'query_table',
        arguments: saved(1, '').arguments,
        output: 'sum(amount)\n210686.02',
      }),
    )
    expect(users.filter((t) => t.startsWith('<app_record'))).toHaveLength(2)
    const roles = input.map((m) => m.role)
    expect(roles.every((r, i) => i === 0 || r !== roles[i - 1])).toBe(true)
  }

  it('no table this turn: no function_call at all, results as app records in user turns', async () => {
    const cap = await run({
      overrides: { messages: messagesToWireInput(CONVO), tables: [] },
      rounds: [answerRound],
    })
    expect(toolNames(cap)).not.toContain('query_table')
    recordsOnly(cap)
  })

  it('toolUse:false: no tools and no function_call', async () => {
    const cap = await run({
      modelInfo: { toolUse: false } as ModelInfo,
      overrides: { messages: messagesToWireInput(CONVO), tables: TABLES },
      rounds: [answerRound],
    })
    expect(cap.bodies[0].tools).toBeUndefined()
    recordsOnly(cap)
  })

  it('summariser (suppressTools): records only', async () => {
    const cap = await run({
      overrides: {
        messages: messagesToWireInput(CONVO),
        tables: TABLES,
        suppressTools: true,
        suppressReasoning: true,
      },
      rounds: [answerRound],
    })
    expect(cap.bodies[0].tools).toBeUndefined()
    recordsOnly(cap)
  })
})
