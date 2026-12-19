import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveOperatorBinding } from '../operators/active-binding'

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { runZsStream } from './pipeline'

function bind(): void {
  setActiveOperatorBinding({
    operatorId: 1n,
    modelId: 'test-model',
    nodeId: 0n,
    baseUrl: 'http://test.invalid',
    contextWindow: null,
    maxOutputTokens: null,
    outputModalities: [],
    inputModalities: [],
  })
}

describe('runZsStream wire-level sampling params', () => {
  beforeEach(() => {
    createMock.mockReset()
    createMock.mockRejectedValue(new Error('stop after options captured'))
    bind()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function runOnce(opts: { temperature?: number | null; topP?: number | null }) {
    const controller = new AbortController()
    await new Promise<void>((resolve) => {
      runZsStream({
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
        temperature: opts.temperature,
        topP: opts.topP,
        onItemOpened: () => {},
        onTextDelta: () => {},
        onReasoningDelta: () => {},
        onToolCallDelta: () => {},
        onItemClosed: () => {},
        onDone: () => resolve(),
        onError: () => resolve(),
      })
    })
    return createMock.mock.calls[0][0]
  }

  it('includes temperature and top_p when set', async () => {
    const body = await runOnce({ temperature: 0.7, topP: 0.5 })
    expect(body.temperature).toBe(0.7)
    expect(body.top_p).toBe(0.5)
  })

  it('sends an explicit 0 (not omitted) — 0 is a valid sampling value', async () => {
    const body = await runOnce({ temperature: 0, topP: 0 })
    expect(body.temperature).toBe(0)
    expect(body.top_p).toBe(0)
  })

  it('omits both when null', async () => {
    const body = await runOnce({ temperature: null, topP: null })
    expect('temperature' in body).toBe(false)
    expect('top_p' in body).toBe(false)
  })

  it('omits both when undefined (caller did not pass them)', async () => {
    const body = await runOnce({})
    expect('temperature' in body).toBe(false)
    expect('top_p' in body).toBe(false)
  })

  it('includes only the one that is set', async () => {
    const body = await runOnce({ temperature: 1.2, topP: null })
    expect(body.temperature).toBe(1.2)
    expect('top_p' in body).toBe(false)
  })
})
