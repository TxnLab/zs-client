import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveOperatorBinding } from '../operators/active-binding'
import { DEFAULT_MAX_OUTPUT_TOKENS } from './config'

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { runZsStream } from './pipeline'

function bindWithMaxOutputTokens(
  maxOutputTokens: number | null,
  contextWindow: number | null = null,
): void {
  setActiveOperatorBinding({
    operatorId: 1n,
    modelId: 'test-model',
    nodeId: 0n,
    baseUrl: 'http://test.invalid',
    contextWindow,
    maxOutputTokens,
    outputModalities: [],
    inputModalities: [],
  })
}

describe('runZsStream wire-level max_output_tokens', () => {
  beforeEach(() => {
    createMock.mockReset()
    // Reject so the run terminates before any real SSE processing. We only
    // care about the body the node was sent.
    createMock.mockRejectedValue(new Error('stop after options captured'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function runOnce() {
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
      })
    })
  }

  it('forwards the in-code DEFAULT_MAX_OUTPUT_TOKENS when the operator probe did not declare one', async () => {
    bindWithMaxOutputTokens(null)
    await runOnce()
    expect(createMock).toHaveBeenCalledTimes(1)
    const [body] = createMock.mock.calls[0]
    // Read the constant rather than a literal: it must track
    // selection.DefaultMaxOutputCeiling, so pinning a number here would just
    // fail the next time the two are aligned.
    expect(body.max_output_tokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS)
  })

  it('forwards the operator-probe-declared value when one is set on the binding', async () => {
    bindWithMaxOutputTokens(512)
    await runOnce()
    const [body] = createMock.mock.calls[0]
    expect(body.max_output_tokens).toBe(512)
  })

  // Bench reproduce for the small-window-operator regression:
  // when the
  // probe declares `contextWindow` but not `max_output_tokens`, the wire
  // `max_output_tokens` must derive proportionately from the window — the
  // composer-side gate and this wire field both read `deriveMaxOutputTokens`,
  // so they always agree.
  it('forwards a contextWindow-proportionate value when the probe declared only contextWindow', async () => {
    bindWithMaxOutputTokens(null, 2048)
    await runOnce()
    const [body] = createMock.mock.calls[0]
    // 2048 / 4 = 512
    expect(body.max_output_tokens).toBe(512)
  })
})
