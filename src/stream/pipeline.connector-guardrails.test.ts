// The connectors guardrails in the pipeline (connectors/guardrails.ts): the
// exfiltration rule, the attested-only gate and its refusal, and the model
// allowlist, all decided per attempt against the node and model that attempt
// seals to. The pure decision is covered in connectors/guardrails.test.ts;
// this pins what reaches the wire.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createMock,
  nodeBuiltinToolsMock,
  nodeModelInfoMock,
  connectorToolsForTurnMock,
  connectedConnectorsMock,
  connectorViewMock,
  connectorVerdictForNodeMock,
  attestedUpstreamHostMock,
  waitForConnectorVerdictMock,
  recheckConnectorVerdictMock,
  recordJournalEventMock,
} = vi.hoisted(() => ({
  recheckConnectorVerdictMock: vi.fn(),
  connectorViewMock: vi.fn(),
  createMock: vi.fn(),
  nodeBuiltinToolsMock: vi.fn(),
  nodeModelInfoMock: vi.fn(),
  connectorToolsForTurnMock: vi.fn(),
  connectedConnectorsMock: vi.fn(),
  connectorVerdictForNodeMock: vi.fn(),
  attestedUpstreamHostMock: vi.fn(),
  waitForConnectorVerdictMock: vi.fn(),
  recordJournalEventMock: vi.fn(),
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
  connectorToolsStore: { getView: connectorViewMock },
}))
vi.mock('../operators/tee-attestation.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../operators/tee-attestation.ts')>()
  return {
    ...actual,
    connectorVerdictForNode: connectorVerdictForNodeMock,
    attestedUpstreamHost: attestedUpstreamHostMock,
    waitForConnectorVerdict: waitForConnectorVerdictMock,
  }
})
vi.mock('../operators/tee-recheck.ts', () => ({
  recheckConnectorVerdict: recheckConnectorVerdictMock,
}))
vi.mock('../diagnostics/journal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../diagnostics/journal.ts')>()
  return { ...actual, recordJournalEvent: recordJournalEventMock }
})
vi.mock('./dev-request-log.ts', () => ({ recordOutgoingRequest: vi.fn() }))
vi.mock('../docs-corpus/docs-retrieval.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docs-corpus/docs-retrieval.ts')>()
  return { ...actual, retrieveDocs: vi.fn(async () => []) }
})

import { ZsError } from '@txnlab/zerosignal'

import { runZsStream, type RunStreamOptions } from './pipeline.ts'
import { setDocsToolEnabled } from './docs-tool-toggle.ts'
import { setWebSearchEnabled } from './web-search-toggle.ts'
import { ZsServerError } from './error-catalog.ts'
import type { ClientTool } from './client-tools.ts'
import type { ZsBuiltinToolEntry, ModelInfo } from './operator-details.ts'
import type { ChatVendorId } from '../connectors/chat-allowlist.ts'
import {
  CONNECTOR_STATUS_LINES,
  CONNECTOR_VERDICT_WAIT_MS,
  SEAL_PENDING_COPY,
  SEAL_REFUSED_COPY,
  TAINTED_PENDING_COPY,
  TAINTED_REFUSAL_COPY,
  composerGuardView,
  getGuardSwitches,
  setGuardSwitch,
} from '../connectors/guardrails.ts'
import {
  getActiveOperatorBinding,
  setActiveOperatorBinding,
  type ActiveOperatorBinding,
} from '../operators/active-binding.ts'
import { setCatalogSnapshot } from '../operators/dispatch-candidates.ts'
import type { SealTarget } from '../connectors/seal-gate.ts'
import { deriveComposerReserveInputs } from '../chat/use-low-balance.ts'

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
  { type: 'response.output_text.delta', item_id: 'm1', delta: 'Done.' },
  completed,
]
const call = (name: string, callId: string, itemId = `fc_${callId}`): Ev[] => [
  {
    type: 'response.output_item.added',
    item: { type: 'function_call', id: itemId, call_id: callId, name, arguments: '' },
  },
  {
    type: 'response.output_item.done',
    item: { type: 'function_call', id: itemId, call_id: callId, name, arguments: '{}' },
  },
  completed,
]

const WEB_TOOLS: ZsBuiltinToolEntry[] = [
  { type: 'zs_web_search' },
  { type: 'zs_web_read' },
  { type: 'zs_image_search' },
] as ZsBuiltinToolEntry[]
const WEB_TYPES = ['zs_web_search', 'zs_web_read', 'zs_image_search']
const ALLOWED = 'deepseek/deepseek-v4.1-flash'

function connectorTool(): ClientTool & { execute: ReturnType<typeof vi.fn> } {
  return {
    definition: {
      type: 'function',
      name: 'linear__list_issues',
      description: 'ours',
      parameters: { type: 'object', properties: {} },
    },
    maxCalls: 2,
    isOffered: (gate) => !gate.suppressTools && gate.modelSupportsTools,
    execute: vi.fn(async () => 'ENG-1'),
    forceAnswer: { output: 'no more', journalType: 'request:connector-force-answer' },
    saveOutput: false,
    unansweredReason: 'connector-unanswered',
  }
}

// The definitions cache's per-vendor status, as the pipeline reads it after
// asking for the turn's tools.
function view(over: Partial<Record<ChatVendorId, string>> = {}) {
  const status = (v: ChatVendorId) => ({ status: over[v] ?? 'ready', tools: [], missing: [] })
  return { linear: status('linear'), notion: status('notion'), folder: status('folder') }
}

function binding(over: Partial<ActiveOperatorBinding> = {}): ActiveOperatorBinding {
  return { ...getActiveOperatorBinding()!, modelId: ALLOWED, ...over }
}

// Half an hour out, as a node mints its keys.
const keyExpiry = () => Math.floor(Date.now() / 1000) + 1800

// The key the SDK's registry holds for a node: the catalog row's, which is
// what its rounds are sealed to. A row carries a key only with its expiry.
function seatKey(b: ActiveOperatorBinding, recipient: string) {
  setCatalogSnapshot([
    {
      operator: { id: b.operatorId, nodeId: b.nodeId, baseUrl: 'https://node.example' },
      ...(recipient !== '' && { ephemeralRecipient: recipient, ephemeralExpiry: keyExpiry() }),
      modelInfos: new Map(),
    },
  ] as never)
}

type SealGate = (op: SealTarget, signal?: AbortSignal) => Promise<boolean>

// The SDK's view of a binding's node, carrying the key it would seal to.
const sdkNode = (b: ActiveOperatorBinding, key: string): SealTarget => ({
  id: Number(b.operatorId),
  nodeId: Number(b.nodeId),
  ephemeralRecipient: key,
  ephemeralExpiry: keyExpiry(),
})

// The node a verdict wait is about: the pipeline passes a getter where the key
// may land during the wait.
const targetNow = (t: unknown) => (typeof t === 'function' ? (t as () => unknown)() : t)

// The chat's `activeConnectors`: what the + menu has on for this conversation.
let active: ChatVendorId[] = ['linear']

// A round scripted against the request the SDK was handed: it may consult the
// gate, then stream its events or fail as the SDK's own dispatch would.
type ScriptedRound = (request: { admitNode?: SealGate }) => Promise<Ev[]>

// The SDK's answer when no candidate for a pinned round was admitted.
const noTee = new ZsError({ kind: 'no_route', code: 'no_tee_capacity', message: 'no node' })

async function run(rounds: Array<Ev[] | ScriptedRound>, overrides: Partial<RunStreamOptions> = {}) {
  nodeBuiltinToolsMock.mockReturnValue(WEB_TOOLS)
  nodeModelInfoMock.mockReturnValue({ toolUse: true } as ModelInfo)
  const bodies: Array<Record<string, unknown>> = []
  // The node each round is pinned to, the seal gate it hands the SDK, and
  // whether it asks for an attested node.
  const pins: unknown[] = []
  const gates: Array<SealGate | undefined> = []
  const tees: unknown[] = []
  let round = 0
  createMock.mockImplementation(
    (
      body: Record<string, unknown>,
      o: { request: { body?: unknown; admitNode?: SealGate; requireTee?: boolean } },
    ) => {
      bodies.push(structuredClone(body))
      pins.push((JSON.parse(String(o.request.body)) as { provider: unknown }).provider)
      gates.push(o.request.admitNode)
      tees.push(o.request.requireTee)
      const next = rounds[round++] ?? []
      return typeof next === 'function'
        ? next(o.request).then(stream)
        : Promise.resolve(stream(next))
    },
  )
  const seated: Array<{ itemId: string; callId: string; name: string; seatId?: string }> = []
  let error: unknown = null
  await new Promise<void>((resolve) => {
    runZsStream({
      messages: [{ role: 'user', content: 'what is assigned to me?' }],
      signal: new AbortController().signal,
      conversationId: 'c1',
      activeConnectors: active,
      onItemOpened: () => {},
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      onToolCallDelta: () => {},
      onItemClosed: () => {},
      onConnectorCallRun: (args) => seated.push(args),
      onDone: () => resolve(),
      onError: (err) => {
        error = err
        resolve()
      },
      ...overrides,
    })
  })
  const names = (b: Record<string, unknown>) =>
    ((b.tools as Array<{ name?: string; type: string }> | undefined) ?? []).map(
      (t) => t.name ?? t.type,
    )
  const web = (b: Record<string, unknown>) => names(b).filter((n) => WEB_TYPES.includes(n))
  return { bodies, pins, gates, tees, names, web, seated, error }
}

// The pin a round to this binding's node carries.
function pinOf(b: ActiveOperatorBinding) {
  return { only: [`${b.operatorId}:${b.nodeId}`], allow_fallbacks: false }
}

function guardEvents() {
  return recordJournalEventMock.mock.calls
    .map(([e]) => e as { type: string; payload: unknown })
    .filter((e) => e.type === 'request:connector-guardrails')
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  vi.stubEnv('VITE_ZS_CONNECTORS', '1')
  setDocsToolEnabled(false)
  active = ['linear']
  setActiveOperatorBinding(binding())
  connectorToolsForTurnMock.mockResolvedValue([connectorTool()])
  // Everything on in the chat is connected, unless a test says otherwise.
  connectedConnectorsMock.mockImplementation(async (v: ChatVendorId[]) => v)
  connectorViewMock.mockReturnValue(view())
  connectorVerdictForNodeMock.mockReturnValue('missing')
  attestedUpstreamHostMock.mockReturnValue(null)
  // By default the wait finds what the verdict mock says, as the real one would.
  waitForConnectorVerdictMock.mockImplementation(async (rows: () => unknown[], target: unknown) =>
    connectorVerdictForNodeMock(rows(), targetNow(target)),
  )
  // By default the registry's re-check finds nothing to judge.
  recheckConnectorVerdictMock.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  localStorage.clear()
  setCatalogSnapshot([])
})

describe('per-chat activation', () => {
  it('asks the façade for exactly the connectors on in this chat', async () => {
    active = ['notion', 'folder']
    await run([answer])
    expect(connectorToolsForTurnMock.mock.calls[0][0]).toEqual(['notion', 'folder'])
  })

  // A chat's list can name a vendor with no connection on this profile (since
  // disconnected, or synced from another device): it asks for nothing.
  it('treats a connector on in the chat but not connected here as off', async () => {
    active = ['linear', 'notion']
    connectedConnectorsMock.mockImplementation(async (v: ChatVendorId[]) =>
      v.filter((x) => x === 'linear'),
    )
    await run([answer])
    expect(connectorToolsForTurnMock.mock.calls[0][0]).toEqual(['linear'])
  })

  it('asks for nothing, and says nothing, when none of the chat’s connectors is connected', async () => {
    active = ['notion']
    connectedConnectorsMock.mockResolvedValue([])
    const r = await run([answer], {
      bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }),
    })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    expect(r.web(r.bodies[0])).toEqual(WEB_TYPES)
    expect(JSON.stringify(r.bodies[0])).not.toContain('connector_status')
  })

  // Fails closed: if which connectors are connected can't be learned, the chat
  // asks for none.
  it('asks for nothing when the connection check can’t load', async () => {
    active = ['notion']
    connectedConnectorsMock.mockRejectedValue(new Error('chunk 404'))
    const r = await run([answer], {
      messages: [
        { role: 'system', content: 'ctx' },
        { role: 'user', content: 'q' },
      ],
    })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    expect(guardEvents()).toEqual([])
    expect(JSON.stringify(r.bodies[0])).not.toContain('connector_status')
  })

  // A chat with nothing switched on is built exactly as in a build without
  // connectors: same body bytes, and the façade isn't even asked.
  it('sends a chat with no connector on byte-identically to a build without connectors', async () => {
    active = []
    const on = await run([answer])
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    const off = await run([answer])
    expect(JSON.stringify(on.bodies)).toBe(JSON.stringify(off.bodies))
  })
})

describe('web tools on connector turns', () => {
  it('are withheld on every round of a turn that offers connector tools', async () => {
    const r = await run([call('linear__list_issues', 'call_1'), answer])
    expect(r.bodies).toHaveLength(2)
    expect(r.names(r.bodies[0])).toEqual(['linear__list_issues'])
    expect(r.web(r.bodies[1])).toEqual([])
  })

  it('stay withheld in a conversation that used connectors, with connectors now off', async () => {
    active = []
    const r = await run([answer], { connectorTainted: true })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    expect(r.names(r.bodies[0])).toEqual([])
  })

  it('ride a clean turn with no connector tools', async () => {
    active = []
    const r = await run([answer])
    expect(r.web(r.bodies[0])).toEqual(WEB_TYPES)
  })

  // A connector the user switched on but whose definitions didn't load puts
  // no connector content in reach this turn.
  it('ride a clean turn whose connector tools did not load', async () => {
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([answer])
    expect(r.web(r.bodies[0])).toEqual(WEB_TYPES)
  })

  it('ride alongside connector tools only with the dev switch off', async () => {
    setGuardSwitch('suppressWeb', false)
    const r = await run([answer], { connectorTainted: true })
    expect(r.names(r.bodies[0])).toEqual([...WEB_TYPES, 'linear__list_issues'])
  })

  it('stay off when the user turned web search off, whatever the rule says', async () => {
    setGuardSwitch('suppressWeb', false)
    setWebSearchEnabled(false)
    const r = await run([answer])
    expect(r.web(r.bodies[0])).toEqual([])
  })

  it('are untouched in a build without connectors', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    const r = await run([answer], { connectorTainted: true })
    expect(r.web(r.bodies[0])).toEqual(WEB_TYPES)
    expect(guardEvents()).toEqual([])
  })
})

describe('the attested-only gate', () => {
  beforeEach(() => setGuardSwitch('attestedOnly', true))

  it('judges the node and the key the SDK will seal this attempt to', async () => {
    const b = getActiveOperatorBinding()!
    seatKey(b, 'age1catalog')
    await run([answer])
    expect(connectorVerdictForNodeMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        operatorId: b.operatorId,
        nodeId: b.nodeId,
        recipient: 'age1catalog',
      }),
    )
  })

  it.each(['sealed-local', 'attested-passthrough'] as const)(
    'offers connector tools on a %s node',
    async (verdict) => {
      connectorVerdictForNodeMock.mockReturnValue(verdict)
      const r = await run([answer])
      expect(r.names(r.bodies[0])).toEqual(['linear__list_issues'])
    },
  )

  it.each(['not-attested', 'missing'] as const)(
    'withholds connector tools on a %s node, leaving a clean turn its web tools',
    async (verdict) => {
      connectorVerdictForNodeMock.mockReturnValue(verdict)
      const r = await run([answer])
      expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
      expect(r.names(r.bodies[0])).toEqual(WEB_TYPES)
      expect(guardEvents()[0].payload).toMatchObject({
        reason: 'not-attested',
        attestedGate: verdict,
        connectorToolsOffered: false,
      })
    },
  )

  it.each([
    ['not-attested', 'connector_attested_required'],
    ['missing', 'connector_attestation_pending'],
  ] as const)(
    'refuses a tainted conversation on a %s node before sending anything',
    async (verdict, code) => {
      connectorVerdictForNodeMock.mockReturnValue(verdict)
      const r = await run([answer], { connectorTainted: true })
      expect(r.error).toBeInstanceOf(ZsServerError)
      expect((r.error as ZsServerError).code).toBe(code)
      expect((r.error as ZsServerError).status).toBeUndefined()
      // No round reached the SDK, so no reserve or payment.
      expect(createMock).not.toHaveBeenCalled()
    },
  )

  // A reload or key rotation: the node's key is unchecked when the turn starts.
  describe('a node whose key hasn’t been checked yet', () => {
    it('has the registry re-check the node, then offers connectors once it qualifies', async () => {
      connectorVerdictForNodeMock.mockReturnValue('missing')
      const row = { operator: { id: 0n } }
      recheckConnectorVerdictMock.mockResolvedValue({
        verdict: 'attested-passthrough',
        row,
        recipient: 'age1fresh',
      })
      const b = getActiveOperatorBinding()!
      seatKey(b, 'age1rotated')
      const r = await run([answer], { connectorTainted: true })
      expect(r.error).toBeNull()
      expect(r.names(r.bodies[0])).toEqual(['linear__list_issues'])
      const [node, ms, signal] = recheckConnectorVerdictMock.mock.calls[0]
      expect(node).toEqual({ operatorId: b.operatorId, nodeId: b.nodeId })
      expect(ms).toBe(CONNECTOR_VERDICT_WAIT_MS)
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(guardEvents()[0].payload).toMatchObject({ attestedGate: 'attested-passthrough' })
      // The review card names the host of the key the re-check judged.
      expect(attestedUpstreamHostMock).toHaveBeenCalledWith(
        [row],
        expect.objectContaining({ recipient: 'age1fresh' }),
      )
    })

    // A row warm-started after a reload has no key until its probe lands. With
    // nothing from the re-check, the turn reads the catalog again, judging a
    // key that landed meanwhile rather than the empty one it started on.
    it('judges a key that lands meanwhile when the re-check finds nothing', async () => {
      const b = getActiveOperatorBinding()!
      seatKey(b, '')
      connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
        t.recipient === 'age1landed' ? 'sealed-local' : 'missing',
      )
      recheckConnectorVerdictMock.mockImplementation(async () => {
        seatKey(b, 'age1landed')
        return undefined
      })
      const r = await run([answer], { connectorTainted: true })
      expect(r.error).toBeNull()
      expect(r.names(r.bodies[0])).toEqual(['linear__list_issues'])
      expect(attestedUpstreamHostMock).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ recipient: 'age1landed' }),
      )
    })

    it('refuses a tainted conversation as pending when the check doesn’t land', async () => {
      connectorVerdictForNodeMock.mockReturnValue('missing')
      const r = await run([answer], { connectorTainted: true })
      expect((r.error as ZsServerError).code).toBe('connector_attestation_pending')
      expect((r.error as ZsServerError).message).toBe(TAINTED_PENDING_COPY)
      expect(createMock).not.toHaveBeenCalled()
    })

    it('keeps the judged refusal for a node that isn’t attested, without a re-check', async () => {
      connectorVerdictForNodeMock.mockReturnValue('not-attested')
      const r = await run([answer], { connectorTainted: true })
      expect((r.error as ZsServerError).code).toBe('connector_attested_required')
      expect((r.error as ZsServerError).message).toBe(TAINTED_REFUSAL_COPY)
      expect(recheckConnectorVerdictMock).not.toHaveBeenCalled()
    })

    it('doesn’t re-check where the switch wouldn’t act on it', async () => {
      connectorVerdictForNodeMock.mockReturnValue('missing')
      setGuardSwitch('attestedOnly', false)
      await run([answer], { connectorTainted: true })
      setGuardSwitch('attestedOnly', true)
      active = []
      await run([answer])
      expect(recheckConnectorVerdictMock).not.toHaveBeenCalled()
    })
  })

  it('refuses the tainted summariser too', async () => {
    connectorVerdictForNodeMock.mockReturnValue('not-attested')
    const r = await run([answer], { connectorTainted: true, suppressTools: true })
    expect((r.error as ZsServerError).code).toBe('connector_attested_required')
  })

  it.each(['sealed-local', 'attested-passthrough'] as const)(
    'lets a tainted conversation continue on a %s node',
    async (verdict) => {
      connectorVerdictForNodeMock.mockReturnValue(verdict)
      const r = await run([answer], { connectorTainted: true })
      expect(r.error).toBeNull()
      expect(r.names(r.bodies[0])).toEqual(['linear__list_issues'])
    },
  )

  // A chat that used connectors on a node that isn't attested (the switch off
  // then), continued on the attested grok node with the switch on: it goes on,
  // it isn't refused. Another node that isn't attested still refuses it.
  it('continues a chat tainted on a node that isn’t attested once it moves to an attested one', async () => {
    const grok = binding({ nodeId: 7n, modelId: 'grok-4.6' })
    const other = binding({ nodeId: 8n })
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { nodeId: bigint }) =>
      t.nodeId === 7n ? 'attested-passthrough' : 'not-attested',
    )
    setGuardSwitch('attestedOnly', false)
    const earlier = await run([answer], { bindingOverride: other })
    expect(earlier.names(earlier.bodies[0])).toEqual(['linear__list_issues'])

    setGuardSwitch('attestedOnly', true)
    const moved = await run([answer], { bindingOverride: grok, connectorTainted: true })
    expect(moved.error).toBeNull()
    expect(moved.names(moved.bodies[0])).toEqual(['linear__list_issues'])
    const back = await run([answer], { bindingOverride: other, connectorTainted: true })
    expect((back.error as ZsServerError).code).toBe('connector_attested_required')
  })

  // Failover: the dispatch loop re-runs the pipeline per attempt, and each
  // attempt is judged against its own node. Tool rounds never change node.
  it('re-decides per attempt, so a failover to a node that isn’t attested carries no connector tools', async () => {
    const attested = binding({ nodeId: 7n })
    const other = binding({ nodeId: 8n })
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { nodeId: bigint }) =>
      t.nodeId === 7n ? 'sealed-local' : 'not-attested',
    )
    const first = await run([answer], { bindingOverride: attested })
    const second = await run([answer], { bindingOverride: other })
    expect(first.names(first.bodies[0])).toEqual(['linear__list_issues'])
    expect(second.names(second.bodies[0])).toEqual(WEB_TYPES)
  })
})

describe('the connector model denylist', () => {
  it('withholds connector tools from a denylisted model', async () => {
    const r = await run([answer], {
      bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }),
    })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    expect(r.names(r.bodies[0])).toEqual(WEB_TYPES)
    expect(guardEvents()[0].payload).toEqual({
      connectorToolsOffered: false,
      webToolsSuppressed: false,
      reason: 'model-denied',
      attestedGate: 'off',
      modelDenied: true,
    })
  })

  it('matches the family under an operator-specific id', async () => {
    await run([answer], { bindingOverride: binding({ modelId: 'Gemini-3.8-Flash-FP8' }) })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
  })

  // No allowlist: a model nobody has tested keeps connectors.
  it('offers connectors to any other tool-capable model', async () => {
    const r = await run([answer], { bindingOverride: binding({ modelId: 'moonshotai/kimi-k3' }) })
    expect(r.names(r.bodies[0])).toEqual(['linear__list_issues'])
  })
})

describe('the guardrails journal', () => {
  it('records each decision as metadata, never content', async () => {
    await run([call('linear__list_issues', 'call_1'), answer])
    const events = guardEvents()
    expect(events).toHaveLength(1)
    expect(events[0].payload).toEqual({
      connectorToolsOffered: true,
      webToolsSuppressed: true,
      reason: 'offered',
      attestedGate: 'off',
      modelDenied: false,
    })
  })

  it('stays silent on a turn with no connectors and no taint', async () => {
    active = []
    await run([answer])
    expect(guardEvents()).toEqual([])
  })
})

describe('the taint a connector call leaves', () => {
  it('reports each connector call that ran, by item, call, name and seat', async () => {
    const r = await run([call('linear__list_issues', 'call_1'), answer])
    expect(r.seated).toEqual([
      { itemId: 'fc_call_1', callId: 'call_1', name: 'linear__list_issues', seatId: 'fc_call_1' },
    ])
  })

  // Nodes restart synthetic item ids per request: the second call of the same
  // tool arrives under the first one's item id, and must get a seat of its own.
  it('seats a repeat call of the same tool under its own id', async () => {
    connectorToolsForTurnMock.mockResolvedValue([connectorTool()])
    const r = await run([
      call('linear__list_issues', 'call_1', 'fc_synthetic_0'),
      call('linear__list_issues', 'call_2', 'fc_synthetic_0'),
      answer,
    ])
    expect(r.seated.map((s) => s.seatId)).toEqual(['fc_synthetic_0', 'fc_synthetic_0:call_2'])
  })

  // The docs tool is unsaved too; a docs lookup must not taint the conversation.
  it('reports nothing for the docs tool, which is unsaved but not a connector', async () => {
    setDocsToolEnabled(true)
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([call('zerosignal_docs', 'call_1'), answer])
    expect(r.error).toBeNull()
    expect(r.bodies).toHaveLength(2)
    expect(r.seated).toEqual([])
  })

  it('reports nothing for a connector call that did not run', async () => {
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([call('notion__search', 'call_1'), answer])
    expect(r.seated).toEqual([])
  })
})

// The escrow lockstep:
// the composer's estimate must drop exactly the tools the wire drops. With only
// web tools advertised, "the wire carries tools" and the estimate's
// `carriesTools` are the same question.
describe('the web-tool predicate, pipeline vs composer estimate', () => {
  it.each([
    { webSearchEnabled: true, tainted: false },
    { webSearchEnabled: true, tainted: true },
    { webSearchEnabled: false, tainted: false },
    { webSearchEnabled: false, tainted: true },
  ])('agree for %o', async ({ webSearchEnabled, tainted }) => {
    active = []
    setWebSearchEnabled(webSearchEnabled)
    const r = await run([answer], { connectorTainted: tainted })
    const wireCarriesWeb = r.web(r.bodies[0]).length > 0
    const estimate = deriveComposerReserveInputs({
      modelInfo: { toolUse: true } as ModelInfo,
      builtinTools: WEB_TOOLS,
      maxImages: 0,
      webSearchEnabled,
      docsToolEnabled: false,
      connectorSuppressed: tainted,
    })
    expect(estimate.carriesTools).toBe(wireCarriesWeb)
    expect(wireCarriesWeb).toBe(webSearchEnabled && !tainted)
  })
})

// The local folder is not MCP, but its tools ride the same map under the
// `folder__` prefix, so every rule above must reach them unchanged.
describe('the local folder’s tools, guarded like any connector', () => {
  function folderTool(): ReturnType<typeof connectorTool> {
    const t = connectorTool()
    return { ...t, definition: { ...t.definition, name: 'folder__search' } }
  }

  beforeEach(() => {
    active = ['folder']
    connectorToolsForTurnMock.mockResolvedValue([folderTool()])
  })

  it('withholds web tools on a turn that offers them, and records the call as taint', async () => {
    const r = await run([call('folder__search', 'call_1'), answer])
    expect(r.names(r.bodies[0])).toEqual(['folder__search'])
    expect(r.web(r.bodies[1])).toEqual([])
    expect(r.seated).toEqual([
      { itemId: 'fc_call_1', callId: 'call_1', name: 'folder__search', seatId: 'fc_call_1' },
    ])
    expect(guardEvents()[0].payload).toMatchObject({ reason: 'offered', webToolsSuppressed: true })
  })

  it('counts the folder alone as asking for connectors', async () => {
    setGuardSwitch('attestedOnly', true)
    connectorVerdictForNodeMock.mockReturnValue('not-attested')
    const r = await run([answer])
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    expect(guardEvents()[0].payload).toMatchObject({ reason: 'not-attested' })
    expect(r.names(r.bodies[0])).toEqual(WEB_TYPES)
  })

  it('refuses a conversation tainted by the folder on a node that isn’t attested', async () => {
    setGuardSwitch('attestedOnly', true)
    connectorVerdictForNodeMock.mockReturnValue('not-attested')
    const r = await run([answer], { connectorTainted: true })
    expect((r.error as ZsServerError).code).toBe('connector_attested_required')
    expect(createMock).not.toHaveBeenCalled()
  })

  it('withholds them from a denylisted model', async () => {
    const r = await run([answer], {
      bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }),
    })
    expect(connectorToolsForTurnMock).not.toHaveBeenCalled()
    expect(r.names(r.bodies[0])).toEqual(WEB_TYPES)
  })
})

// Posture rule 8: the model is told what this attempt withholds, in a block at
// the end of the system message, so it can say so instead of improvising.
describe('the model-side status lines', () => {
  const SYSTEM = {
    role: 'system' as const,
    content: '<conversation_context>\nctx\n</conversation_context>',
  }
  const USER = { role: 'user' as const, content: 'what is assigned to me?' }
  const system = (b: Record<string, unknown>) =>
    ((b.input as Array<{ role?: string; content?: unknown }>)[0].role === 'system'
      ? (b.input as Array<{ content: string }>)[0].content
      : '') as string
  const block = (b: Record<string, unknown>) =>
    /<connector_status>[\s\S]*<\/connector_status>/.exec(system(b))?.[0] ?? ''

  it('are absent from a chat that never turned a connector on', async () => {
    active = []
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(system(r.bodies[0])).toBe(SYSTEM.content)
  })

  it('say only that connectors are read-only while every one on is offered and web search is off', async () => {
    setWebSearchEnabled(false)
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(block(r.bodies[0])).toBe(
      '<connector_status>\n' +
        "Some capabilities are withheld in this conversation. If they matter, explain this plainly; don't suggest moving the user's data elsewhere to get around it.\n" +
        `- ${CONNECTOR_STATUS_LINES.readOnly}\n` +
        '</connector_status>',
    )
  })

  // Switched on isn't offered: a turn that finds no definitions ready carries
  // no connector tools, so it claims nothing about them.
  it('leave the read-only line out when no connector tools ride the attempt', async () => {
    setWebSearchEnabled(false)
    connectorToolsForTurnMock.mockResolvedValue([])
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(system(r.bodies[0])).toBe(SYSTEM.content)
  })

  it('leave the read-only line out on a denylisted model', async () => {
    const r = await run([answer], {
      messages: [SYSTEM, USER],
      bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }),
    })
    expect(block(r.bodies[0])).not.toContain(CONNECTOR_STATUS_LINES.readOnly)
  })

  it('go at the end of the system message, after everything already there', async () => {
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(system(r.bodies[0])).toBe(
      `${SYSTEM.content}\n\n<connector_status>\n` +
        "Some capabilities are withheld in this conversation. If they matter, explain this plainly; don't suggest moving the user's data elsewhere to get around it.\n" +
        '- Web search is off while connectors are on in this conversation.\n' +
        "- The user's connectors are read-only: you can look things up but can't create, edit or delete anything in them.\n" +
        '</connector_status>',
    )
  })

  // Estimate lockstep: the composer counts the block the wire will carry.
  it.each([
    ['connectors on', () => ({}), {}],
    ['tainted, none on', () => ({ connectorTainted: true }), { tainted: true, requested: false }],
    [
      'denylisted model',
      () => ({ bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }) }),
      { modelId: 'google/gemini-3.8-flash' },
    ],
  ] as const)(
    'add exactly the bytes the composer estimate counts: %s',
    async (_, over, predict) => {
      if ('requested' in predict) active = []
      const r = await run([answer], { messages: [SYSTEM, USER], ...over() })
      // As the reserve measures it: the system message's bytes in the JSON body.
      const bytes = (m: unknown) => new TextEncoder().encode(JSON.stringify(m)).length
      const added = bytes((r.bodies[0].input as unknown[])[0]) - bytes(SYSTEM)
      const predicted = composerGuardView({
        switches: getGuardSwitches(),
        requested: true,
        tainted: false,
        autoMode: false,
        modelId: ALLOWED,
        modelSupportsTools: true,
        verdict: 'missing',
        connectorToolsLoaded: true,
        webSearchEnabled: true,
        webToolsAdvertised: true,
        reconnectNeeded: false,
        privateNodeAvailable: false,
        ...predict,
      }).statusBytes
      expect(added).toBeGreaterThan(0)
      expect(added).toBe(predicted)
    },
  )

  it('make a system message when the turn has none', async () => {
    const r = await run([answer], { messages: [USER] })
    const input = r.bodies[0].input as Array<{ role: string; content: string }>
    expect(input[0].role).toBe('system')
    expect(input[0].content).toMatch(/^<connector_status>/)
    expect(input[1]).toEqual(USER)
  })

  it('say web search is off for good once the chat used connectors, chips gone or not', async () => {
    active = []
    const r = await run([answer], { connectorTainted: true, messages: [SYSTEM, USER] })
    expect(block(r.bodies[0])).toContain(
      "Web search is off because this conversation used the user's connectors.",
    )
  })

  it('say nothing about web search when the user has it off anyway', async () => {
    setWebSearchEnabled(false)
    active = []
    const r = await run([answer], { connectorTainted: true, messages: [SYSTEM, USER] })
    expect(system(r.bodies[0])).toBe(SYSTEM.content)
  })

  it('say the connectors are unavailable on a denylisted model', async () => {
    const r = await run([answer], {
      messages: [SYSTEM, USER],
      bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }),
    })
    expect(block(r.bodies[0])).toContain(
      "- Some of the user's connectors aren't available with this model. Another model can use them.",
    )
    expect(block(r.bodies[0])).not.toContain('Web search')
  })

  it('say the connectors are paused when no attested node can run them', async () => {
    setGuardSwitch('attestedOnly', true)
    connectorVerdictForNodeMock.mockReturnValue('not-attested')
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(block(r.bodies[0])).toContain(`- ${CONNECTOR_STATUS_LINES.privateNoNode}`)
  })

  it('say this node is the problem when another, attested node could run them', async () => {
    setGuardSwitch('attestedOnly', true)
    const { setCatalogSnapshot } = await import('../operators/dispatch-candidates.ts')
    const b = binding()
    // A second, attested passthrough node with a tool-capable model; the
    // attempt's own node isn't attested.
    setCatalogSnapshot([
      {
        operator: { id: b.operatorId, nodeId: 99n, baseUrl: 'https://private.example' },
        tee: { mode: 'dstack-tdx' },
        ephemeralRecipient: 'age1private',
        modelInfos: new Map([['m', { toolUse: true }]]),
      },
    ] as never)
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { nodeId: bigint }) =>
      t.nodeId === 99n ? 'attested-passthrough' : 'not-attested',
    )
    try {
      const r = await run([answer], { messages: [SYSTEM, USER] })
      expect(block(r.bodies[0])).toContain(`- ${CONNECTOR_STATUS_LINES.privateOtherNode}`)
      expect(block(r.bodies[0])).not.toContain(CONNECTOR_STATUS_LINES.privateNoNode)
    } finally {
      setCatalogSnapshot([])
    }
  })

  it('say one needs reconnecting when a connector on in the chat was left out for it', async () => {
    active = ['linear', 'folder']
    connectorViewMock.mockReturnValue(view({ folder: 'needs-reconnect' }))
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(block(r.bodies[0])).toContain(
      "- One of the user's connectors needs reconnecting. The user can reconnect it from the + menu or Settings → Connectors.",
    )
  })

  it('ignore a vendor that needs reconnecting but is not on in this chat', async () => {
    setWebSearchEnabled(false)
    connectorViewMock.mockReturnValue(view({ notion: 'needs-reconnect' }))
    const r = await run([answer], { messages: [SYSTEM, USER] })
    expect(block(r.bodies[0])).not.toContain(CONNECTOR_STATUS_LINES.reconnect)
  })

  it('are left off the summariser', async () => {
    const r = await run([answer], {
      connectorTainted: true,
      suppressTools: true,
      messages: [SYSTEM, USER],
    })
    expect(system(r.bodies[0])).toBe(SYSTEM.content)
  })

  // The block reaches whatever node serves the attempt. Naming a connector it
  // doesn't offer would tell that node which apps the user has connected.
  describe('never name a connector the attempt does not offer', () => {
    const VENDOR_TRACES: Record<ChatVendorId, string[]> = {
      linear: ['linear'],
      notion: ['notion'],
      drive: ['drive', 'google'],
      folder: ['folder', 'notes', 'local folder', 'obsidian-vault'],
    }
    const STATES: Array<[string, () => Partial<RunStreamOptions>]> = [
      [
        'model denied',
        () => ({ bindingOverride: binding({ modelId: 'google/gemini-3.8-flash' }) }),
      ],
      [
        'private with no node',
        () => {
          setGuardSwitch('attestedOnly', true)
          connectorVerdictForNodeMock.mockReturnValue('not-attested')
          return {}
        },
      ],
      [
        'needs reconnecting',
        () => {
          connectorViewMock.mockReturnValue(
            view({
              linear: 'needs-reconnect',
              notion: 'needs-reconnect',
              folder: 'needs-reconnect',
            }),
          )
          connectorToolsForTurnMock.mockResolvedValue([])
          return {}
        },
      ],
      ['tainted', () => ({ connectorTainted: true })],
    ]
    const VENDORS: ChatVendorId[] = ['linear', 'notion', 'folder']
    for (const [state, arrange] of STATES) {
      for (const vendor of VENDORS) {
        it(`${state}, with ${vendor} on`, async () => {
          active = [vendor]
          const over = arrange()
          const r = await run([answer], { messages: [SYSTEM, USER], ...over })
          const status = block(r.bodies[0]).toLowerCase()
          expect(status).not.toBe('')
          for (const trace of VENDOR_TRACES[vendor]) expect(status).not.toContain(trace)
          expect(status).not.toContain(`${vendor}__`)
        })
      }
    }

    // One vendor offered, the other left out for reconnecting: the offered one
    // is in tools[] anyway; the one left out appears nowhere.
    it('mixed: one offered, one left out', async () => {
      active = ['linear', 'folder']
      connectorViewMock.mockReturnValue(view({ folder: 'needs-reconnect' }))
      const r = await run([answer], { messages: [SYSTEM, USER] })
      const status = block(r.bodies[0]).toLowerCase()
      expect(status).toContain('needs reconnecting')
      for (const trace of [...VENDOR_TRACES.folder, ...VENDOR_TRACES.linear]) {
        expect(status).not.toContain(trace)
      }
    })
  })
})

// The user checkpoints (part 2), as the pipeline sees them: a tool whose
// approval answers for the user. The cards themselves are the connectors
// module's (chat-connectors.approvals.test.ts); this pins what reaches the
// wire, and that a turn left waiting pays for nothing more.
describe('approval checkpoints', () => {
  const DECLINED = 'The user declined this lookup.'
  function gated(approval: Partial<NonNullable<ClientTool['approval']>>) {
    const tool = connectorTool()
    tool.approval = { declinedOutput: DECLINED, ...approval }
    connectorToolsForTurnMock.mockResolvedValue([tool])
    return tool
  }
  const outputs = (b: Record<string, unknown>) =>
    (b.input as Array<{ type?: string; output?: string }>)
      .filter((i) => i.type === 'function_call_output')
      .map((i) => i.output)

  it('deny: the vendor is never called, the model is told, and the turn goes on', async () => {
    const tool = gated({ request: () => Promise.resolve('deny') })
    const decided: unknown[] = []
    const r = await run([call('linear__list_issues', 'call_1'), answer], {
      onConnectorCallDecided: (d) => decided.push(d.decision),
    })
    expect(tool.execute).not.toHaveBeenCalled()
    expect(r.bodies).toHaveLength(2)
    expect(outputs(r.bodies[1])[0]).toContain(DECLINED)
    expect(decided).toEqual(['denied'])
    expect(r.seated).toEqual([])
  })

  it('unanswered: the turn ends at the prompt, with no further round', async () => {
    const tool = gated({ request: () => Promise.resolve('expired') })
    const unanswered = vi.fn()
    const decided: unknown[] = []
    const r = await run([call('linear__list_issues', 'call_1'), answer], {
      onToolUnanswered: unanswered,
      onConnectorCallDecided: (d) => decided.push(d.decision),
    })
    expect(r.error).toBeNull()
    expect(createMock).toHaveBeenCalledTimes(1)
    expect(tool.execute).not.toHaveBeenCalled()
    expect(decided).toEqual(['expired'])
    // The lookup's own line says so; no footer notice as well.
    expect(unanswered).not.toHaveBeenCalled()
  })

  it('Stop during a prompt: no further round, and the turn ends as aborted', async () => {
    const controller = new AbortController()
    const tool = gated({
      request: () =>
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new DOMException('stopped', 'AbortError')),
          )
          queueMicrotask(() => controller.abort())
        }),
    })
    const r = await run([call('linear__list_issues', 'call_1'), answer], {
      signal: controller.signal,
    })
    expect(r.error).toBeNull()
    expect(createMock).toHaveBeenCalledTimes(1)
    expect(tool.execute).not.toHaveBeenCalled()
  })

  it('review sees exactly the function_call_output the next round carries', async () => {
    let seen: string | null = null
    gated({
      review: (_call, sent) => {
        seen = sent
        return Promise.resolve('send')
      },
    })
    const r = await run([call('linear__list_issues', 'call_1'), answer])
    expect(seen).not.toBeNull()
    expect(outputs(r.bodies[1])[0]).toBe(seen)
  })

  it('an unanswered review also ends the turn without a footer notice', async () => {
    gated({ review: () => Promise.resolve('expired') })
    const unanswered = vi.fn()
    await run([call('linear__list_issues', 'call_1'), answer], { onToolUnanswered: unanswered })
    expect(createMock).toHaveBeenCalledTimes(1)
    expect(unanswered).not.toHaveBeenCalled()
  })

  it('hands the connectors this turn’s chat, trust, message and attested standing', async () => {
    const seen: unknown[] = []
    gated({
      request: (_call, ctx) => {
        seen.push(ctx.messageId)
        return Promise.resolve('allow')
      },
    })
    const onTrustChat = vi.fn()
    await run([call('linear__list_issues', 'call_1'), answer], {
      assistantMessageId: 'a-1',
      trustedConnectors: ['linear'],
      onConnectorTrustChat: onTrustChat,
    })
    expect(seen).toEqual(['a-1'])
    const approvals = connectorToolsForTurnMock.mock.calls[0][1]
    expect(approvals).toMatchObject({
      conversationId: 'c1',
      chatTrusted: ['linear'],
      attested: null,
    })
    approvals.onTrustChat('linear')
    expect(onTrustChat).toHaveBeenCalledWith('linear')
  })

  // 1i follows where the content actually goes: the verdict for the recipient
  // sealed to, whatever the switch says (the switch only refuses).
  describe.each([false, true])('the attested destination, with the switch %s', (on) => {
    beforeEach(() => setGuardSwitch('attestedOnly', on))

    it('keeps it on a sealed-local node', async () => {
      connectorVerdictForNodeMock.mockReturnValue('sealed-local')
      await run([answer])
      expect(connectorToolsForTurnMock.mock.calls[0][1].attested).toEqual({ kind: 'sealed-local' })
    })

    it('names the upstream of a passthrough node, from the recipient sealed to', async () => {
      connectorVerdictForNodeMock.mockReturnValue('attested-passthrough')
      attestedUpstreamHostMock.mockReturnValue('api.x.ai')
      const b = getActiveOperatorBinding()!
      seatKey(b, 'age1catalog')
      await run([answer])
      expect(connectorToolsForTurnMock.mock.calls[0][1].attested).toEqual({
        kind: 'passthrough',
        upstreamHost: 'api.x.ai',
      })
      expect(attestedUpstreamHostMock).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          operatorId: b.operatorId,
          nodeId: b.nodeId,
          recipient: 'age1catalog',
        }),
      )
    })

    // No host to name: the card keeps the operator line.
    it('claims nothing for a passthrough verdict without a host', async () => {
      connectorVerdictForNodeMock.mockReturnValue('attested-passthrough')
      attestedUpstreamHostMock.mockReturnValue(null)
      await run([answer])
      expect(connectorToolsForTurnMock.mock.calls[0][1].attested).toBeNull()
    })
  })

  it('claims nothing on a node that isn’t attested, with the switch off', async () => {
    for (const verdict of ['not-attested', 'missing'] as const) {
      connectorToolsForTurnMock.mockClear()
      connectorVerdictForNodeMock.mockReturnValue(verdict)
      attestedUpstreamHostMock.mockReturnValue('api.x.ai')
      await run([answer])
      expect(connectorToolsForTurnMock.mock.calls[0][1].attested).toBeNull()
    }
  })

  it('a decision is recorded on the call’s own seat', async () => {
    let n = 0
    gated({ request: () => Promise.resolve(n++ === 0 ? 'allow' : 'deny') })
    const decided: unknown[] = []
    const t = (await connectorToolsForTurnMock())[0] as ClientTool
    t.maxCalls = 4
    connectorToolsForTurnMock.mockResolvedValue([t])
    await run(
      [
        call('linear__list_issues', 'call_1', 'fc_synthetic_0'),
        call('linear__list_issues', 'call_2', 'fc_synthetic_0'),
        answer,
      ],
      { onConnectorCallDecided: (d) => decided.push(d) },
    )
    expect(decided).toEqual([
      { seatId: 'fc_synthetic_0:call_2', name: 'linear__list_issues', decision: 'denied' },
    ])
  })

  it("don't send: the result is replaced by the declined text", async () => {
    gated({ review: () => Promise.resolve('dont-send') })
    const r = await run([call('linear__list_issues', 'call_1'), answer])
    expect(outputs(r.bodies[1])[0]).not.toContain('ENG-1')
    expect(outputs(r.bodies[1])[0]).toContain(DECLINED)
  })

  // A prompt can outlast the node's key, or see Private connectors turned on.
  // Before the next round reserves, the seal gate judges the key it would be
  // sealed to: the catalog's, which a rotation during the pause moves on.
  describe('resuming after a prompt', () => {
    // A request that answers once the node's catalog key has rotated to key.
    const rotatingTo = (key: string) => () => {
      seatKey(binding(), key)
      return Promise.resolve('allow' as const)
    }

    it('with the gate down, resumes on the same node and judges nothing', async () => {
      seatKey(binding(), 'age1old')
      gated({ request: rotatingTo('age1fresh') })
      const r = await run([call('linear__list_issues', 'call_1'), answer])
      expect(r.bodies).toHaveLength(2)
      expect(r.pins).toEqual([pinOf(binding()), pinOf(binding())])
      expect(waitForConnectorVerdictMock).not.toHaveBeenCalled()
    })

    // The gate judges the NEW key. One with no
    // verdict yet, or a judgement against it, refuses the continuation, which
    // carries connector content; posture rev 3 lets a passthrough key carry it.
    it.each([
      ['missing', false],
      ['not-attested', false],
      ['attested-passthrough', true],
      ['sealed-local', true],
    ] as const)(
      'Private connectors on, key rotated to one judged %s: continues = %s',
      async (rotated, continues) => {
        setGuardSwitch('attestedOnly', true)
        seatKey(binding(), 'age1old')
        connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
          t.recipient === 'age1old' ? 'sealed-local' : rotated,
        )
        const tool = gated({ request: rotatingTo('age1fresh') })
        const unanswered = vi.fn()
        const r = await run([call('linear__list_issues', 'call_1'), answer], {
          onToolUnanswered: unanswered,
        })
        expect(tool.execute).toHaveBeenCalledTimes(1)
        expect(r.error).toBeNull()
        expect(waitForConnectorVerdictMock).toHaveBeenLastCalledWith(
          expect.any(Function),
          expect.objectContaining({ recipient: 'age1fresh' }),
          CONNECTOR_VERDICT_WAIT_MS,
          expect.any(AbortSignal),
        )
        if (continues) {
          expect(unanswered).not.toHaveBeenCalled()
          expect(r.bodies).toHaveLength(2)
        } else {
          expect(createMock).toHaveBeenCalledTimes(1)
          expect(unanswered).toHaveBeenCalledWith('connector-resume-refused')
        }
      },
    )

    // Addition 1's other half: the card follows the verdict whatever the
    // switch, so a card that said "through an attested node" holds the rest of
    // the attempt to it, with the switch off too.
    describe('with the switch off, after a review card claimed an attested destination', () => {
      function reviewedOnGrok(verdictForFresh: 'missing' | 'attested-passthrough') {
        seatKey(binding(), 'age1old')
        connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
          t.recipient === 'age1old' ? 'attested-passthrough' : verdictForFresh,
        )
        attestedUpstreamHostMock.mockReturnValue('api.x.ai')
        return gated({
          request: () => {
            // The card the connectors module would show, and its signal.
            const approvals = connectorToolsForTurnMock.mock.calls[0][1]
            expect(approvals.attested).toEqual({ kind: 'passthrough', upstreamHost: 'api.x.ai' })
            approvals.onAttestedReview()
            return rotatingTo('age1fresh')()
          },
        })
      }

      it('refuses a rotated key with no verdict yet: nothing more is sent', async () => {
        const tool = reviewedOnGrok('missing')
        const unanswered = vi.fn()
        await run([call('linear__list_issues', 'call_1'), answer], { onToolUnanswered: unanswered })
        expect(tool.execute).toHaveBeenCalledTimes(1)
        expect(createMock).toHaveBeenCalledTimes(1)
        expect(unanswered).toHaveBeenCalledWith('connector-resume-refused')
      })

      it('continues on a rotated key that still qualifies', async () => {
        reviewedOnGrok('attested-passthrough')
        const unanswered = vi.fn()
        const r = await run([call('linear__list_issues', 'call_1'), answer], {
          onToolUnanswered: unanswered,
        })
        expect(unanswered).not.toHaveBeenCalled()
        expect(r.bodies).toHaveLength(2)
      })

      // No card, no claim: the switch-off turn continues as before.
      it('continues on the rotated key when no card made the claim', async () => {
        seatKey(binding(), 'age1old')
        connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
          t.recipient === 'age1old' ? 'attested-passthrough' : 'missing',
        )
        attestedUpstreamHostMock.mockReturnValue('api.x.ai')
        gated({ request: rotatingTo('age1fresh') })
        const unanswered = vi.fn()
        const r = await run([call('linear__list_issues', 'call_1'), answer], {
          onToolUnanswered: unanswered,
        })
        expect(unanswered).not.toHaveBeenCalled()
        expect(r.bodies).toHaveLength(2)
      })
    })

    it('Private connectors switched on during the pause: the unverified node is refused too', async () => {
      seatKey(binding(), 'age1old')
      const tool = gated({
        request: () => {
          setGuardSwitch('attestedOnly', true)
          return Promise.resolve('allow')
        },
      })
      const unanswered = vi.fn()
      await run([call('linear__list_issues', 'call_1'), answer], { onToolUnanswered: unanswered })
      expect(tool.execute).toHaveBeenCalledTimes(1)
      expect(createMock).toHaveBeenCalledTimes(1)
      expect(unanswered).toHaveBeenCalledWith('connector-resume-refused')
    })

    it('judges the node the turn is pinned to, not whatever is active', async () => {
      setGuardSwitch('attestedOnly', true)
      const pinned = binding({ nodeId: 7n })
      setCatalogSnapshot([
        {
          operator: { id: pinned.operatorId, nodeId: 7n, baseUrl: 'https://pinned.example' },
          ephemeralRecipient: 'age1pinned',
          ephemeralExpiry: keyExpiry(),
          modelInfos: new Map(),
        },
      ] as never)
      connectorVerdictForNodeMock.mockImplementation((_rows, t: { nodeId: bigint }) =>
        t.nodeId === 7n ? 'sealed-local' : 'missing',
      )
      gated({ request: () => Promise.resolve('allow') })
      const r = await run([call('linear__list_issues', 'call_1'), answer], {
        bindingOverride: pinned,
      })
      expect(r.bodies).toHaveLength(2)
      expect(waitForConnectorVerdictMock).toHaveBeenLastCalledWith(
        expect.any(Function),
        expect.objectContaining({ nodeId: 7n, recipient: 'age1pinned' }),
        CONNECTOR_VERDICT_WAIT_MS,
        expect.any(AbortSignal),
      )
    })
  })
})

// requireTee is read per round from both the attempt's own binding and the
// active selection, so neither can lower what the other asks for.
describe('the attested-node requirement each round hands the SDK', () => {
  it('keeps a failover candidate’s own requirement when the selection has none', async () => {
    const r = await run([answer], { bindingOverride: binding({ nodeId: 7n, requireTee: true }) })
    expect(r.tees).toEqual([true])
  })

  it('takes up a requirement the selection gains during the turn', async () => {
    const r = await run(
      [
        async () => {
          setActiveOperatorBinding(binding({ requireTee: true }))
          return call('linear__list_issues', 'call_1')
        },
        answer,
      ],
      { bindingOverride: binding({ nodeId: 7n, requireTee: false }) },
    )
    expect(r.tees).toEqual([false, true])
  })
})

// The SDK asks the gate before every seal: about each candidate, and about a
// key its ephemeral self-heal re-probed, which the turn's own checks never saw.
describe('the seal gate each round hands the SDK', () => {
  it('refuses a key without a qualifying verdict while connector content rides under the switch', async () => {
    setGuardSwitch('attestedOnly', true)
    seatKey(binding(), 'age1good')
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1good' ? 'sealed-local' : 'missing',
    )
    const r = await run([answer])
    const gate = r.gates[0]!
    expect(await gate(sdkNode(binding(), 'age1good'))).toBe(true)
    expect(await gate(sdkNode(binding(), 'age1reprobed'))).toBe(false)
  })

  it('admits any key while no connector content rides', async () => {
    connectorVerdictForNodeMock.mockReturnValue('not-attested')
    const off = await run([answer])
    expect(await off.gates[0]!(sdkNode(binding(), 'age1any'))).toBe(true)

    setGuardSwitch('attestedOnly', true)
    active = []
    const none = await run([answer])
    expect(await none.gates[0]!(sdkNode(binding(), 'age1any'))).toBe(true)
  })

  it('holds every later key to an attested claim a review card made, switch off', async () => {
    seatKey(binding(), 'age1old')
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1old' ? 'attested-passthrough' : 'missing',
    )
    attestedUpstreamHostMock.mockReturnValue('api.x.ai')
    const tool = connectorTool()
    tool.approval = {
      declinedOutput: 'no',
      request: () => {
        connectorToolsForTurnMock.mock.calls[0][1].onAttestedReview()
        return Promise.resolve('allow')
      },
    }
    connectorToolsForTurnMock.mockResolvedValue([tool])
    const r = await run([call('linear__list_issues', 'call_1'), answer])
    expect(r.gates).toHaveLength(2)
    expect(await r.gates[1]!(sdkNode(binding(), 'age1old'))).toBe(true)
    expect(await r.gates[1]!(sdkNode(binding(), 'age1reprobed'))).toBe(false)
  })

  // A conversation that already carries connector content, with none on now.
  it('stays up for a tainted conversation with no connector offered', async () => {
    setGuardSwitch('attestedOnly', true)
    active = []
    seatKey(binding(), 'age1good')
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1good' ? 'sealed-local' : 'missing',
    )
    const r = await run([answer], { connectorTainted: true })
    expect(r.error).toBeNull()
    expect(await r.gates[0]!(sdkNode(binding(), 'age1good'))).toBe(true)
    expect(await r.gates[0]!(sdkNode(binding(), 'age1reprobed'))).toBe(false)
  })

  // The registry doesn't publish a re-check, so the SDK hands the gate its own
  // copy of the node: no key after a missed cycle, or the key the re-check
  // judged with a verdict that couldn't check it.
  it('takes the turn’s re-check at the seal, for its node and key only', async () => {
    setGuardSwitch('attestedOnly', true)
    seatKey(binding(), '')
    connectorVerdictForNodeMock.mockReturnValue('missing')
    recheckConnectorVerdictMock.mockResolvedValue({
      verdict: 'sealed-local',
      row: { operator: { id: 0n } },
      recipient: 'age1fresh',
    })
    const r = await run([answer], { connectorTainted: true })
    expect(r.error).toBeNull()
    const gate = r.gates[0]!
    // No key: the SDK's heal brings one and asks again.
    expect(await gate({ id: Number(binding().operatorId), nodeId: Number(binding().nodeId) })).toBe(
      true,
    )
    expect(await gate(sdkNode(binding(), 'age1fresh'))).toBe(true)
    expect(await gate(sdkNode(binding(), 'age1other'))).toBe(false)
    expect(await gate({ ...sdkNode(binding(), 'age1fresh'), nodeId: 99 })).toBe(false)
    // Node ids are per operator: another operator's node 1 is another node.
    expect(
      await gate({ ...sdkNode(binding(), 'age1fresh'), id: Number(binding().operatorId) + 1 }),
    ).toBe(false)
  })

  // The SDK reports a pinned round whose only node the gate refused as
  // no_tee_capacity; the turn says why instead.
  it.each([
    ['not-attested', 'connector_attested_required', SEAL_REFUSED_COPY],
    ['missing', 'connector_attestation_pending', SEAL_PENDING_COPY],
  ] as const)('words a %s refusal at the seal as the connector refusal', async (v, code, copy) => {
    setGuardSwitch('attestedOnly', true)
    seatKey(binding(), 'age1good')
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1good' ? 'sealed-local' : v,
    )
    const r = await run([
      async (request) => {
        expect(await request.admitNode!(sdkNode(binding(), 'age1reprobed'))).toBe(false)
        throw noTee
      },
    ])
    expect(r.error).toBeInstanceOf(ZsServerError)
    expect((r.error as ZsServerError).code).toBe(code)
    expect((r.error as ZsServerError).message).toBe(copy)
  })

  // Without a gate refusal, no_tee_capacity is the SDK's own word.
  it('leaves an SDK no_tee_capacity alone when the gate refused nothing', async () => {
    setGuardSwitch('attestedOnly', true)
    connectorVerdictForNodeMock.mockReturnValue('sealed-local')
    const r = await run([
      async () => {
        throw noTee
      },
    ])
    expect(r.error).toBeInstanceOf(ZsServerError)
    expect((r.error as ZsServerError).code).not.toMatch(/^connector_/)
  })

  // A refusal belongs to the round that made it: the SDK re-probed past it.
  it('forgets a refusal from an earlier round', async () => {
    setGuardSwitch('attestedOnly', true)
    seatKey(binding(), 'age1good')
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1good' ? 'sealed-local' : 'not-attested',
    )
    const r = await run([
      async (request) => {
        expect(await request.admitNode!(sdkNode(binding(), 'age1stale'))).toBe(false)
        expect(await request.admitNode!(sdkNode(binding(), 'age1good'))).toBe(true)
        return call('linear__list_issues', 'call_1')
      },
      async () => {
        throw noTee
      },
    ])
    expect(r.error).toBeInstanceOf(ZsServerError)
    expect((r.error as ZsServerError).code).not.toMatch(/^connector_/)
  })

  // Only the SDK's no-candidate answer can be the gate's; any other failure
  // after a refusal is its own.
  it('leaves another SDK error alone after a refusal', async () => {
    setGuardSwitch('attestedOnly', true)
    seatKey(binding(), 'age1good')
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1good' ? 'sealed-local' : 'not-attested',
    )
    const r = await run([
      async (request) => {
        await request.admitNode!(sdkNode(binding(), 'age1stale'))
        throw new ZsError({ kind: 'busy', code: 'operators_busy', message: 'busy' })
      },
    ])
    expect(r.error).toBeInstanceOf(ZsServerError)
    expect((r.error as ZsServerError).code).not.toMatch(/^connector_/)
  })

  // Two nodes under one operator: the gate and the first round judge the key
  // of the node the turn is pinned to, not the operator's first-listed one.
  it('judges the pinned node’s key, not a sibling node’s', async () => {
    setGuardSwitch('attestedOnly', true)
    const b = binding()
    setCatalogSnapshot([
      {
        operator: { id: b.operatorId, nodeId: b.nodeId + 1n, baseUrl: 'https://sib.example' },
        ephemeralRecipient: 'age1sibling',
        modelInfos: new Map(),
      },
      {
        operator: { id: b.operatorId, nodeId: b.nodeId, baseUrl: 'https://node.example' },
        ephemeralRecipient: 'age1pinned',
        modelInfos: new Map(),
      },
    ] as never)
    connectorVerdictForNodeMock.mockImplementation((_rows, t: { recipient: string }) =>
      t.recipient === 'age1sibling' ? 'sealed-local' : 'not-attested',
    )
    const r = await run([answer], { connectorTainted: true })
    expect((r.error as ZsServerError).code).toBe('connector_attested_required')
    expect(connectorVerdictForNodeMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ nodeId: b.nodeId, recipient: 'age1pinned' }),
    )
  })

  it('is not handed over in a build without connectors', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    const r = await run([answer])
    expect(r.gates).toEqual([undefined])
  })
})
