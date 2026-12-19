import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DRIVE_FILE_SCOPE,
  requestToken,
  resetTokenRequests,
  revokeToken,
  TokenError,
} from './gis.ts'
import type { GoogleOAuth2, GoogleTokenResponse } from './google-loader.ts'

const NOW = 1_800_000_000_000

function fakeOAuth2(opts: { scopes?: boolean } = {}) {
  let callback: (r: GoogleTokenResponse) => void = () => {}
  let errorCallback: (e: { type?: string }) => void = () => {}
  const requestAccessToken = vi.fn()
  const initTokenClient = vi.fn((config: Parameters<GoogleOAuth2['initTokenClient']>[0]) => {
    callback = config.callback
    errorCallback = config.error_callback ?? (() => {})
    return { requestAccessToken }
  })
  const oauth2: GoogleOAuth2 = {
    initTokenClient,
    hasGrantedAllScopes: vi.fn(() => opts.scopes ?? true),
    revoke: vi.fn((_t: string, done?: () => void) => done?.()),
  }
  return {
    oauth2,
    initTokenClient,
    requestAccessToken,
    answer: (r: GoogleTokenResponse) => callback(r),
    fail: (type: string) => errorCallback({ type }),
  }
}

const ask = (oauth2: GoogleOAuth2, prompt: '' | 'select_account' = '') =>
  requestToken({ oauth2, clientId: 'client', prompt, now: () => NOW, timeoutMs: 1_000 })

afterEach(() => {
  resetTokenRequests()
  vi.useRealTimers()
})

describe('a Drive token from GIS', () => {
  it('opens the popup synchronously, for drive.file only', () => {
    const g = fakeOAuth2()
    void ask(g.oauth2, 'select_account')
    expect(g.requestAccessToken).toHaveBeenCalledWith({ prompt: 'select_account' })
    expect(g.initTokenClient.mock.calls[0][0]).toMatchObject({
      client_id: 'client',
      scope: DRIVE_FILE_SCOPE,
      include_granted_scopes: false,
    })
  })

  it('resolves the token and its expiry from expires_in', async () => {
    const g = fakeOAuth2()
    const p = ask(g.oauth2)
    g.answer({ access_token: 'ya29', expires_in: '3599' })
    expect(await p).toEqual({ accessToken: 'ya29', expiresAt: NOW + 3_599_000 })
  })

  const failures: Array<[string, (g: ReturnType<typeof fakeOAuth2>) => void, string]> = [
    ['a blocked popup', (g) => g.fail('popup_failed_to_open'), 'popup-blocked'],
    ['a closed popup', (g) => g.fail('popup_closed'), 'closed'],
    ['an unknown GIS error', (g) => g.fail('unknown'), 'failed'],
    ['a refusal', (g) => g.answer({ error: 'access_denied' }), 'denied'],
    ['any other OAuth error', (g) => g.answer({ error: 'interaction_required' }), 'failed'],
    ['no token', (g) => g.answer({ expires_in: 3599 }), 'failed'],
    ['no lifetime', (g) => g.answer({ access_token: 'x' }), 'failed'],
    ['a zero lifetime', (g) => g.answer({ access_token: 'x', expires_in: 0 }), 'failed'],
  ]
  for (const [name, act, reason] of failures) {
    it(`${name} → ${reason}`, async () => {
      const g = fakeOAuth2()
      const p = ask(g.oauth2)
      act(g)
      await expect(p).rejects.toEqual(new TokenError(reason as never))
    })
  }

  it('refuses a token without drive.file', async () => {
    const g = fakeOAuth2({ scopes: false })
    const p = ask(g.oauth2)
    g.answer({ access_token: 'x', expires_in: 3599 })
    await expect(p).rejects.toMatchObject({ reason: 'scope-missing' })
  })

  it('checks the answer for drive.file itself', async () => {
    const g = fakeOAuth2()
    const p = ask(g.oauth2)
    const response = { access_token: 'x', expires_in: 3599 }
    g.answer(response)
    await p
    expect(g.oauth2.hasGrantedAllScopes).toHaveBeenCalledWith(response, DRIVE_FILE_SCOPE)
  })

  it('a granted token frees the slot: the next click opens a new popup', async () => {
    const g = fakeOAuth2()
    const first = ask(g.oauth2)
    g.answer({ access_token: 'one', expires_in: 3599 })
    await first
    const second = ask(g.oauth2)
    expect(second).not.toBe(first)
    expect(g.requestAccessToken).toHaveBeenCalledTimes(2)
    g.answer({ access_token: 'two', expires_in: 3599 })
    expect((await second).accessToken).toBe('two')
  })

  it('one request at a time: a second click joins the first', () => {
    const g = fakeOAuth2()
    const a = ask(g.oauth2)
    const b = ask(g.oauth2)
    expect(a).toBe(b)
    expect(g.requestAccessToken).toHaveBeenCalledTimes(1)
  })

  it('a popup GIS never reports on counts as closed after the timeout, and frees the slot', async () => {
    vi.useFakeTimers()
    const g = fakeOAuth2()
    const p = ask(g.oauth2)
    const done = expect(p).rejects.toMatchObject({ reason: 'closed' })
    vi.advanceTimersByTime(1_000)
    await done
    void ask(g.oauth2)
    expect(g.requestAccessToken).toHaveBeenCalledTimes(2)
  })

  it('a GIS that throws is a failure, not an exception in the click', async () => {
    const oauth2 = {
      initTokenClient: () => {
        throw new Error('boom')
      },
    } as unknown as GoogleOAuth2
    await expect(ask(oauth2)).rejects.toMatchObject({ reason: 'failed' })
  })

  it('revoke resolves whether or not Google answers', async () => {
    const g = fakeOAuth2()
    await revokeToken(g.oauth2, 'ya29')
    expect(g.oauth2.revoke).toHaveBeenCalledWith('ya29', expect.any(Function))
    vi.useFakeTimers()
    const silent = { revoke: vi.fn() } as unknown as GoogleOAuth2
    const p = revokeToken(silent, 'x', 50)
    vi.advanceTimersByTime(50)
    await expect(p).resolves.toBeUndefined()
  })
})
