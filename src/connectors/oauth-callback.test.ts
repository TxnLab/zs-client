import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  acceptCallback,
  callbackMessage,
  isTrustedPostMessage,
  OAuthCallbackTimeoutError,
  waitForOAuthCallback,
} from './oauth-callback.ts'

const STATE = 'expected-state-value'

describe('acceptCallback', () => {
  it('accepts a well-formed message answering this flow', () => {
    const params = acceptCallback(
      callbackMessage(`?code=abc&state=${STATE}&iss=https%3A%2F%2Fas`),
      STATE,
    )
    expect(params?.get('code')).toBe('abc')
    expect(params?.get('iss')).toBe('https://as')
  })

  it('passes an error response through for the caller to report', () => {
    expect(
      acceptCallback(callbackMessage(`?error=access_denied&state=${STATE}`), STATE)?.get('error'),
    ).toBe('access_denied')
  })

  it.each([
    ['wrong state', callbackMessage('?code=abc&state=someone-elses')],
    ['missing state', callbackMessage('?code=abc')],
    ['wrong type', { type: 'other', query: `?code=abc&state=${STATE}` }],
    ['non-string query', { type: 'zs-connectors-oauth-callback', query: 42 }],
    ['not an object', 'code=abc'],
    ['null', null],
  ])('ignores %s', (_label, data) => {
    expect(acceptCallback(data, STATE)).toBeNull()
  })

  it('never matches an empty expected state', () => {
    expect(acceptCallback(callbackMessage('?code=abc&state='), '')).toBeNull()
  })
})

describe('isTrustedPostMessage', () => {
  const popup = {} as Window
  it('requires both our origin and the popup we opened', () => {
    expect(
      isTrustedPostMessage(
        { origin: 'https://app.example', source: popup },
        'https://app.example',
        popup,
      ),
    ).toBe(true)
    expect(
      isTrustedPostMessage(
        { origin: 'https://evil.example', source: popup },
        'https://app.example',
        popup,
      ),
    ).toBe(false)
    expect(
      isTrustedPostMessage(
        { origin: 'https://app.example', source: {} as Window },
        'https://app.example',
        popup,
      ),
    ).toBe(false)
  })
})

describe('waitForOAuthCallback', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves on a same-origin postMessage from the popup', async () => {
    const popup = {} as Window
    const wait = waitForOAuthCallback({ popup, state: STATE, signal: new AbortController().signal })
    window.dispatchEvent(
      new MessageEvent('message', {
        data: callbackMessage(`?code=abc&state=${STATE}`),
        origin: window.location.origin,
        source: popup as unknown as MessageEventSource,
      }),
    )
    const { params, channel } = await wait
    expect(channel).toBe('postMessage')
    expect(params.get('code')).toBe('abc')
  })

  it('ignores a forged-origin message, then accepts the broadcast', async () => {
    const popup = {} as Window
    const wait = waitForOAuthCallback({ popup, state: STATE, signal: new AbortController().signal })
    window.dispatchEvent(
      new MessageEvent('message', {
        data: callbackMessage(`?code=forged&state=${STATE}`),
        origin: 'https://evil.example',
        source: popup as unknown as MessageEventSource,
      }),
    )
    const sender = new BroadcastChannel('zs-connectors-oauth')
    sender.postMessage(callbackMessage(`?code=real&state=${STATE}`))
    sender.close()
    const { params, channel } = await wait
    expect(channel).toBe('broadcast')
    expect(params.get('code')).toBe('real')
  })

  it('rejects on abort', async () => {
    const controller = new AbortController()
    const wait = waitForOAuthCallback({
      popup: {} as Window,
      state: STATE,
      signal: controller.signal,
    })
    controller.abort(new Error('cancelled by user'))
    await expect(wait).rejects.toThrow('cancelled by user')
  })

  it('rejects on timeout', async () => {
    vi.useFakeTimers()
    const wait = waitForOAuthCallback({
      popup: {} as Window,
      state: STATE,
      signal: new AbortController().signal,
      timeoutMs: 1000,
    })
    const assertion = expect(wait).rejects.toBeInstanceOf(OAuthCallbackTimeoutError)
    vi.advanceTimersByTime(1001)
    await assertion
  })
})
