import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { journalMock } = vi.hoisted(() => ({ journalMock: vi.fn() }))
vi.mock('../diagnostics/journal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/journal.ts')>()
  return { ...actual, recordJournalEvent: journalMock }
})

import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses'
import {
  clientToolDefinitions,
  firstRoundClientTools,
  isClientToolName,
  MAX_CLIENT_TOOL_ROUNDS,
  offeredClientTools,
  OUT_OF_TOOLS_NOTE,
  QUERY_TABLE_MAX_CALLS,
  runClientToolLoop,
  type ClientRoundResult,
  type ClientTool,
  type ClientToolCall,
} from './client-tools.ts'
import { parseDocumentTables } from '../tables/table.ts'
import {
  demoteUnofferedToolCalls,
  messagesToWireInput,
  type ResponseItem,
} from '../state/conversation/response-item.ts'

// The docs tool alone can't reach most of the loop's branches (one call, one
// recovery), and its wire behaviour is pinned end-to-end in
// pipeline.client-tools.characterization.test.ts. These drive the loop directly
// with fake tools to cover what a second tool will exercise.

function fakeTool(
  name: string,
  maxCalls: number,
  saveOutput = false,
): ClientTool & { execute: ReturnType<typeof vi.fn> } {
  return {
    definition: { type: 'function', name, description: name, parameters: {} },
    maxCalls,
    isOffered: () => true,
    execute: vi.fn(async (call) => `${name} result for ${call.arguments}`),
    forceAnswer: { output: `${name} exhausted`, journalType: `request:${name}-force-answer` },
    saveOutput,
    unansweredReason: `${name}-unanswered`,
  }
}

const OPERATOR = [{ type: 'zs_web_search' }]
const FIRST: ResponseCreateParamsStreaming = {
  model: 'm',
  input: [{ role: 'user', content: 'q' }],
  stream: true,
}

// Script: each entry is the call the model makes that round (a tool name), the
// calls it makes in parallel (an array), or null to answer. Parallel calls get
// ids `call_<round>_<i>` and arguments `a<round>.<i>`.
async function drive(
  tools: ClientTool[],
  script: Array<string | string[] | null>,
  maxRounds?: number,
  offered: ClientTool[] = tools,
) {
  const bodies: ResponseCreateParamsStreaming[] = [FIRST]
  const saved: Array<[ClientToolCall, string]> = []
  let round = 0
  const runRound = vi.fn(async (): Promise<ClientRoundResult> => {
    const entry = script[round] ?? null
    round += 1
    if (entry === null) return { clientCalls: [], answered: true }
    const names = Array.isArray(entry) ? entry : [entry]
    return {
      clientCalls: names.map((name, i) => ({
        name,
        callId: Array.isArray(entry) ? `call_${round}_${i}` : `call_${round}`,
        arguments: Array.isArray(entry) ? `a${round}.${i}` : `a${round}`,
        itemId: `item_${round}_${i}`,
      })),
      answered: false,
    }
  })
  const result = await runClientToolLoop({
    firstBody: FIRST,
    operatorTools: OPERATOR,
    offered: new Map(offered.map((t) => [t.definition.name, t])),
    ctx: { conversationId: 'c', tables: [] },
    runRound,
    onNextRound: (b) => bodies.push(b),
    onToolOutput: (call, output) => saved.push([call, output]),
    maxRounds,
  })
  const toolNames = bodies.map((b) =>
    ((b.tools ?? []) as Array<{ type: string; name?: string }>).map((t) => t.name ?? t.type),
  )
  const outputs = (b: ResponseCreateParamsStreaming) =>
    (b.input as Array<{ type?: string; output?: string }>)
      .filter((i) => i.type === 'function_call_output')
      .map((i) => i.output)
  const added = (b: ResponseCreateParamsStreaming, prev: ResponseCreateParamsStreaming) =>
    (b.input as Array<{ type?: string; call_id?: string }>)
      .slice((prev.input as unknown[]).length)
      .map((i) => `${i.type}:${i.call_id}`)
  return { result, rounds: runRound.mock.calls.length, bodies, toolNames, outputs, added, saved }
}

/** An output followed by the out-of-tools note (the next round offers no
 *  client tool). */
const done = (output: string) => `${output}\n\n${OUT_OF_TOOLS_NOTE}`

beforeEach(() => journalMock.mockReset())

describe('runClientToolLoop', () => {
  it('two tools coexist: each executes, the final round offers no client tools', async () => {
    const a = fakeTool('a', 2)
    const b = fakeTool('b', 1)
    const r = await drive([a, b], ['a', 'b', null])
    expect(r.rounds).toBe(3)
    expect(a.execute).toHaveBeenCalledTimes(1)
    expect(b.execute).toHaveBeenCalledTimes(1)
    // Round 2 still offers both (a has a call left, b untouched); round 3 is
    // the last round so it carries only the operator builtins.
    expect(r.toolNames.slice(1)).toEqual([['zs_web_search', 'a', 'b'], ['zs_web_search']])
    expect(r.outputs(r.bodies[2])).toEqual(['a result for a1', done('b result for a2')])
    expect(r.result).toEqual({
      rounds: 3,
      executedAny: true,
      anyRealAnswer: true,
      unansweredReason: 'b-unanswered',
    })
  })

  it(`caps any tool at MAX_CLIENT_TOOL_ROUNDS - 1 executions (${MAX_CLIENT_TOOL_ROUNDS - 1}), whatever its maxCalls`, async () => {
    const a = fakeTool('a', 5)
    const r = await drive([a], ['a', 'a', 'a', 'a'])
    expect(a.execute).toHaveBeenCalledTimes(MAX_CLIENT_TOOL_ROUNDS - 1)
    expect(r.rounds).toBe(MAX_CLIENT_TOOL_ROUNDS)
    expect(journalMock).not.toHaveBeenCalled()
    expect(r.result).toEqual({
      rounds: 3,
      executedAny: true,
      anyRealAnswer: false,
      unansweredReason: 'a-unanswered',
    })
  })

  it('drops an exhausted tool from the next round but keeps the others', async () => {
    const a = fakeTool('a', 1)
    const b = fakeTool('b', 1)
    const r = await drive([a, b], ['a', null], 5)
    expect(r.toolNames[1]).toEqual(['zs_web_search', 'b'])
  })

  it('a re-call of an exhausted tool gets one recovery round with that tool’s output, then gives up', async () => {
    const a = fakeTool('a', 1)
    const r = await drive([a], ['a', 'a', 'a', null], 6)
    expect(a.execute).toHaveBeenCalledTimes(1)
    expect(r.rounds).toBe(3)
    expect(r.outputs(r.bodies[2])).toEqual([done('a result for a1'), done('a exhausted')])
    expect(journalMock).toHaveBeenCalledTimes(1)
    expect(journalMock).toHaveBeenCalledWith({
      category: 'request',
      type: 'request:a-force-answer',
      conversationId: 'c',
      payload: {},
    })
  })

  it('the recovery round withdraws every client tool, even ones with calls left', async () => {
    const a = fakeTool('a', 3)
    const b = fakeTool('b', 1)
    // b exhausted in round 1; re-calling b in round 2 forces recovery; round 3
    // offers neither, so a call to a there is not executed and ends the loop.
    const r = await drive([a, b], ['b', 'b', 'a', null], 6)
    expect(r.toolNames[2]).toEqual(['zs_web_search'])
    expect(a.execute).not.toHaveBeenCalled()
    expect(r.rounds).toBe(3)
  })

  it('a call to a tool not offered this turn stops the loop without recovery', async () => {
    const a = fakeTool('a', 1)
    const b = fakeTool('b', 1)
    const r = await drive([a, b], ['b', null], 5, [a])
    expect(r.rounds).toBe(1)
    expect(b.execute).not.toHaveBeenCalled()
    expect(journalMock).not.toHaveBeenCalled()
    expect(r.result).toEqual({
      rounds: 1,
      executedAny: false,
      anyRealAnswer: false,
      unansweredReason: null,
    })
  })

  it('respects a smaller round cap', async () => {
    const a = fakeTool('a', 3)
    const r = await drive([a], ['a', 'a', null], 2)
    expect(r.rounds).toBe(2)
    expect(a.execute).toHaveBeenCalledTimes(1)
    expect(r.toolNames[1]).toEqual(['zs_web_search'])
  })

  it('omits tools on a follow-up with nothing to offer but keeps the key', async () => {
    const a = fakeTool('a', 1)
    const bodies: ResponseCreateParamsStreaming[] = []
    let round = 0
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: null, tables: [] },
      runRound: async () =>
        round++ === 0
          ? {
              clientCalls: [{ name: 'a', callId: 'c1', arguments: '', itemId: 'i1' }],
              answered: false,
            }
          : { clientCalls: [], answered: true },
      onNextRound: (b) => bodies.push(b),
    })
    expect(bodies).toHaveLength(1)
    expect('tools' in bodies[0]).toBe(true)
    expect(bodies[0].tools).toBeUndefined()
  })

  it('an answer in an earlier round stays counted when a later round is empty', async () => {
    const a = fakeTool('a', 1)
    let round = 0
    const result = await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: null, tables: [] },
      runRound: async () =>
        round++ === 0
          ? {
              clientCalls: [{ name: 'a', callId: 'c1', arguments: '', itemId: 'i1' }],
              answered: true,
            }
          : { clientCalls: [], answered: false },
      onNextRound: () => {},
    })
    expect(result).toEqual({
      rounds: 2,
      executedAny: true,
      anyRealAnswer: true,
      unansweredReason: 'a-unanswered',
    })
  })

  it('never executes a tool with no calls to give, even if the model calls it in round 1', async () => {
    const a = fakeTool('a', 0)
    const r = await drive([a], ['a', null])
    expect(a.execute).not.toHaveBeenCalled()
    expect(r.outputs(r.bodies[1])).toEqual([done('a exhausted')])
    expect(r.result).toEqual({
      rounds: 2,
      executedAny: false,
      anyRealAnswer: true,
      unansweredReason: null,
    })
  })

  it('no call: one round, nothing executed', async () => {
    const a = fakeTool('a', 1)
    const r = await drive([a], [null])
    expect(r.rounds).toBe(1)
    expect(r.result).toEqual({
      rounds: 1,
      executedAny: false,
      anyRealAnswer: true,
      unansweredReason: null,
    })
  })

  it('runs every parallel call in a round and pairs them calls-first', async () => {
    const a = fakeTool('a', 4)
    const r = await drive([a], [['a', 'a', 'a'], null])
    expect(a.execute).toHaveBeenCalledTimes(3)
    expect(r.added(r.bodies[1], r.bodies[0])).toEqual([
      'function_call:call_1_0',
      'function_call:call_1_1',
      'function_call:call_1_2',
      'function_call_output:call_1_0',
      'function_call_output:call_1_1',
      'function_call_output:call_1_2',
    ])
    expect(r.outputs(r.bodies[1])).toEqual([
      'a result for a1.0',
      'a result for a1.1',
      'a result for a1.2',
    ])
    // a has a call left, so round 2 still offers it.
    expect(r.toolNames[1]).toEqual(['zs_web_search', 'a'])
  })

  it('over-cap parallel calls get the force-answer without spending the recovery round', async () => {
    const a = fakeTool('a', 2)
    const b = fakeTool('b', 2)
    // Round 1: three calls to a (cap 2) — two run, the third is refused.
    // Round 2 still offers b, and b runs: the recovery round wasn't spent.
    const r = await drive([a, b], [['a', 'a', 'a'], 'b', null], 6)
    expect(a.execute).toHaveBeenCalledTimes(2)
    expect(r.outputs(r.bodies[1])).toEqual([
      'a result for a1.0',
      'a result for a1.1',
      'a exhausted',
    ])
    expect(journalMock).toHaveBeenCalledTimes(1)
    expect(journalMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'request:a-force-answer' }),
    )
    expect(r.toolNames[1]).toEqual(['zs_web_search', 'b'])
    expect(b.execute).toHaveBeenCalledTimes(1)
    expect(r.rounds).toBe(3)
  })

  it('a round of only refused calls is the recovery round, spent once', async () => {
    const a = fakeTool('a', 1)
    const r = await drive([a], [['a', 'a'], ['a', 'a'], 'a', null], 6)
    expect(a.execute).toHaveBeenCalledTimes(1)
    // Round 2's refusals spend the recovery; round 3 offers nothing and a
    // further call ends the loop.
    expect(r.outputs(r.bodies[2]).slice(-2)).toEqual(['a exhausted', done('a exhausted')])
    expect(r.toolNames[2]).toEqual(['zs_web_search'])
    expect(r.rounds).toBe(3)
    expect(journalMock).toHaveBeenCalledTimes(3)
  })

  it('ignores calls to tools not offered this turn, pairing only the offered ones', async () => {
    const a = fakeTool('a', 2)
    const b = fakeTool('b', 2)
    const r = await drive([a, b], [['b', 'a'], null], 5, [a])
    expect(b.execute).not.toHaveBeenCalled()
    expect(r.added(r.bodies[1], r.bodies[0])).toEqual([
      'function_call:call_1_1',
      'function_call_output:call_1_1',
    ])
  })

  it('hands only saveOutput tools’ real outputs to onToolOutput', async () => {
    const a = fakeTool('a', 1, true)
    const b = fakeTool('b', 1)
    const r = await drive([a, b], [['a', 'b', 'a'], null], 5)
    expect(r.saved).toEqual([
      [
        {
          name: 'a',
          callId: 'call_1_0',
          arguments: 'a1.0',
          itemId: 'item_1_0',
          seatId: 'item_1_0',
        },
        'a result for a1.0',
      ],
    ])
  })

  // StepTiming: the stamps measure the app running the call, and land after
  // the call has its item (onToolOutput seats it).
  it('times each call it runs, start to end, after handing over its output', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 9, 8, 10, 0, 0) })
    try {
      const a = fakeTool('a', 1, true)
      a.execute = vi.fn(async () => {
        vi.setSystemTime(Date.UTC(2026, 9, 8, 10, 0, 2))
        return 'a out'
      })
      const order: string[] = []
      const timed: Array<[string, string, string]> = []
      let round = 0
      await runClientToolLoop({
        firstBody: FIRST,
        operatorTools: OPERATOR,
        offered: new Map([['a', a]]),
        ctx: { conversationId: 'c', tables: [] },
        runRound: async () =>
          round++ === 0
            ? {
                clientCalls: [{ name: 'a', callId: 'k', arguments: '', itemId: 'it' }],
                answered: false,
              }
            : { clientCalls: [], answered: true },
        onNextRound: () => {},
        onToolOutput: () => order.push('output'),
        onCallTimed: (call, startedAt, endedAt) => {
          order.push('timed')
          timed.push([call.seatId ?? '', startedAt, endedAt])
        },
      })
      expect(order).toEqual(['output', 'timed'])
      expect(timed).toEqual([['it', '2026-10-08T10:00:00.000Z', '2026-10-08T10:00:02.000Z']])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the last executed tool’s unanswered reason', async () => {
    const a = fakeTool('a', 2)
    const b = fakeTool('b', 2)
    // b runs last in round 1 and again in round 2; round 3 re-calls instead
    // of answering.
    const r = await drive([a, b], [['a', 'b'], ['b'], ['a']], 3)
    expect(r.result).toEqual({
      rounds: 3,
      executedAny: true,
      anyRealAnswer: false,
      unansweredReason: 'b-unanswered',
    })
  })
})

describe('client tool map', () => {
  it('knows zerosignal_docs and query_table by name and nothing else', () => {
    expect(isClientToolName('zerosignal_docs')).toBe(true)
    expect(isClientToolName('query_table')).toBe(true)
    expect(isClientToolName('zs_web_search')).toBe(false)
  })

  it('offers query_table only with routed tables on a tool-capable, unsuppressed turn', () => {
    const names = (gate: Parameters<typeof offeredClientTools>[0]) => [
      ...offeredClientTools(gate).keys(),
    ]
    expect(names({ suppressTools: false, modelSupportsTools: true, hasTables: true })).toContain(
      'query_table',
    )
    expect(
      names({ suppressTools: false, modelSupportsTools: true, hasTables: false }),
    ).not.toContain('query_table')
    expect(
      names({ suppressTools: false, modelSupportsTools: false, hasTables: true }),
    ).not.toContain('query_table')
    expect(names({ suppressTools: true, modelSupportsTools: true, hasTables: true })).not.toContain(
      'query_table',
    )
    const qt = offeredClientTools({
      suppressTools: false,
      modelSupportsTools: true,
      hasTables: true,
    }).get('query_table')!
    expect(qt.maxCalls).toBe(QUERY_TABLE_MAX_CALLS)
    expect(qt.saveOutput).toBe(true)
    expect(qt.unansweredReason).toBe('table-unanswered')
  })

  it('query_table runs over the context’s tables and journals counts only', async () => {
    const tables = parseDocumentTables({
      id: 'd',
      name: 't.csv',
      mime: 'text/csv',
      text: 'k,v\na,1\nb,2',
    })
    const qt = offeredClientTools({
      suppressTools: false,
      modelSupportsTools: true,
      hasTables: true,
    }).get('query_table')!
    const output = (await qt.execute(
      { name: 'query_table', callId: 'c', itemId: 'i', arguments: '{"aggregates":["sum(v)"]}' },
      { conversationId: 'conv', tables },
    )) as string
    expect(output.split('\n')[2]).toBe('3')
    expect(journalMock).toHaveBeenCalledWith({
      category: 'request',
      type: 'request:table-query',
      conversationId: 'conv',
      payload: { ok: true, chars: output.length, ms: expect.any(Number) },
    })
  })

  // What a connector turn's budget holds for each while its output is pending.
  it('bounds what the docs and table tools can return', () => {
    const tools = offeredClientTools({
      suppressTools: false,
      modelSupportsTools: true,
      hasTables: true,
    })
    expect(tools.get('zerosignal_docs')!.maxOutputChars).toBe(12_500)
    expect(tools.get('query_table')!.maxOutputChars).toBe(6_000)
  })

  it('round 1 offers only tools with calls to give', () => {
    const offered = new Map([
      ['a', fakeTool('a', 0)],
      ['b', fakeTool('b', 1)],
    ])
    expect(clientToolDefinitions(firstRoundClientTools(offered)).map((d) => d.name)).toEqual(['b'])
  })
})

describe('query_table in the loop', () => {
  const tables = parseDocumentTables({
    id: 'd',
    name: 't.csv',
    mime: 'text/csv',
    text: 'k,v\na,1\nb,2',
  })
  const gate = { suppressTools: false, modelSupportsTools: true, hasTables: true }

  it(`runs at most ${QUERY_TABLE_MAX_CALLS} per turn; the next gets its own force-answer`, async () => {
    const offered = offeredClientTools(gate)
    const bodies: ResponseCreateParamsStreaming[] = []
    const saved: string[] = []
    let round = 0
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['query_table', offered.get('query_table')!]]),
      ctx: { conversationId: 'c', tables },
      runRound: async () =>
        round++ === 0
          ? {
              clientCalls: Array.from({ length: 5 }, (_, i) => ({
                name: 'query_table',
                callId: `q${i}`,
                itemId: `i${i}`,
                arguments: i === 0 ? '{"table":"nope"}' : '{"aggregates":["sum(v)"]}',
              })),
              answered: false,
            }
          : { clientCalls: [], answered: true },
      onNextRound: (b) => bodies.push(b),
      onToolOutput: (_call, output) => saved.push(output),
    })
    const outputs = (bodies[0].input as Array<{ type?: string; output?: string }>)
      .filter((i) => i.type === 'function_call_output')
      .map((i) => i.output)
    expect(saved).toHaveLength(QUERY_TABLE_MAX_CALLS)
    expect(QUERY_TABLE_MAX_CALLS).toBe(4)
    expect(outputs[4]).toBe(
      done(
        'query_table is limited to 4 queries per turn and that limit is reached, so this call was not run. ' +
          'Do not call query_table again this turn. Answer now from the query results already returned; ' +
          "if they don't cover the question, say which query is still needed.",
      ),
    )
    const types = journalMock.mock.calls.map((c) => [c[0].type, c[0].payload?.ok])
    expect(types).toEqual([
      ['request:table-query', false],
      ['request:table-query', true],
      ['request:table-query', true],
      ['request:table-query', true],
      ['request:table-query-force-answer', undefined],
    ])
  })

  it('a turn whose calls were all refused reports no unanswered reason', async () => {
    const a = fakeTool('a', 0)
    const r = await drive([a], ['a', 'a'], 3)
    expect(r.result).toEqual({
      rounds: 2,
      executedAny: false,
      anyRealAnswer: false,
      unansweredReason: null,
    })
  })

  it('notes the end of tools on the wire only, and only when no client tool is offered next', async () => {
    const a = fakeTool('a', 2, true)
    const r = await drive([a], ['a', 'a', null], 5)
    // Round 2 still offers a (one call left): no note after round 1's output.
    expect(r.outputs(r.bodies[1])).toEqual(['a result for a1'])
    // a is spent after round 2: its output carries the note on the wire…
    expect(r.outputs(r.bodies[2])).toEqual(['a result for a1', done('a result for a2')])
    // …while the saved outputs stay exactly what the tool returned.
    expect(r.saved.map(([, o]) => o)).toEqual(['a result for a1', 'a result for a2'])
    expect(OUT_OF_TOOLS_NOTE).toBe(
      '[No more tool calls are available this turn. Answer the user now from the results above.]',
    )
  })

  it('hands a long output to onToolOutput intact', async () => {
    const long = fakeTool('long', 1, true)
    long.execute.mockResolvedValue('y'.repeat(5000))
    const r = await drive([long], ['long', null])
    expect(r.saved[0][1]).toBe('y'.repeat(5000))
  })
})

describe('per-turn client tools', () => {
  const gate = { suppressTools: false, modelSupportsTools: true, hasTables: false }

  it('merges a turn’s tools after the static ones, and gates them the same way', () => {
    const turnTool = fakeTool('linear__list_issues', 2)
    const hidden = { ...fakeTool('notion__search', 2), isOffered: () => false }
    expect([...offeredClientTools(gate, [turnTool, hidden]).keys()]).toEqual([
      'zerosignal_docs',
      'linear__list_issues',
    ])
    expect(offeredClientTools(gate, [turnTool]).get('linear__list_issues')).toBe(turnTool)
    // No turn tools: exactly the static map, so tools[] bytes are unchanged.
    expect([...offeredClientTools(gate).keys()]).toEqual(['zerosignal_docs'])
  })
})

describe('call ids within a turn', () => {
  // A parser that restarts ids per request hands every round `call_0`.
  async function collide(first: ResponseCreateParamsStreaming, tool: ClientTool, rounds: number) {
    const bodies: ResponseCreateParamsStreaming[] = []
    const saved: Array<[ClientToolCall, string]> = []
    let round = 0
    await runClientToolLoop({
      firstBody: first,
      operatorTools: [],
      offered: new Map([[tool.definition.name, tool]]),
      ctx: { conversationId: 'c', tables },
      runRound: async () =>
        round++ < rounds
          ? {
              clientCalls: [
                {
                  name: tool.definition.name,
                  callId: 'call_0',
                  itemId: `item_${round}`,
                  arguments: '{"aggregates":["sum(v)"]}',
                },
              ],
              answered: false,
            }
          : { clientCalls: [], answered: true },
      onNextRound: (b) => bodies.push(b),
      onToolOutput: (call, output) => saved.push([call, output]),
    })
    const ids = (type: string) =>
      (bodies.at(-1)!.input as Array<{ type?: string; call_id?: string }>)
        .filter((i) => i.type === type)
        .map((i) => i.call_id)
    return { saved, ids }
  }
  const tables = parseDocumentTables({ id: 'd', name: 't.csv', mime: 'text/csv', text: 'k,v\na,1' })

  it('a round-2 call reusing a round-1 id is renamed in the call, its output and the saved record', async () => {
    const a = fakeTool('a', 2, true)
    const { saved, ids } = await collide(FIRST, a, 2)
    expect(ids('function_call')).toEqual(['call_0', 'call_0_2'])
    expect(ids('function_call_output')).toEqual(['call_0', 'call_0_2'])
    expect(saved.map(([call]) => call.callId)).toEqual(['call_0', 'call_0_2'])
    // The display item is addressed by itemId, which is never rewritten.
    expect(saved.map(([call]) => call.itemId)).toEqual(['item_1', 'item_2'])
  })

  it('a call reusing a replayed id is renamed; ids that don’t collide are untouched', async () => {
    const a = fakeTool('a', 2, true)
    const replayed: ResponseCreateParamsStreaming = {
      ...FIRST,
      input: [
        { type: 'function_call', call_id: 'call_0', name: 'a', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_0', output: 'old' },
        { role: 'user', content: 'q' },
      ] as unknown as ResponseCreateParamsStreaming['input'],
    }
    const { ids } = await collide(replayed, a, 1)
    expect(ids('function_call')).toEqual(['call_0', 'call_0_2'])
    const fresh = await collide(FIRST, fakeTool('a', 1, true), 1)
    expect(fresh.ids('function_call')).toEqual(['call_0'])
  })

  it('a query_table collision is saved under the new id and replays paired on the next turn', async () => {
    const qt = offeredClientTools({
      suppressTools: false,
      modelSupportsTools: true,
      hasTables: true,
    }).get('query_table')!
    const { saved } = await collide(FIRST, qt, 2)
    const items: ResponseItem[] = saved.map(([call, output]) => ({
      type: 'tool_call',
      id: call.itemId,
      name: call.name,
      arguments: call.arguments,
      callId: call.callId,
      output,
    }))
    const text = (id: string, t: string): ResponseItem => ({
      type: 'text',
      id,
      text: t,
      annotations: [],
    })
    const wire = messagesToWireInput([
      { role: 'user', items: [text('u1', 'q1')] },
      { role: 'assistant', items: [...items, text('t', 'three')] },
      { role: 'user', items: [text('u2', 'q2')] },
    ])
    const pairs = wire.filter(
      (m) => m.type === 'function_call' || m.type === 'function_call_output',
    )
    expect(pairs.map((m) => `${m.type}:${m.call_id}`)).toEqual([
      'function_call:call_0',
      'function_call:call_0_2',
      'function_call_output:call_0',
      'function_call_output:call_0_2',
    ])
    // Demoted (the tool not offered next turn), each record keeps its own output.
    const records = demoteUnofferedToolCalls(wire, new Set()).filter((m) => m.role === 'user')
    expect(JSON.stringify(records).match(/app_record/g)?.length).toBeGreaterThanOrEqual(2)
  })
})

describe('call ids within one round', () => {
  it('two calls in the same round with the same id get distinct ids in calls, outputs and saves', async () => {
    const a = fakeTool('a', 2, true)
    const bodies: ResponseCreateParamsStreaming[] = []
    const saved: ClientToolCall[] = []
    let round = 0
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound: async () =>
        round++ === 0
          ? {
              clientCalls: ['x', 'y'].map((arg, i) => ({
                name: 'a',
                callId: 'call_0',
                itemId: `item_${i}`,
                arguments: arg,
              })),
              answered: false,
            }
          : { clientCalls: [], answered: true },
      onNextRound: (b) => bodies.push(b),
      onToolOutput: (call) => saved.push(call),
    })
    const ids = (type: string) =>
      (bodies[0].input as Array<{ type?: string; call_id?: string }>)
        .filter((i) => i.type === type)
        .map((i) => i.call_id)
    expect(ids('function_call')).toEqual(['call_0', 'call_0_2'])
    expect(ids('function_call_output')).toEqual(['call_0', 'call_0_2'])
    expect(saved.map((c) => c.callId)).toEqual(['call_0', 'call_0_2'])
  })
})

// The user checkpoints around a gated tool (connectors). The loop waits on them
// between paid rounds; what it must guarantee is which calls run, what the next
// round carries, and that a turn nobody answered costs nothing more.
describe('approval checkpoints', () => {
  const DECLINED = 'declined'
  function gatedTool(
    name: string,
    maxCalls: number,
    approval: Partial<NonNullable<ClientTool['approval']>>,
  ) {
    const tool = fakeTool(name, maxCalls)
    tool.approval = { declinedOutput: DECLINED, ...approval }
    return tool
  }

  it('asks every call of a round at once, and runs only the allowed ones, in call order', async () => {
    const asked: string[] = []
    const resolvers: Array<(d: 'allow' | 'deny') => void> = []
    const a = gatedTool('a', 4, {
      request: (call) => {
        asked.push(call.callId)
        return new Promise((r) => resolvers.push(r))
      },
    })
    const pending = drive([a], [['a', 'a', 'a'], null])
    await vi.waitFor(() => expect(asked).toEqual(['call_1_0', 'call_1_1', 'call_1_2']))
    // Answered out of order; nothing runs until all are answered.
    resolvers[2]('allow')
    resolvers[0]('deny')
    expect(a.execute).not.toHaveBeenCalled()
    resolvers[1]('allow')
    const r = await pending
    expect(a.execute.mock.calls.map(([c]) => c.callId)).toEqual(['call_1_1', 'call_1_2'])
    expect(r.outputs(r.bodies[1])).toEqual([DECLINED, 'a result for a1.1', 'a result for a1.2'])
  })

  it('times only the calls that ran: none for a declined or a refused one', async () => {
    const timed: string[] = []
    let n = 0
    const a = gatedTool('a', 4, {
      request: () => Promise.resolve(n++ === 0 ? 'deny' : 'allow'),
    })
    a.execute = vi.fn(async (call: ClientToolCall) =>
      call.callId === 'c3' ? { refused: 'limit' as const, output: 'held back' } : 'ran',
    )
    let round = 0
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound: async () =>
        round++ === 0
          ? {
              clientCalls: ['c1', 'c2', 'c3'].map((id) => ({
                name: 'a',
                callId: id,
                arguments: '',
                itemId: `i_${id}`,
              })),
              answered: false,
            }
          : { clientCalls: [], answered: true },
      onNextRound: () => {},
      onCallTimed: (call) => timed.push(call.callId),
    })
    expect(timed).toEqual(['c2'])
  })

  it('every prompt unanswered: the turn ends there, with no further round', async () => {
    const decided: string[] = []
    const a = gatedTool('a', 4, { request: () => Promise.resolve('expired') })
    const runRound = vi.fn(
      async (): Promise<ClientRoundResult> => ({
        clientCalls: [
          { name: 'a', callId: 'c1', arguments: '', itemId: 'i1' },
          { name: 'a', callId: 'c2', arguments: '', itemId: 'i2' },
        ],
        answered: false,
      }),
    )
    const result = await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: () => {},
      onCallDecided: (call, d) => decided.push(`${call.callId}:${d}`),
    })
    expect(result.endedBy).toBe('expired')
    expect(runRound).toHaveBeenCalledTimes(1)
    expect(a.execute).not.toHaveBeenCalled()
    expect(decided).toEqual(['c1:expired', 'c2:expired'])
  })

  it('some answered, some not: the unanswered are declined and the round goes on', async () => {
    const decisions = ['allow', 'expired'] as const
    let i = 0
    const a = gatedTool('a', 4, { request: () => Promise.resolve(decisions[i++]) })
    const r = await drive([a], [['a', 'a'], null])
    expect(r.result.endedBy).toBeUndefined()
    expect(r.rounds).toBe(2)
    expect(r.outputs(r.bodies[1])).toEqual(['a result for a1.0', DECLINED])
  })

  it('a declined call spends its tool cap: the model spent the call', async () => {
    const a = gatedTool('a', 1, { request: () => Promise.resolve('deny') })
    const b = fakeTool('b', 2)
    const r = await drive([a, b], ['a', 'a', null])
    // Round 2's call to `a` is over its cap of 1: force-answered, not asked.
    expect(r.outputs(r.bodies[2])).toEqual([DECLINED, done('a exhausted')])
    expect(a.execute).not.toHaveBeenCalled()
  })

  it('review sees exactly the output the next round carries, out-of-tools note included', async () => {
    const seen: string[] = []
    const a = gatedTool('a', 1, {
      review: (_call, sent) => {
        seen.push(sent)
        return Promise.resolve('send')
      },
    })
    const r = await drive([a], ['a', null])
    expect(seen).toEqual([done('a result for a1')])
    expect(r.outputs(r.bodies[1])).toEqual(seen)
  })

  it("don't send replaces the result, keeping the note where it was", async () => {
    const decided: string[] = []
    const a = gatedTool('a', 1, { review: () => Promise.resolve('dont-send') })
    const runRound = vi
      .fn<() => Promise<ClientRoundResult>>()
      .mockResolvedValueOnce({
        clientCalls: [{ name: 'a', callId: 'c1', arguments: 'x', itemId: 'i1' }],
        answered: false,
      })
      .mockResolvedValue({ clientCalls: [], answered: true })
    const bodies: ResponseCreateParamsStreaming[] = []
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: (b) => bodies.push(b),
      onCallDecided: (call, d) => decided.push(`${call.callId}:${d}`),
    })
    const out = (bodies[0].input as Array<{ type?: string; output?: string }>).find(
      (x) => x.type === 'function_call_output',
    )?.output
    expect(out).toBe(done(DECLINED))
    expect(decided).toEqual(['c1:not-sent'])
    expect(a.execute).toHaveBeenCalledTimes(1)
  })

  it('every review unanswered: the turn ends before the result is sent', async () => {
    const a = gatedTool('a', 1, { review: () => Promise.resolve('expired') })
    const r = await drive([a], ['a', null])
    expect(r.result.endedBy).toBe('expired')
    expect(r.rounds).toBe(1)
  })

  it('checks before resuming only after waiting on the user', async () => {
    const beforeResume = vi.fn(async () => 'ok' as const)
    const plain = fakeTool('p', 1)
    const runRound = vi
      .fn<() => Promise<ClientRoundResult>>()
      .mockResolvedValueOnce({
        clientCalls: [{ name: 'p', callId: 'c1', arguments: '', itemId: 'i1' }],
        answered: false,
      })
      .mockResolvedValue({ clientCalls: [], answered: true })
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['p', plain]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: () => {},
      beforeResume,
    })
    expect(beforeResume).not.toHaveBeenCalled()

    const a = gatedTool('a', 1, { request: () => Promise.resolve('allow') })
    runRound
      .mockReset()
      .mockResolvedValueOnce({
        clientCalls: [{ name: 'a', callId: 'c1', arguments: '', itemId: 'i1' }],
        answered: false,
      })
      .mockResolvedValue({ clientCalls: [], answered: true })
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: () => {},
      beforeResume,
    })
    expect(beforeResume).toHaveBeenCalledTimes(1)
    expect(runRound).toHaveBeenCalledTimes(2)
  })

  it('a refused resume ends the turn with nothing more sent', async () => {
    const a = gatedTool('a', 1, { request: () => Promise.resolve('allow') })
    const runRound = vi.fn(
      async (): Promise<ClientRoundResult> => ({
        clientCalls: [{ name: 'a', callId: 'c1', arguments: '', itemId: 'i1' }],
        answered: false,
      }),
    )
    const result = await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: () => {},
      beforeResume: async () => 'refused',
    })
    expect(result.endedBy).toBe('resume-refused')
    expect(runRound).toHaveBeenCalledTimes(1)
    expect(a.execute).toHaveBeenCalledTimes(1)
  })

  it('a stop during a prompt ends the loop with no further round', async () => {
    const a = gatedTool('a', 1, {
      request: () => Promise.reject(new DOMException('stopped', 'AbortError')),
    })
    const runRound = vi.fn(
      async (): Promise<ClientRoundResult> => ({
        clientCalls: [{ name: 'a', callId: 'c1', arguments: '', itemId: 'i1' }],
        answered: false,
      }),
    )
    await expect(
      runClientToolLoop({
        firstBody: FIRST,
        operatorTools: [],
        offered: new Map([['a', a]]),
        ctx: { conversationId: 'c', tables: [] },
        runRound,
        onNextRound: () => {},
      }),
    ).rejects.toThrow('stopped')
    expect(runRound).toHaveBeenCalledTimes(1)
    expect(a.execute).not.toHaveBeenCalled()
  })

  // Nodes reuse item ids across rounds; the message keeps the first item per
  // id, so a later call's line and decision need a seat of their own.
  it('seats a call whose item id an earlier call took under its own id', async () => {
    const seats: string[] = []
    const a = gatedTool('a', 4, {
      request: (call) => {
        seats.push(call.seatId!)
        return Promise.resolve('allow')
      },
    })
    const runRound = vi
      .fn<() => Promise<ClientRoundResult>>()
      .mockResolvedValueOnce({
        clientCalls: [
          { name: 'a', callId: 'call_0', arguments: '', itemId: 'fc_synthetic_0' },
          { name: 'a', callId: 'call_1', arguments: '', itemId: 'fc_synthetic_0' },
        ],
        answered: false,
      })
      .mockResolvedValueOnce({
        clientCalls: [{ name: 'a', callId: 'call_0', arguments: '', itemId: 'fc_synthetic_0' }],
        answered: false,
      })
      .mockResolvedValue({ clientCalls: [], answered: true })
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([['a', a]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: () => {},
      maxRounds: 4,
    })
    // Round 2's call_0 collided with round 1's id and was renamed.
    expect(seats).toEqual([
      'fc_synthetic_0',
      'fc_synthetic_0:call_1',
      expect.stringMatching(/^fc_synthetic_0:call_0.+/),
    ])
  })

  // A lock while one card is answered and another open: the store stops the
  // open prompt, and the answered call must not run after the session ended.
  it('a stop with one prompt answered runs nothing, and records both as not run', async () => {
    const decided: string[] = []
    let n = 0
    const a = gatedTool('a', 4, {
      request: () =>
        n++ === 0
          ? Promise.resolve('allow')
          : Promise.reject(new DOMException('stopped', 'AbortError')),
    })
    const runRound = vi.fn(
      async (): Promise<ClientRoundResult> => ({
        clientCalls: [
          { name: 'a', callId: 'c1', arguments: '', itemId: 'i1' },
          { name: 'a', callId: 'c2', arguments: '', itemId: 'i2' },
        ],
        answered: false,
      }),
    )
    await expect(
      runClientToolLoop({
        firstBody: FIRST,
        operatorTools: [],
        offered: new Map([['a', a]]),
        ctx: { conversationId: 'c', tables: [] },
        runRound,
        onNextRound: () => {},
        onCallDecided: (call, d) => decided.push(`${call.callId}:${d}`),
      }),
    ).rejects.toThrow('stopped')
    expect(a.execute).not.toHaveBeenCalled()
    expect(runRound).toHaveBeenCalledTimes(1)
    expect(decided).toEqual(['c1:not-run', 'c2:not-run'])
  })

  it('a stop during review sends nothing more, and records the result as not sent', async () => {
    const decided: string[] = []
    const a = gatedTool('a', 1, {
      review: () => Promise.reject(new DOMException('stopped', 'AbortError')),
    })
    const runRound = vi.fn(
      async (): Promise<ClientRoundResult> => ({
        clientCalls: [{ name: 'a', callId: 'c1', arguments: '', itemId: 'i1' }],
        answered: false,
      }),
    )
    await expect(
      runClientToolLoop({
        firstBody: FIRST,
        operatorTools: [],
        offered: new Map([['a', a]]),
        ctx: { conversationId: 'c', tables: [] },
        runRound,
        onNextRound: () => {},
        onCallDecided: (call, d) => decided.push(`${call.callId}:${d}`),
      }),
    ).rejects.toThrow('stopped')
    expect(runRound).toHaveBeenCalledTimes(1)
    expect(decided).toEqual(['c1:not-sent'])
  })

  it('a trusted call in a round that ended at an unanswered prompt is recorded as not run', async () => {
    const decided: string[] = []
    let n = 0
    // The first call needs no decision (trusted); the second goes unanswered.
    const a = gatedTool('a', 4, {
      request: () => (n++ === 0 ? null : Promise.resolve('expired')),
    })
    const plain = fakeTool('p', 1)
    const runRound = vi.fn(
      async (): Promise<ClientRoundResult> => ({
        clientCalls: [
          { name: 'a', callId: 'c1', arguments: '', itemId: 'i1' },
          { name: 'a', callId: 'c2', arguments: '', itemId: 'i2' },
          { name: 'p', callId: 'c3', arguments: '', itemId: 'i3' },
        ],
        answered: false,
      }),
    )
    const result = await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map<string, ClientTool>([
        ['a', a],
        ['p', plain],
      ]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: () => {},
      onCallDecided: (call, d) => decided.push(`${call.callId}:${d}`),
    })
    expect(result.endedBy).toBe('expired')
    // An ungated tool gets no connector decision.
    expect(decided).toEqual(['c1:not-run', 'c2:expired'])
    expect(a.execute).not.toHaveBeenCalled()
  })

  function loopOnce(
    tool: ClientTool,
    callIds: string[],
    extra: Partial<Parameters<typeof runClientToolLoop>[0]> = {},
  ) {
    const runRound = vi
      .fn<() => Promise<ClientRoundResult>>()
      .mockResolvedValueOnce({
        clientCalls: callIds.map((c) => ({
          name: tool.definition.name,
          callId: c,
          arguments: c,
          itemId: `i-${c}`,
        })),
        answered: false,
      })
      .mockResolvedValue({ clientCalls: [], answered: true })
    const bodies: ResponseCreateParamsStreaming[] = []
    const decided: string[] = []
    const done = runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([[tool.definition.name, tool]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: (b) => bodies.push(b),
      onCallDecided: (call, d) => decided.push(`${call.callId}:${d}`),
      ...extra,
    })
    const outs = () =>
      (bodies[0]?.input as Array<{ type?: string; output?: string }> | undefined)
        ?.filter((x) => x.type === 'function_call_output')
        .map((x) => x.output)
    return { done, runRound, decided, outs }
  }

  it('reviews answered send and unanswered: the unanswered result is not sent', async () => {
    const answers = ['send', 'expired'] as const
    let n = 0
    const a = gatedTool('a', 4, { review: () => Promise.resolve(answers[n++]) })
    const r = loopOnce(a, ['c1', 'c2'])
    const result = await r.done
    expect(result.endedBy).toBeUndefined()
    expect(r.outs()).toEqual(['a result for c1', DECLINED])
    expect(r.decided).toEqual(['c2:expired'])
  })

  it('a review-only pause still checks before resuming', async () => {
    const beforeResume = vi.fn(async () => 'ok' as const)
    const a = gatedTool('a', 1, { review: () => Promise.resolve('send') })
    await loopOnce(a, ['c1'], { beforeResume }).done
    expect(beforeResume).toHaveBeenCalledTimes(1)
  })

  it('a declined call is never reviewed; its sibling’s unanswered review ends the turn', async () => {
    const reviewed: string[] = []
    let n = 0
    const a = gatedTool('a', 4, {
      request: () => Promise.resolve(n++ === 0 ? 'deny' : 'allow'),
      review: (call) => {
        reviewed.push(call.callId)
        return Promise.resolve('expired')
      },
    })
    const r = loopOnce(a, ['c1', 'c2'])
    const result = await r.done
    expect(reviewed).toEqual(['c2'])
    expect(result.endedBy).toBe('expired')
    expect(r.runRound).toHaveBeenCalledTimes(1)
    // c1 stays denied; only c2 is recorded by the review stage.
    expect(r.decided).toEqual(['c1:denied', 'c2:expired'])
  })

  it('in a round partly answered, an unanswered request is recorded as expired', async () => {
    const answers = ['allow', 'expired'] as const
    let n = 0
    const a = gatedTool('a', 4, { request: () => Promise.resolve(answers[n++]) })
    const r = loopOnce(a, ['c1', 'c2'])
    await r.done
    expect(r.decided).toEqual(['c2:expired'])
  })

  it('a review stage that ends the turn records an unreviewed sibling as not sent', async () => {
    let n = 0
    const a = gatedTool('a', 4, {
      review: () => (n++ === 0 ? null : Promise.resolve('expired')),
    })
    const r = loopOnce(a, ['c1', 'c2'])
    const result = await r.done
    expect(result.endedBy).toBe('expired')
    expect(r.decided).toEqual(['c1:not-sent', 'c2:expired'])
  })

  it('a call with no decision to make (null) runs as before', async () => {
    const a = gatedTool('a', 1, { request: () => null, review: () => null })
    const beforeResume = vi.fn(async () => 'ok' as const)
    const r = await drive([a], ['a', null])
    expect(a.execute).toHaveBeenCalledTimes(1)
    expect(r.outputs(r.bodies[1])).toEqual([done('a result for a1')])
    expect(beforeResume).not.toHaveBeenCalled()
  })
})

// A connector call that never reaches its vendor must not read as a completed
// lookup: the loop records why on the call's own item (A1), whichever path
// kept it from running.
describe('connector calls that never ran', () => {
  beforeEach(() => vi.stubEnv('VITE_ZS_CONNECTORS', '1'))
  afterEach(() => vi.unstubAllEnvs())

  function connectorTool(name: string, maxCalls = 8) {
    const tool = fakeTool(name, maxCalls) as ClientTool & {
      execute: ReturnType<typeof vi.fn>
      admit?: ClientTool['admit']
      available?: ClientTool['available']
    }
    return tool
  }

  async function run(
    tools: ClientTool[],
    script: Array<string | string[] | null>,
    opts: { maxRounds?: number; offered?: ClientTool[] } = {},
  ) {
    const decided: Array<[string, string]> = []
    const phases: Array<[number, number, number]> = []
    const bodies: ResponseCreateParamsStreaming[] = [FIRST]
    let round = 0
    const runRound = vi.fn(async (): Promise<ClientRoundResult> => {
      const entry = script[round] ?? null
      round += 1
      if (entry === null) return { clientCalls: [], answered: true }
      const names = Array.isArray(entry) ? entry : [entry]
      return {
        clientCalls: names.map((name, i) => ({
          name,
          callId: `call_${round}_${i}`,
          arguments: `a${round}.${i}`,
          itemId: `item_${round}_${i}`,
        })),
        answered: false,
      }
    })
    const result = await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map((opts.offered ?? tools).map((t) => [t.definition.name, t])),
      ctx: { conversationId: 'c', tables: [] },
      runRound,
      onNextRound: (b) => bodies.push(b),
      onCallDecided: (call, decision) => decided.push([call.seatId ?? call.itemId, decision]),
      beforeTools: async (pending, r, max) => {
        const calls = (pending.input as Array<{ type?: string }>).filter(
          (i) => i.type === 'function_call',
        ).length
        phases.push([r, max, calls])
      },
      maxRounds: opts.maxRounds,
    })
    const outputs = (b: ResponseCreateParamsStreaming) =>
      (b.input as Array<{ type?: string; output?: string }>)
        .filter((i) => i.type === 'function_call_output')
        .map((i) => i.output)
    return { result, decided, phases, bodies, outputs, rounds: runRound.mock.calls.length }
  }

  it('a call its budget refuses at plan time is never asked about, never run, and recorded', async () => {
    const read = connectorTool('folder__read')
    const request = vi.fn(() => Promise.resolve('allow' as const))
    read.approval = { declinedOutput: 'declined', request }
    let n = 0
    read.admit = () => (n++ === 0 ? null : { refused: 'budget', output: 'reading budget used up' })
    const r = await run([read], [['folder__read', 'folder__read'], null])
    expect(request).toHaveBeenCalledTimes(1)
    expect(read.execute).toHaveBeenCalledTimes(1)
    expect(r.decided).toEqual([['item_1_1', 'budget']])
    expect(r.outputs(r.bodies[1])[1]).toBe('reading budget used up')
    // A round that ran something doesn't spend the recovery round.
    expect(r.rounds).toBe(2)
    expect(r.result.executedAny).toBe(true)
  })

  it('a round of only refused calls is the recovery round, spent once, and every call is recorded', async () => {
    const read = connectorTool('folder__read')
    read.admit = () => ({ refused: 'limit', output: 'no more lookups' })
    const r = await run([read], ['folder__read', 'folder__read', null], { maxRounds: 6 })
    expect(read.execute).not.toHaveBeenCalled()
    expect(r.decided).toEqual([
      ['item_1_0', 'limit'],
      ['item_2_0', 'limit'],
    ])
    expect(r.rounds).toBe(2)
    expect(r.result.executedAny).toBe(false)
  })

  it('a limit found at run time is recorded, and the call counts as not run', async () => {
    const read = connectorTool('folder__read')
    read.execute.mockResolvedValueOnce('ok').mockResolvedValueOnce({
      refused: 'limit',
      output: 'out of time',
    })
    const r = await run([read], [['folder__read', 'folder__read'], null])
    expect(r.decided).toEqual([['item_1_1', 'limit']])
    expect(r.outputs(r.bodies[1])).toEqual(['ok', 'out of time'])
  })

  it('a call over its tool’s cap, or in a round with no tools, is recorded as a limit', async () => {
    const read = connectorTool('folder__read', 1)
    const r = await run([read], [['folder__read', 'folder__read'], 'folder__read'], {
      maxRounds: 2,
    })
    // Round 1: the second is over the cap. Round 2 is the last: nothing runs.
    expect(r.decided).toEqual([
      ['item_1_1', 'limit'],
      ['item_2_0', 'limit'],
    ])
  })

  it('a call to a connector this turn doesn’t offer is recorded as not run', async () => {
    const offeredTool = connectorTool('folder__read')
    const r = await run([offeredTool], ['notion__fetch', null])
    expect(r.decided).toEqual([['item_1_0', 'not-run']])
  })

  it('sizes no budget for a round without a budgeted call', async () => {
    const docs = fakeTool('docs', 1)
    const r = await run([docs], ['docs', null])
    expect(r.phases).toEqual([])
  })

  // The budget's room has to see the whole next body: what other tools
  // return, and what the loop sends in a call's place.
  it('holds room for an unbudgeted tool’s output until it exists, then reports it', async () => {
    const read = connectorTool('folder__read')
    read.budgeted = true
    read.admit = () => null
    const table = fakeTool('query_table', 4)
    table.maxOutputChars = 6_000
    const events: string[] = []
    const decided: string[] = []
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([read, table].map((t) => [t.definition.name, t])),
      ctx: { conversationId: 'c', tables: [] },
      runRound: vi
        .fn<() => Promise<ClientRoundResult>>()
        .mockResolvedValueOnce({
          clientCalls: [
            { name: 'query_table', callId: 'q', arguments: 'x', itemId: 'i1' },
            { name: 'folder__read', callId: 'f', arguments: 'y', itemId: 'i2' },
          ],
          answered: false,
        })
        .mockResolvedValue({ clientCalls: [], answered: true }),
      onNextRound: () => {},
      onCallDecided: (_c, d) => decided.push(d),
      beforeTools: async () => {
        events.push('phase')
      },
      reservePhaseChars: (n) => events.push(`reserve ${n}`),
      onPhaseText: (t) => events.push(`text ${t}`),
    })
    expect(events).toEqual([
      'phase',
      'reserve 6000',
      'reserve -6000',
      'text query_table result for x',
    ])
  })

  it('reports the texts it sends in a refused or declined call’s place', async () => {
    const read = connectorTool('folder__read')
    read.budgeted = true
    let n = 0
    read.admit = () => (n++ === 0 ? null : { refused: 'limit', output: 'no more' })
    read.approval = { declinedOutput: 'declined', request: async () => 'deny' as const }
    const texts: string[] = []
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([[read.definition.name, read]]),
      ctx: { conversationId: 'c', tables: [] },
      runRound: vi
        .fn<() => Promise<ClientRoundResult>>()
        .mockResolvedValueOnce({
          clientCalls: [
            { name: 'folder__read', callId: 'a', arguments: '1', itemId: 'i1' },
            { name: 'folder__read', callId: 'b', arguments: '2', itemId: 'i2' },
          ],
          answered: false,
        })
        .mockResolvedValue({ clientCalls: [], answered: true }),
      onNextRound: () => {},
      beforeTools: async () => {},
      onPhaseText: (t) => texts.push(t),
    })
    expect(texts).toEqual(['declined', 'no more'])
    expect(read.execute).not.toHaveBeenCalled()
  })

  it('a run-time refusal is recorded as the kind it is', async () => {
    const read = connectorTool('folder__read')
    read.execute.mockResolvedValue({ refused: 'budget', output: 'reading budget used up' })
    const r = await run([read], ['folder__read', null])
    expect(r.decided).toEqual([['item_1_0', 'budget']])
  })

  it('journals how many connector calls never ran', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    const read = connectorTool('folder__read', 1)
    await run([read], [['folder__read', 'folder__read', 'folder__read'], null])
    expect(journalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'request:client-tool-loop',
        payload: { rounds: 2, executed: 1, forced: 2, limited: 2 },
      }),
    )
  })

  it('holds room only for the unbudgeted calls that will run, and reports force-answers', async () => {
    const read = connectorTool('folder__read')
    read.budgeted = true
    const table = fakeTool('query_table', 1)
    table.maxOutputChars = 6_000
    const docs = fakeTool('zerosignal_docs', 1)
    docs.maxOutputChars = 12_500
    const holds: number[] = []
    const texts: string[] = []
    await runClientToolLoop({
      firstBody: FIRST,
      operatorTools: [],
      offered: new Map([read, table, docs].map((t) => [t.definition.name, t])),
      ctx: { conversationId: 'c', tables: [] },
      runRound: vi
        .fn<() => Promise<ClientRoundResult>>()
        .mockResolvedValueOnce({
          clientCalls: [
            { name: 'query_table', callId: 'q1', arguments: 'x', itemId: 'i1' },
            // Over query_table's cap of 1: never runs, so nothing is held for it.
            { name: 'query_table', callId: 'q2', arguments: 'y', itemId: 'i2' },
            { name: 'zerosignal_docs', callId: 'd', arguments: 'z', itemId: 'i3' },
            { name: 'folder__read', callId: 'f', arguments: 'w', itemId: 'i4' },
          ],
          answered: false,
        })
        .mockResolvedValue({ clientCalls: [], answered: true }),
      onNextRound: () => {},
      beforeTools: async () => {},
      reservePhaseChars: (n) => holds.push(n),
      onPhaseText: (t) => texts.push(t),
    })
    expect(holds).toEqual([6_000, 12_500, -6_000, -12_500])
    expect(holds.reduce((a, b) => a + b, 0)).toBe(0)
    expect(texts).toEqual([
      'query_table result for x',
      'query_table exhausted',
      'zerosignal_docs result for z',
    ])
  })

  it('a static tool’s refused call records nothing', async () => {
    const docs = fakeTool('docs', 1)
    const r = await run([docs], [['docs', 'docs'], null])
    expect(r.decided).toEqual([])
  })

  it('withdraws a tool whose budget is spent, and says so on the wire', async () => {
    const read = connectorTool('folder__read')
    let left = true
    read.available = () => left
    read.execute.mockImplementation(async () => {
      left = false
      return 'ok'
    })
    const r = await run([read], ['folder__read', null])
    expect(r.bodies[1].tools).toBeUndefined()
    expect(r.outputs(r.bodies[1])).toEqual([`ok\n\n${OUT_OF_TOOLS_NOTE}`])
  })

  it('sizes the budget before each phase, from the request with its calls in', async () => {
    const read = connectorTool('folder__read')
    read.budgeted = true
    const r = await run([read], [['folder__read', 'folder__read'], 'folder__read', null], {
      maxRounds: 6,
    })
    expect(r.phases).toEqual([
      [1, 6, 2],
      [2, 6, 3],
    ])
  })
})
