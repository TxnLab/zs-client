// The connector turn budget in the pipeline: which turns get it, what it is
// sized from, the round-1 spend guard, and the spend check before each tool
// phase. The budget's own arithmetic is pinned in connectors/turn-budget.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createMock,
  nodeBuiltinToolsMock,
  nodeModelInfoMock,
  connectorToolsForTurnMock,
  connectedConnectorsMock,
  createTurnSpendMock,
  journalMock,
  budgets,
  budgetOpts,
} = vi.hoisted(() => ({
  budgets: [] as Array<import('../connectors/turn-budget.ts').ConnectorTurnBudget>,
  budgetOpts: [] as Array<import('../connectors/turn-budget.ts').TurnBudgetOptions>,
  createMock: vi.fn(),
  nodeBuiltinToolsMock: vi.fn(),
  nodeModelInfoMock: vi.fn(),
  connectorToolsForTurnMock: vi.fn(),
  connectedConnectorsMock: vi.fn(),
  createTurnSpendMock: vi.fn(),
  journalMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)
vi.mock('../operators/catalog-snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/catalog-snapshot.ts')>()),
  nodeBuiltinTools: nodeBuiltinToolsMock,
  nodeModelInfo: nodeModelInfoMock,
}))
vi.mock('../connectors/chat-connectors.ts', async () => {
  const actual = await vi.importActual<typeof import('../connectors/turn-budget.ts')>(
    '../connectors/turn-budget.ts',
  )
  return {
    ...actual,
    // The real budget, watched: what the pipeline hands it is the wiring.
    createConnectorTurnBudget: (o: Parameters<typeof actual.createConnectorTurnBudget>[0]) => {
      budgetOpts.push(o)
      const b = actual.createConnectorTurnBudget(o)
      vi.spyOn(b, 'beginPhase')
      vi.spyOn(b, 'account')
      vi.spyOn(b, 'reserve')
      budgets.push(b)
      return b
    },
    connectorToolsForTurn: connectorToolsForTurnMock,
    connectedConnectors: connectedConnectorsMock,
  }
})
vi.mock('../connectors/turn-spend.ts', () => ({ createTurnSpend: createTurnSpendMock }))
vi.mock('./client-tools.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./client-tools.ts')>()
  return { ...actual, runClientToolLoop: vi.fn(actual.runClientToolLoop) }
})
vi.mock('../diagnostics/journal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/journal.ts')>()
  return { ...actual, recordJournalEvent: journalMock }
})
vi.mock('./dev-request-log.ts', () => ({ recordOutgoingRequest: vi.fn() }))
vi.mock('../docs-corpus/docs-retrieval.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docs-corpus/docs-retrieval.ts')>()
  return { ...actual, retrieveDocs: vi.fn(async () => []) }
})

import { runZsStream, type RunStreamOptions } from './pipeline.ts'
import { runClientToolLoop, type ClientTool } from './client-tools.ts'
import { setDocsToolEnabled } from './docs-tool-toggle.ts'
import { getActiveOperatorBinding, setActiveOperatorBinding } from '../operators/active-binding.ts'
import type { ModelInfo } from './operator-details.ts'
import {
  CONNECTOR_MAX_ROUNDS,
  decisionFor,
  type ConnectorTurnBudget,
  type TurnSpend,
} from '../connectors/turn-budget.ts'
import { CONNECTOR_STATUS_LINES } from '../connectors/guardrails.ts'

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
  { type: 'response.output_text.delta', item_id: 'm1', delta: 'Here is what I found.' },
  completed,
]
const call = (name: string, callId: string): Ev[] => [
  {
    type: 'response.output_item.done',
    item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: '{}' },
  },
  completed,
]

// A connector tool that asks the turn budget, as the real ones do.
function budgeted(limits: ConnectorTurnBudget | undefined): ClientTool {
  return {
    definition: { type: 'function', name: 'folder__read', description: 'ours', parameters: {} },
    maxCalls: 8,
    isOffered: (gate) => !gate.suppressTools && gate.modelSupportsTools,
    execute: vi.fn(async () => {
      const refused = limits!.startCall('folder')
      if (refused) return { refused: decisionFor(refused), output: `not run: ${refused}` }
      return limits!.record('the note')
    }),
    budgeted: true,
    admit: () => {
      const reason = limits!.admit('folder')
      return reason ? { refused: decisionFor(reason), output: `not run: ${reason}` } : null
    },
    available: () => limits!.available('folder'),
    forceAnswer: { output: 'no more', journalType: 'request:connector-force-answer' },
    saveOutput: false,
    unansweredReason: 'connector-unanswered',
  }
}

function spend(balances: Array<bigint | null>): TurnSpend {
  let i = 0
  return {
    spendable: vi.fn(async () => balances[Math.min(i++, balances.length - 1)]),
    roundCost: (bound) => BigInt(bound) + 1_000n,
    inputMicroUsdcPerToken: () => 0,
  }
}

async function run(rounds: Ev[][], overrides: Partial<RunStreamOptions> = {}) {
  nodeBuiltinToolsMock.mockReturnValue([])
  nodeModelInfoMock.mockReturnValue({ toolUse: true } as ModelInfo)
  return runWith(rounds, overrides)
}

// As run(), with whatever built-ins and model the test set up.
async function runWith(rounds: Ev[][], overrides: Partial<RunStreamOptions> = {}) {
  const bodies: Array<Record<string, unknown>> = []
  let round = 0
  createMock.mockImplementation((body: Record<string, unknown>) => {
    bodies.push(structuredClone(body))
    return Promise.resolve(stream(rounds[round++] ?? []))
  })
  const log: string[] = []
  const decided: string[] = []
  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [
        { role: 'system', content: 'Today is Wednesday.' },
        { role: 'user', content: 'summarize my vault' },
      ],
      signal: new AbortController().signal,
      activeConnectors: ['folder'],
      contextWindow: 128_000,
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onConnectorCallDecided: ({ decision }) => decided.push(decision),
      onDone: () => {
        log.push('done')
        resolve()
      },
      onError: () => {
        log.push('error')
        resolve()
      },
      ...overrides,
    })
  })
  const toolNames = (b: Record<string, unknown>) =>
    ((b.tools as Array<{ name?: string; type: string }> | undefined) ?? []).map(
      (t) => t.name ?? t.type,
    )
  const loopArgs = vi.mocked(runClientToolLoop).mock.calls[0]?.[0]
  const journaled = (type: string) =>
    journalMock.mock.calls.map(([e]) => e).filter((e) => e.type === type)
  return { bodies, log, decided, toolNames, loopArgs, journaled }
}

beforeEach(() => {
  vi.clearAllMocks()
  budgets.length = 0
  budgetOpts.length = 0
  vi.stubEnv('VITE_ZS_CONNECTORS', '1')
  setDocsToolEnabled(true)
  connectedConnectorsMock.mockImplementation(async (v: string[]) => v)
  connectorToolsForTurnMock.mockImplementation(
    async (_v: unknown, _a: unknown, limits?: ConnectorTurnBudget) => [budgeted(limits)],
  )
  // Unreadable by default: every check fails open.
  createTurnSpendMock.mockImplementation(() => spend([null]))
  setActiveOperatorBinding({
    ...getActiveOperatorBinding()!,
    modelId: 'deepseek/deepseek-v4.1-flash',
  })
})
afterEach(() => vi.unstubAllEnvs())

describe('which turns get the connector budget', () => {
  it(`a turn offering connector tools gets ${CONNECTOR_MAX_ROUNDS} rounds and a sized budget`, async () => {
    const r = await run([
      call('folder__read', 'c1'),
      call('folder__read', 'c2'),
      call('folder__read', 'c3'),
      call('folder__read', 'c4'),
      call('folder__read', 'c5'),
      answer,
    ])
    expect(r.loopArgs!.maxRounds).toBe(CONNECTOR_MAX_ROUNDS)
    expect(r.loopArgs!.beforeTools).toBeTypeOf('function')
    expect(r.bodies).toHaveLength(6)
    // The last round must answer: no connector tools on it.
    expect(r.toolNames(r.bodies[5])).not.toContain('folder__read')
    expect(r.log).toEqual(['done'])
    // Sized from the attempt's window and output ceiling.
    const [[args]] = createTurnSpendMock.mock.calls
    expect(args).toMatchObject({ contextWindow: 128_000 })
    const [summary] = r.journaled('request:connector-turn-budget')
    expect(summary.payload).toMatchObject({
      rounds: 6,
      calls: 5,
      resultChars: 5 * 'the note'.length,
    })
  })

  // A 9.11 node forwards a body past its input ceiling, so the budget's limit
  // follows the target node's version, and a node that reports none is old.
  it.each([
    ['9.11', true],
    ['9.10', false],
    [undefined, false],
  ])('sizes the limit for a node at proto %s: defersFit %s', async (protoVersion, defersFit) => {
    nodeBuiltinToolsMock.mockReturnValue([])
    nodeModelInfoMock.mockReturnValue({ toolUse: true, protoVersion } as ModelInfo)
    await runWith([answer])
    expect(budgetOpts).toHaveLength(1)
    expect(budgetOpts[0].defersFit).toBe(defersFit)
  })

  it('a turn without connector tools keeps the loop’s own 3 rounds and no budget', async () => {
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([answer])
    expect(r.loopArgs!.maxRounds).toBeUndefined()
    expect(r.loopArgs!.beforeTools).toBeUndefined()
    expect(r.journaled('request:connector-turn-budget')).toEqual([])
  })
})

describe('the round-1 spend guard', () => {
  it('offers no lookups when the balance can’t pay one and its answer, and says why', async () => {
    createTurnSpendMock.mockImplementation(() => spend([1_500n]))
    const r = await run([answer])
    expect(r.toolNames(r.bodies[0])).not.toContain('folder__read')
    expect(JSON.stringify(r.bodies[0].input)).toContain(CONNECTOR_STATUS_LINES.balance)
    expect(r.journaled('request:connector-balance-short')).toHaveLength(1)
    expect(r.loopArgs!.maxRounds).toBeUndefined()
    expect(r.log).toEqual(['done'])
  })

  it('offers them when it can', async () => {
    createTurnSpendMock.mockImplementation(() => spend([10_000_000n]))
    const r = await run([answer])
    expect(r.toolNames(r.bodies[0])).toContain('folder__read')
    expect(JSON.stringify(r.bodies[0].input)).not.toContain(CONNECTOR_STATUS_LINES.balance)
  })
})

describe('the spend check before each tool phase', () => {
  // The balance fell between round 1 and the tool phase (another tab spent
  // it): the lookup isn't run, the next round has no tools, and it answers.
  it('a next round that can’t be paid runs no lookup, and the turn still answers', async () => {
    createTurnSpendMock.mockImplementation(() => spend([10_000_000n, 1_000n]))
    const r = await run([call('folder__read', 'c1'), answer])
    expect(r.decided).toEqual(['limit'])
    const outputs = (r.bodies[1].input as Array<{ type?: string; output?: string }>).filter(
      (i) => i.type === 'function_call_output',
    )
    expect(outputs[0].output).toContain('not run: balance')
    expect(r.toolNames(r.bodies[1])).not.toContain('folder__read')
    expect(r.log).toEqual(['done'])
  })
})

describe('the history line on the wire', () => {
  const system = (b: Record<string, unknown>) =>
    JSON.stringify((b.input as Array<{ role?: string }>).find((m) => m.role === 'system'))

  it('rides the system message when a connector call ran earlier, even with none on now', async () => {
    const r = await run([answer], {
      connectorHistory: true,
      connectorTainted: true,
      activeConnectors: [],
    })
    expect(system(r.bodies[0])).toContain(CONNECTOR_STATUS_LINES.history)
  })

  it('is absent otherwise', async () => {
    const r = await run([answer], { connectorTainted: true, activeConnectors: [] })
    expect(system(r.bodies[0])).not.toContain(CONNECTOR_STATUS_LINES.history)
  })
})

describe('what the pipeline hands the budget', () => {
  it('each phase’s round, every other text, and a hold for the docs tool’s output', async () => {
    let n = 0
    connectorToolsForTurnMock.mockImplementation(
      async (_v: unknown, _a: unknown, limits?: ConnectorTurnBudget) => {
        const tool = budgeted(limits)
        const admit = tool.admit!
        // The second lookup of round 1 is refused: its text is the loop's.
        tool.admit = (call, ctx) =>
          n++ === 1 ? { refused: 'limit', output: 'not run: calls' } : admit(call, ctx)
        return [tool]
      },
    )
    const round1: Ev[] = [
      ...call('folder__read', 'c1').slice(0, 1),
      ...call('folder__read', 'c2').slice(0, 1),
      ...call('zerosignal_docs', 'd1'),
    ]
    const r = await run([round1, call('folder__read', 'c3'), answer])
    expect(r.log).toEqual(['done'])
    const [b] = budgets
    expect(vi.mocked(b.beginPhase).mock.calls.map(([, round, max]) => [round, max])).toEqual([
      [1, CONNECTOR_MAX_ROUNDS],
      [2, CONNECTOR_MAX_ROUNDS],
    ])
    const holds = vi.mocked(b.reserve).mock.calls.map(([c]) => c)
    expect(holds).toEqual([12_500, -12_500])
    const texts = vi.mocked(b.account).mock.calls.map(([t]) => t)
    expect(texts).toContain('not run: calls')
    expect(texts.some((t) => t.includes('No ZeroSignal documentation matched'))).toBe(true)
  })
})

describe('the round-1 guard, at its edges', () => {
  const fixed = (spendable: bigint): TurnSpend => ({
    spendable: vi.fn(async () => spendable),
    roundCost: () => 1_000n,
    inputMicroUsdcPerToken: () => 0,
  })

  it('offers lookups when the balance covers exactly two rounds, not one less', async () => {
    createTurnSpendMock.mockImplementation(() => fixed(2_000n))
    let r = await run([answer])
    expect(r.toolNames(r.bodies[0])).toContain('folder__read')
    createTurnSpendMock.mockImplementation(() => fixed(1_999n))
    r = await run([answer])
    expect(r.toolNames(r.bodies[0])).not.toContain('folder__read')
  })

  it('prices round 1 from the whole request: the messages and the connector definitions', async () => {
    const spend = { ...fixed(10_000_000n), roundCost: vi.fn(() => 1_000n) }
    createTurnSpendMock.mockImplementation(() => spend)
    const history = [
      { role: 'system', content: 'Today is Wednesday.' },
      { role: 'user', content: 'x'.repeat(20_000) },
    ]
    const definition = {
      ...budgeted(undefined).definition,
      description: 'y'.repeat(10_000),
    }
    connectorToolsForTurnMock.mockImplementation(
      async (_v: unknown, _a: unknown, limits?: ConnectorTurnBudget) => [
        { ...budgeted(limits), definition },
      ],
    )
    await run([answer], { messages: history as never })
    const [[bound]] = spend.roundCost.mock.calls as unknown as [[number]]
    // Both the history and the connector definitions are in what it priced.
    expect(bound).toBeGreaterThan((20_000 + 10_000) / 2)
  })

  it('reads no balance, and says nothing of it, when no connector tools were found', async () => {
    const spend = fixed(0n)
    createTurnSpendMock.mockImplementation(() => spend)
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([answer])
    expect(spend.spendable).not.toHaveBeenCalled()
    expect(JSON.stringify(r.bodies[0].input)).not.toContain(CONNECTOR_STATUS_LINES.balance)
  })
})

// The guard prices round 1 as the wire will send it: with the operator
// built-ins that will actually ride, whose tool-loop headroom the reserve adds.
describe('what the round-1 guard assumes rides', () => {
  it.each([
    ['web search only (withheld on a connector turn)', ['zs_web_search'], false],
    ['image generation', ['zs_image_generation'], true],
    ['image editing', ['zs_image_edit'], true],
    ['web search and image generation', ['zs_web_search', 'zs_image_generation'], true],
    ['nothing', [], false],
  ] as const)('%s', async (_name, types, rides) => {
    const seen: boolean[] = []
    createTurnSpendMock.mockImplementation((input: { carriesTools: () => boolean }) => ({
      spendable: async () => 10_000_000_000n,
      roundCost: () => {
        seen.push(input.carriesTools())
        return 1n
      },
      inputMicroUsdcPerToken: () => 0,
    }))
    nodeModelInfoMock.mockReturnValue({
      toolUse: true,
      imageToolRateMicroUsdc: 40_000,
      imageEditToolRateMicroUsdc: 40_000,
    } as ModelInfo)
    nodeBuiltinToolsMock.mockReturnValue(types.map((type) => ({ type })))
    const r = await runWith([answer])
    const wire = r.toolNames(r.bodies[0]).filter((n) => n.startsWith('zs_'))
    expect(wire.length > 0).toBe(rides)
    expect(seen[0]).toBe(rides)
  })
})
