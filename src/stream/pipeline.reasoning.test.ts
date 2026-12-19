import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createMock, nodeBuiltinToolsMock, nodeModelInfoMock, getReasoningEffortMock } = vi.hoisted(
  () => ({
    createMock: vi.fn(),
    nodeBuiltinToolsMock: vi.fn(),
    nodeModelInfoMock: vi.fn(),
    getReasoningEffortMock: vi.fn(),
  }),
)

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

vi.mock('../operators/catalog-snapshot.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../operators/catalog-snapshot.ts')>()),
  nodeBuiltinTools: nodeBuiltinToolsMock,
  // Image-tool factor + reasoning capability lookup.
  nodeModelInfo: nodeModelInfoMock,
}))

vi.mock('./reasoning-effort.ts', () => ({
  getReasoningEffort: getReasoningEffortMock,
}))

import { runZsStream } from './pipeline'

describe('runZsStream wire-level reasoning.summary', () => {
  beforeEach(() => {
    createMock.mockReset()
    nodeBuiltinToolsMock.mockReset()
    nodeModelInfoMock.mockReset()
    getReasoningEffortMock.mockReset()
    nodeBuiltinToolsMock.mockReturnValue([])
    // Default: no reasoning capability and no user-selected effort — the
    // baseline the existing summary/suppress cases assert against.
    nodeModelInfoMock.mockReturnValue(null)
    getReasoningEffortMock.mockReturnValue(null)
    createMock.mockRejectedValue(new Error('stop after options captured'))
  })

  async function runOnce(overrides: Partial<Parameters<typeof runZsStream>[0]> = {}) {
    const controller = new AbortController()
    await new Promise<void>((resolve) => {
      runZsStream({
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
        onItemOpened: () => {},
        onTextDelta: () => {},
        onReasoningDelta: () => {},
        onToolCallDelta: () => {},
        onItemClosed: () => {},
        onDone: () => resolve(),
        onError: () => resolve(),
        ...overrides,
      })
    })
  }

  it("forwards reasoning: { summary: 'auto' } on every request", async () => {
    // `'auto'` is unconditional — there is no opt-out. An `'off'`
    // escape hatch silently disables
    // the reasoning UX with no indicator, and no operator-coverage
    // signal ever justified it. If a backend chokes on the field, the
    // fix is per-operator detection via /v1/zs/details.
    await runOnce()
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body.reasoning).toEqual({ summary: 'auto' })
  })

  it('omits reasoning entirely when suppressReasoning is true (summariser-input path)', async () => {
    // The chat-call request shape was once forwarded verbatim to the
    // summariser.
    // The summariser turn has no UI consumer for the reasoning
    // summary; spending tokens on it is waste, and the field
    // interacts badly with thinking-mode models.
    await runOnce({ suppressReasoning: true })
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body).not.toHaveProperty('reasoning')
  })

  it('omits tools entirely (and skips the catalog read) when suppressTools is true (summariser-input path)', async () => {
    // Qwen-class
    // chat templates wrap a `<tool_call>` envelope around the rollup
    // prose even when no tool is needed, breaking the parser. A
    // summarisation request has no business advertising tools to
    // begin with.
    nodeBuiltinToolsMock.mockReturnValue([
      { type: 'zs_web_search', name: 'web', description: '', parameters: {} },
    ])
    await runOnce({ suppressTools: true })
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body).not.toHaveProperty('tools')
    expect(nodeBuiltinToolsMock).not.toHaveBeenCalled()
  })

  it('sends reasoning.effort when the user picked one the model advertises', async () => {
    getReasoningEffortMock.mockReturnValue('high')
    nodeModelInfoMock.mockReturnValue({
      reasoning: { supported: true, allowedEfforts: ['low', 'medium', 'high'] },
    })
    await runOnce()
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body.reasoning).toEqual({ summary: 'auto', effort: 'high' })
  })

  it('omits effort when the model does not advertise the stored value', async () => {
    // A value carried over from a different model whose taxonomy this model
    // doesn't share must NOT be sent — a strict upstream would reject it.
    getReasoningEffortMock.mockReturnValue('high')
    nodeModelInfoMock.mockReturnValue({
      reasoning: { supported: true, allowedEfforts: ['low', 'medium'] },
    })
    await runOnce()
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body.reasoning).toEqual({ summary: 'auto' })
  })

  it('omits effort when unset (Auto) even on a reasoning model', async () => {
    getReasoningEffortMock.mockReturnValue(null)
    nodeModelInfoMock.mockReturnValue({
      reasoning: { supported: true, allowedEfforts: ['low', 'medium', 'high'] },
    })
    await runOnce()
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body.reasoning).toEqual({ summary: 'auto' })
  })

  it('never reads the effort store on the suppressReasoning (summariser) path', async () => {
    getReasoningEffortMock.mockReturnValue('high')
    await runOnce({ suppressReasoning: true })
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    expect(body).not.toHaveProperty('reasoning')
    expect(getReasoningEffortMock).not.toHaveBeenCalled()
  })
})
