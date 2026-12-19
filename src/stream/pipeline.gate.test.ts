import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveOperatorBinding } from '../operators/active-binding'
import { StreamEndpointConfigUnavailableError } from './config'

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}))

vi.mock('./zs-client.ts', async () =>
  (await import('../test/zs-stream.ts')).zsClientModule((body, o) => createMock(body, o)),
)

import { ContextWindowExceededError, runZsStream } from './pipeline'

describe('runZsStream pre-flight gate', () => {
  beforeEach(() => {
    // Bind a probe-derived `maxOutputTokens` of 100 so the gate
    // arithmetic stays in the same regime as before the env knob was
    // retired (gate trips at projected + 100 ≥ contextWindow).
    setActiveOperatorBinding({
      operatorId: 1n,
      modelId: 'test-model',
      nodeId: 0n,
      baseUrl: 'http://test.invalid',
      contextWindow: null,
      maxOutputTokens: 100,
      outputModalities: [],
      inputModalities: [],
    })
    createMock.mockReset()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('throws ContextWindowExceededError and does not call the SDK when gated', async () => {
    const controller = new AbortController()
    let err: unknown = undefined
    const doneSpy = vi.fn()
    const charSpy = vi.fn()

    await new Promise<void>((resolve) => {
      runZsStream({
        // 396 chars → 100 projected tokens → 100 + 100 ≥ 200 → gate fires.
        messages: [{ role: 'user', content: 'x'.repeat(396) }],
        contextWindow: 200,
        signal: controller.signal,
        onItemOpened: () => {},
        onTextDelta: charSpy,
        onReasoningDelta: () => {},
        onToolCallDelta: () => {},
        onItemClosed: () => {},
        onDone: () => {
          doneSpy()
          resolve()
        },
        onError: (e) => {
          err = e
          resolve()
        },
      })
    })

    expect(err).toBeInstanceOf(ContextWindowExceededError)
    expect(createMock).not.toHaveBeenCalled()
    expect(charSpy).not.toHaveBeenCalled()
    expect(doneSpy).not.toHaveBeenCalled()
  })

  it('proceeds to stream through the SDK when the projection is under the window', async () => {
    // Not exercising the full stream — just verifying the gate does not fire.
    createMock.mockRejectedValueOnce(new Error('stop here'))
    const controller = new AbortController()

    await new Promise<void>((resolve) => {
      runZsStream({
        messages: [{ role: 'user', content: 'hi' }],
        contextWindow: 200,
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

    expect(createMock).toHaveBeenCalledTimes(1)
  })

  it('routes a getStreamEndpointConfig throw (no active binding) to onError, not an unhandled rejection', async () => {
    // Regression: getStreamEndpointConfig used to run OUTSIDE runZsStream's
    // try, so a throw there escaped the detached async IIFE as an unhandled
    // promise rejection — onError never fired and the composer hung on
    // "Waiting for the operator's response…". With no binding it throws
    // StreamEndpointConfigUnavailableError, which must surface through onError.
    // Pre-fix this test times out (the promise never resolves).
    setActiveOperatorBinding(null)
    const controller = new AbortController()
    let err: unknown = undefined

    await new Promise<void>((resolve) => {
      runZsStream({
        // No contextWindow → the pre-flight gate is skipped, so
        // getStreamEndpointConfig is the first thing that can throw.
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
        onItemOpened: () => {},
        onTextDelta: () => {},
        onReasoningDelta: () => {},
        onToolCallDelta: () => {},
        onItemClosed: () => {},
        onDone: () => resolve(),
        onError: (e) => {
          err = e
          resolve()
        },
      })
    })

    expect(err).toBeInstanceOf(StreamEndpointConfigUnavailableError)
    // Threw before reaching the SDK stream.
    expect(createMock).not.toHaveBeenCalled()
  })

  it('skips the gate entirely when contextWindow is null (probe unresolved)', async () => {
    // No contextWindow option: gate should not fire even on prompts that
    // would have tripped it. The proxy/operator stays authoritative.
    createMock.mockRejectedValueOnce(new Error('stop here'))
    const controller = new AbortController()

    await new Promise<void>((resolve) => {
      runZsStream({
        messages: [{ role: 'user', content: 'x'.repeat(10_000) }],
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

    expect(createMock).toHaveBeenCalledTimes(1)
  })
})
