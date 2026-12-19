// Connector tools in the pipeline's round loop: where the
// turn's tools come from, what the wire carries, and what diagnostics keep.
// The docs/table wire bytes are pinned in
// pipeline.client-tools.characterization.test.ts, which runs without the
// connectors flag; everything here runs with it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createMock,
  nodeBuiltinToolsMock,
  nodeModelInfoMock,
  connectorToolsForTurnMock,
  connectedConnectorsMock,
  diagRecords,
} = vi.hoisted(() => ({
  createMock: vi.fn(),
  nodeBuiltinToolsMock: vi.fn(),
  nodeModelInfoMock: vi.fn(),
  connectorToolsForTurnMock: vi.fn(),
  connectedConnectorsMock: vi.fn(),
  diagRecords: [] as Array<{ id: string; request: unknown; responseEvents: unknown[] }>,
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)
vi.mock('../operators/catalog-snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/catalog-snapshot.ts')>()),
  nodeBuiltinTools: nodeBuiltinToolsMock,
  nodeModelInfo: nodeModelInfoMock,
}))
vi.mock('../connectors/chat-connectors.ts', async () => ({
  // The real turn budget: the pipeline sizes it and hands it to the tools.
  ...(await vi.importActual<typeof import('../connectors/turn-budget.ts')>(
    '../connectors/turn-budget.ts',
  )),
  connectorToolsForTurn: connectorToolsForTurnMock,
  connectedConnectors: connectedConnectorsMock,
}))
vi.mock('../diagnostics/journal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/journal.ts')>()
  return { ...actual, recordJournalEvent: vi.fn() }
})
vi.mock('../diagnostics/enabled.ts', () => ({ diagnosticsEnabled: () => true }))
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
        if (r) mutate(r)
      },
    },
  }
})
vi.mock('./dev-request-log.ts', () => ({ recordOutgoingRequest: vi.fn() }))

import { runZsStream, type RunStreamOptions } from './pipeline.ts'
import { setDocsToolEnabled } from './docs-tool-toggle.ts'
import { getActiveOperatorBinding, setActiveOperatorBinding } from '../operators/active-binding.ts'
import type { ClientTool } from './client-tools.ts'
import type { ModelInfo } from './operator-details.ts'

type Ev = { type: string; [k: string]: unknown }

function stream(events: Ev[]) {
  return {
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          return i < events.length
            ? { value: events[i++], done: false }
            : { value: undefined, done: true }
        },
      }
    },
  }
}

const completed: Ev = { type: 'response.completed', response: {} }
const answer: Ev[] = [
  { type: 'response.output_text.delta', item_id: 'm1', delta: 'You have two issues.' },
  completed,
]
const call = (name: string, callId: string, args: string): Ev[] => [
  {
    type: 'response.output_item.added',
    item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: '' },
  },
  { type: 'response.function_call_arguments.delta', item_id: `fc_${callId}`, delta: args },
  {
    type: 'response.output_item.done',
    item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: args },
  },
  completed,
]

const SECRET_ARGS = '{"query":"SECRET-QUERY"}'
const SECRET_OUTPUT = 'ENG-1 SECRET-RESULT'

function connectorTool(): ClientTool & { execute: ReturnType<typeof vi.fn> } {
  return {
    definition: {
      type: 'function',
      name: 'linear__list_issues',
      description: 'ours',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    },
    maxCalls: 2,
    isOffered: (gate) => !gate.suppressTools && gate.modelSupportsTools,
    execute: vi.fn(async () => SECRET_OUTPUT),
    forceAnswer: { output: 'no more', journalType: 'request:connector-force-answer' },
    saveOutput: false,
    unansweredReason: 'connector-unanswered',
  }
}

async function run(
  rounds: Ev[][],
  opts: { modelInfo?: ModelInfo; overrides?: Partial<RunStreamOptions> } = {},
) {
  nodeBuiltinToolsMock.mockReturnValue([])
  nodeModelInfoMock.mockReturnValue(opts.modelInfo ?? ({ toolUse: true } as ModelInfo))
  const bodies: Array<Record<string, unknown>> = []
  let round = 0
  createMock.mockImplementation((body: Record<string, unknown>) => {
    bodies.push(structuredClone(body))
    return Promise.resolve(stream(rounds[round++] ?? []))
  })
  const log: string[] = []
  const saved: string[] = []
  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [{ role: 'user', content: 'what is assigned to me?' }],
      signal: new AbortController().signal,
      activeConnectors: ['linear'],
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onToolUnanswered: (reason) => log.push(`unanswered:${reason}`),
      onClientToolOutput: ({ name }) => saved.push(name),
      onDone: () => {
        log.push('done')
        resolve()
      },
      onError: () => {
        log.push('error')
        resolve()
      },
      ...opts.overrides,
    })
  })
  const toolNames = (b: Record<string, unknown>) =>
    ((b.tools as Array<{ name?: string; type: string }> | undefined) ?? []).map(
      (t) => t.name ?? t.type,
    )
  return { bodies, log, saved, toolNames }
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  diagRecords.length = 0
  vi.stubEnv('VITE_ZS_CONNECTORS', '1')
  setDocsToolEnabled(true)
  // Everything on in the chat is connected.
  connectedConnectorsMock.mockImplementation(async (v: string[]) => v)
  // The guardrails' "offered" state: a connector on in the chat (run() passes
  // `activeConnectors`), a model off the denylist.
  // pipeline.connector-guardrails.test.ts covers the gates themselves.
  setActiveOperatorBinding({
    ...getActiveOperatorBinding()!,
    modelId: 'deepseek/deepseek-v4.1-flash',
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  localStorage.clear()
})

describe('connector tools in the round loop', () => {
  it('offers the turn’s connector tools after the static ones, runs them, never saves them', async () => {
    const tool = connectorTool()
    connectorToolsForTurnMock.mockResolvedValue([tool])
    const r = await run([call('linear__list_issues', 'call_1', SECRET_ARGS), answer])
    expect(r.toolNames(r.bodies[0])).toEqual(['zerosignal_docs', 'linear__list_issues'])
    expect(tool.execute).toHaveBeenCalledTimes(1)
    expect(tool.execute.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
    expect(JSON.stringify(r.bodies[1].input)).toContain(SECRET_OUTPUT)
    expect(r.saved).toEqual([])
    expect(r.log).toEqual(['done'])
  })

  it('does not resolve connector tools for a suppressed turn or a model without tool use', async () => {
    connectorToolsForTurnMock.mockResolvedValue([connectorTool()])
    await run([answer], { overrides: { suppressTools: true } })
    await run([answer], { modelInfo: { toolUse: false } as ModelInfo })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
  })

  it('keeps connector arguments and results out of diagnostics, round bodies and events', async () => {
    connectorToolsForTurnMock.mockResolvedValue([connectorTool()])
    const r = await run([call('linear__list_issues', 'call_1', SECRET_ARGS), answer])
    expect(diagRecords).toHaveLength(2)
    const captured = JSON.stringify(diagRecords)
    expect(captured).not.toContain('SECRET-QUERY')
    expect(captured).not.toContain('SECRET-RESULT')
    const round2 = diagRecords[1].request as { input: Array<Record<string, unknown>> }
    expect(round2.input.filter((i) => i.type)).toEqual([
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'linear__list_issues',
        arguments: '[connector arguments omitted]',
      },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: `[connector output omitted: ${
          (r.bodies[1].input as Array<{ type?: string; output?: string }>).find(
            (i) => i.type === 'function_call_output',
          )!.output!.length
        } chars]`,
      },
    ])
    // The wire itself is untouched.
    expect(JSON.stringify(r.bodies[1])).toContain('SECRET-QUERY')
  })

  it('pairs a call to a connector tool this turn didn’t offer with a force-answer', async () => {
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([call('notion__search', 'call_1', SECRET_ARGS), answer])
    expect(r.bodies).toHaveLength(2)
    const outputs = (r.bodies[1].input as Array<{ type?: string; output?: string }>).filter(
      (i) => i.type === 'function_call_output',
    )
    expect(outputs[0].output).toContain('That connector tool is not available')
    expect(r.log).toEqual(['done'])
  })

  it('without the build flag, a connector-shaped call is an answer, as any unknown name was', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    const r = await run([call('notion__search', 'call_1', SECRET_ARGS), answer])
    expect(r.bodies).toHaveLength(1)
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
  })

  it('a turn that ran a connector tool but never answered gets the connector notice', async () => {
    connectorToolsForTurnMock.mockResolvedValue([connectorTool()])
    const again = call('linear__list_issues', 'call_1', SECRET_ARGS)
    const r = await run([again, again, again, [completed]])
    expect(r.log).toEqual(['unanswered:connector-unanswered', 'done'])
  })
})
