import { describe, expect, it, vi } from 'vitest'

import {
  classifyRequest,
  createLoggingFetch,
  firstCorsFailure,
  readableMcpHeaders,
  sessionVerdict,
  type ProbeFetchEntry,
} from './probe-log.ts'

const SERVER = new URL('https://mcp.linear.app/mcp')

describe('classifyRequest', () => {
  const rpc = (method: string): RequestInit => ({
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
  })

  it.each([
    [
      'https://mcp.linear.app/.well-known/oauth-protected-resource/mcp',
      undefined,
      'discovery: protected resource',
    ],
    [
      'https://mcp.linear.app/.well-known/oauth-protected-resource',
      undefined,
      'discovery: protected resource',
    ],
    [
      'https://mcp.linear.app/.well-known/oauth-authorization-server',
      undefined,
      'discovery: authorization server',
    ],
    [
      'https://auth.example/.well-known/openid-configuration',
      undefined,
      'discovery: authorization server',
    ],
  ])('%s → %s', (url, init, expected) => {
    expect(classifyRequest(new URL(url), init, SERVER)).toBe(expected)
  })

  it('names token requests by grant type, from either body form', () => {
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: 'c' })
    expect(
      classifyRequest(
        new URL('https://mcp.linear.app/token'),
        { method: 'POST', body: form },
        SERVER,
      ),
    ).toBe('token (authorization_code)')
    expect(
      classifyRequest(
        new URL('https://mcp.linear.app/token'),
        { method: 'POST', body: 'grant_type=refresh_token&refresh_token=x' },
        SERVER,
      ),
    ).toBe('token (refresh_token)')
  })

  it('names registration by its body shape, not its path', () => {
    const body = JSON.stringify({ redirect_uris: ['https://x/cb'] })
    expect(
      classifyRequest(
        new URL('https://auth.example/oauth/clients'),
        { method: 'POST', body },
        SERVER,
      ),
    ).toBe('dcr (register)')
  })

  it('names MCP traffic by JSON-RPC method, including batches', () => {
    expect(classifyRequest(SERVER, rpc('initialize'), SERVER)).toBe('mcp initialize')
    expect(classifyRequest(SERVER, rpc('tools/list'), SERVER)).toBe('mcp tools/list')
    const batch = {
      method: 'POST',
      body: JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]),
    }
    expect(classifyRequest(SERVER, batch, SERVER)).toBe('mcp notifications/initialized')
    expect(classifyRequest(SERVER, { method: 'GET' }, SERVER)).toBe('mcp GET (server stream)')
    expect(classifyRequest(SERVER, { method: 'DELETE' }, SERVER)).toBe('mcp DELETE (session)')
  })
})

describe('createLoggingFetch', () => {
  it('records status and readable header names, never the query or a body', async () => {
    const entries: ProbeFetchEntry[] = []
    const base = vi.fn(
      async () =>
        new Response('{"access_token":"SECRET"}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' },
        }),
    )
    const f = createLoggingFetch(SERVER.href, (e) => entries.push(e), base)
    await f('https://mcp.linear.app/mcp?code=SECRET_CODE&state=S', {
      method: 'POST',
      headers: { Authorization: 'Bearer SECRET_TOKEN' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      step: 'mcp initialize',
      url: 'https://mcp.linear.app/mcp',
      status: 200,
      readableHeaders: ['content-type', 'mcp-session-id'],
      sessionIdReadable: true,
      error: null,
    })
    expect(JSON.stringify(entries)).not.toMatch(/SECRET/)
  })

  it('records a rejected fetch as a blocked step and rethrows', async () => {
    const entries: ProbeFetchEntry[] = []
    const f = createLoggingFetch(
      SERVER.href,
      (e) => entries.push(e),
      async () => {
        throw new TypeError('Failed to fetch')
      },
    )
    await expect(
      f('https://mcp.linear.app/token', { method: 'POST', body: 'grant_type=authorization_code' }),
    ).rejects.toThrow('Failed to fetch')
    expect(entries[0].error).toMatch(/^blocked \(CORS or network\)/)
    expect(firstCorsFailure(entries)).toEqual({
      step: 'token (authorization_code)',
      url: 'https://mcp.linear.app/token',
    })
  })
})

function entry(
  step: string,
  status: number | null,
  extra: Partial<ProbeFetchEntry> = {},
): ProbeFetchEntry {
  return {
    at: 0,
    step,
    method: step.includes('GET') ? 'GET' : step.includes('DELETE') ? 'DELETE' : 'POST',
    url: SERVER.href,
    status,
    readableHeaders: [],
    sessionIdReadable: false,
    wwwAuthenticateReadable: false,
    error: null,
    ...extra,
  }
}

describe('sessionVerdict', () => {
  it('exposed when the initialize response carries a readable session id', () => {
    expect(
      sessionVerdict([
        entry('mcp initialize', 200, { sessionIdReadable: true }),
        entry('mcp tools/list', 200),
      ]),
    ).toEqual({ kind: 'exposed' })
  })

  it('stateless when none is readable and the first follow-up succeeds', () => {
    expect(
      sessionVerdict([entry('mcp initialize', 200), entry('mcp notifications/initialized', 202)]),
    ).toEqual({ kind: 'stateless' })
  })

  it('blocked when none is readable and the first follow-up is refused — the stop condition', () => {
    expect(
      sessionVerdict([entry('mcp initialize', 200), entry('mcp notifications/initialized', 400)]),
    ).toEqual({ kind: 'blocked', status: 400, step: 'mcp notifications/initialized' })
  })

  it('blocked on a 404 (unknown session) as well as a 400', () => {
    expect(
      sessionVerdict([entry('mcp initialize', 200), entry('mcp tools/list', 404)]),
    ).toMatchObject({ kind: 'blocked', status: 404 })
  })

  it.each([401, 403, 500, 503])(
    'unknown, not blocked, when the first follow-up fails with %i',
    (status) => {
      expect(
        sessionVerdict([entry('mcp initialize', 200), entry('mcp tools/list', status)]),
      ).toEqual({ kind: 'unknown', reason: `mcp tools/list failed with ${status}` })
    },
  )

  it('blocked when the first follow-up never reached the server', () => {
    expect(
      sessionVerdict([
        entry('mcp initialize', 200),
        entry('mcp tools/list', null, { error: 'blocked' }),
      ]),
    ).toMatchObject({ kind: 'blocked', status: null })
  })

  it('ignores the optional GET stream and a later failure: only the first POST follow-up decides', () => {
    expect(
      sessionVerdict([
        entry('mcp initialize', 200),
        entry('mcp GET (server stream)', 405),
        entry('mcp notifications/initialized', 202),
        entry('mcp tools/call', 400),
      ]),
    ).toEqual({ kind: 'stateless' })
  })

  it('judges the LAST successful initialize (a 401-then-retry run)', () => {
    expect(
      sessionVerdict([
        entry('mcp initialize', 401),
        entry('token (refresh_token)', 200),
        entry('mcp initialize', 200, { sessionIdReadable: true }),
        entry('mcp tools/list', 200),
      ]),
    ).toEqual({ kind: 'exposed' })
  })

  it('unknown without a successful initialize or without a follow-up', () => {
    expect(sessionVerdict([entry('mcp initialize', 401)])).toMatchObject({ kind: 'unknown' })
    expect(sessionVerdict([entry('mcp initialize', 200)])).toMatchObject({ kind: 'unknown' })
  })

  it('collects the effective expose list from MCP responses only', () => {
    expect(
      readableMcpHeaders([
        entry('mcp initialize', 200, { readableHeaders: ['content-type', 'mcp-session-id'] }),
        entry('discovery: protected resource', 200, { readableHeaders: ['x-other'] }),
        entry('mcp tools/list', 200, { readableHeaders: ['content-type'] }),
      ]),
    ).toEqual(['content-type', 'mcp-session-id'])
  })
})
