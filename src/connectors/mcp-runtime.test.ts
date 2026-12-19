import type { StoredOAuthTokens } from '@modelcontextprotocol/client'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectorsKey } from './codec-store.ts'
import type { ConnectorConnection } from './connection-store.ts'
import { createConnectorRuntime } from './mcp-runtime.ts'

// A scripted stateful MCP server, shaped like Notion's (session id exposed on
// initialize, 404 once the session is gone), through the real SDK client.
function scriptedServer() {
  const validTokens = new Set(['AT-0'])
  const liveSessions = new Set<string>()
  let sessionSeq = 0
  const bearers: string[] = []
  const calls: string[] = []
  const state = {
    alwaysNotFoundOnCall: false,
    /** tools/call answers 429 this many times, then runs. */
    rateLimited: 0,
    /** The 429's Retry-After, when set. */
    retryAfter: null as string | null,
    /** initialize answers 429 this many times. */
    rateLimitInit: 0,
  }
  const json = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json', ...headers },
    })
  const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET') return new Response(null, { status: 405 })
    if (method === 'DELETE') return new Response(null, { status: 200 })
    const headers = new Headers(init?.headers)
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    bearers.push(bearer)
    if (!validTokens.has(bearer)) return new Response(null, { status: 401 })
    const msg = JSON.parse(String(init?.body)) as {
      id?: number
      method: string
      params?: { name?: string; arguments?: unknown }
    }
    if (msg.method === 'initialize' && state.rateLimitInit > 0) {
      state.rateLimitInit -= 1
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } })
    }
    if (msg.method === 'initialize') {
      const id = `sess-${++sessionSeq}`
      liveSessions.add(id)
      return json(
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'scripted', version: '1' },
          },
        },
        { 'mcp-session-id': id },
      )
    }
    const session = headers.get('mcp-session-id')
    if (!session || !liveSessions.has(session)) return new Response(null, { status: 404 })
    if (msg.method.startsWith('notifications/')) return new Response(null, { status: 202 })
    if (msg.method === 'tools/list') {
      return json({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'notion-search', inputSchema: { type: 'object' } }] },
      })
    }
    if (msg.method === 'tools/call') {
      calls.push(msg.params?.name ?? '')
      if (state.alwaysNotFoundOnCall) return new Response(null, { status: 404 })
      if (state.rateLimited > 0) {
        state.rateLimited -= 1
        return new Response(null, {
          status: 429,
          headers: state.retryAfter !== null ? { 'retry-after': state.retryAfter } : {},
        })
      }
      return json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: `ok ${JSON.stringify(msg.params?.arguments)}` }],
        },
      })
    }
    return new Response(null, { status: 404 })
  })
  const initializes = () => sessionSeq
  return { fetchImpl, validTokens, liveSessions, bearers, calls, state, initializes }
}

const KEY = { credentialId: 'cred', codec: {} } as unknown as ConnectorsKey

function connection(access = 'AT-0'): ConnectorConnection {
  return {
    vendorId: 'notion',
    serverUrl: 'https://mcp.notion.test/mcp',
    client: { client_id: 'c' },
    tokens: { access_token: access, token_type: 'bearer', refresh_token: 'RT-0' },
    expiresAt: Date.now() + 3_600_000,
    discovery: {} as ConnectorConnection['discovery'],
    savedAt: 0,
  }
}

function runtime(server: ReturnType<typeof scriptedServer>, stored: ConnectorConnection | null) {
  let record = stored
  const drop = () => {
    record = null
  }
  const refresh = vi.fn(
    async (): Promise<StoredOAuthTokens> => ({
      access_token: 'AT-1',
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: 'RT-1',
    }),
  )
  const save = vi.fn(async (_k: ConnectorsKey, c: ConnectorConnection) => {
    record = c
  })
  const rt = createConnectorRuntime({
    key: () => KEY,
    load: async () => record,
    save,
    refresh,
    serverUrl: () => 'https://mcp.notion.test/mcp',
    fetchImpl: server.fetchImpl,
    locks: null,
  })
  return { rt, refresh, save, drop }
}

describe('connector runtime sessions', () => {
  it('initializes once and reuses the session across calls', async () => {
    const server = scriptedServer()
    const { rt } = runtime(server, connection())
    expect((await rt.listTools('notion')).ok).toBe(true)
    const r = await rt.callTool('notion', 'notion-search', { query: 'q' })
    expect(r).toEqual({
      ok: true,
      value: { content: [{ type: 'text', text: 'ok {"query":"q"}' }] },
    })
    expect(server.initializes()).toBe(1)
  })

  it('re-initializes once on 404 (Notion session expired) and retries the call', async () => {
    const server = scriptedServer()
    const { rt } = runtime(server, connection())
    await rt.listTools('notion')
    server.liveSessions.clear()
    const r = await rt.callTool('notion', 'notion-search', { query: 'q' })
    expect(r.ok).toBe(true)
    expect(server.initializes()).toBe(2)
    // The expired session was refused before the server ran anything.
    expect(server.calls).toEqual(['notion-search'])
  })

  it('gives up after one re-initialize when the server keeps answering 404', async () => {
    const server = scriptedServer()
    const { rt } = runtime(server, connection())
    server.state.alwaysNotFoundOnCall = true
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'vendor-error',
    })
    expect(server.initializes()).toBe(2)
    expect(server.calls).toHaveLength(2)
  })

  it('on 401, refreshes under the lock, re-seals, and retries with the new token', async () => {
    const server = scriptedServer()
    server.validTokens.clear()
    server.validTokens.add('AT-1')
    const { rt, refresh, save } = runtime(server, connection())
    const r = await rt.callTool('notion', 'notion-search', {})
    expect(r.ok).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][1].tokens).toMatchObject({
      access_token: 'AT-1',
      refresh_token: 'RT-1',
    })
    expect(server.bearers[0]).toBe('AT-0')
    expect(server.bearers.slice(1).every((b) => b === 'AT-1')).toBe(true)
  })

  it('a 401 whose refresh is refused is "reauthorize", and never throws', async () => {
    const server = scriptedServer()
    server.validTokens.clear()
    const { rt, refresh } = runtime(server, connection())
    refresh.mockRejectedValue(new Error('invalid_grant'))
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'reauthorize',
    })
  })

  it('an unreachable token endpoint is "network", not "reauthorize", and an expired token is not sent', async () => {
    const server = scriptedServer()
    server.validTokens.clear()
    const expired = { ...connection(), expiresAt: Date.now() - 1_000 }
    const { rt, refresh } = runtime(server, expired)
    refresh.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'network',
    })
    expect(server.bearers).toEqual([])
    // Live token, then a 401 whose refresh can't reach the server: still an outage.
    const live = runtime(server, connection())
    live.refresh.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await live.rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'network',
    })
  })

  it('refreshes a token inside the expiry skew before sending it', async () => {
    const server = scriptedServer()
    server.validTokens.clear()
    server.validTokens.add('AT-1')
    const { rt, refresh } = runtime(server, { ...connection(), expiresAt: Date.now() + 10_000 })
    expect((await rt.callTool('notion', 'notion-search', {})).ok).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(server.bearers[0]).toBe('AT-1')
  })

  it('never refreshes a token with no expiry that the server accepts', async () => {
    const server = scriptedServer()
    const { rt, refresh } = runtime(server, { ...connection(), expiresAt: null })
    expect((await rt.callTool('notion', 'notion-search', {})).ok).toBe(true)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a connection deleted during a 401 refresh is "disconnected"', async () => {
    const server = scriptedServer()
    server.validTokens.clear()
    const r = runtime(server, connection())
    r.refresh.mockImplementation(async () => {
      throw new Error('unreachable')
    })
    const original = server.fetchImpl.getMockImplementation()!
    server.fetchImpl.mockImplementation(async (url, init) => {
      const res = await original(url, init)
      if (res.status === 401) r.drop()
      return res
    })
    expect(await r.rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'disconnected',
    })
  })

  it('403 is "reauthorize"; an aborted call is "aborted"', async () => {
    const server = scriptedServer()
    const { rt } = runtime(server, connection())
    await rt.listTools('notion')
    const original = server.fetchImpl.getMockImplementation()!
    server.fetchImpl.mockImplementation(async (url, init) => {
      const body = String(init?.body ?? '')
      if (body.includes('tools/call')) return new Response(null, { status: 403 })
      return original(url, init)
    })
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'reauthorize',
    })
    server.fetchImpl.mockImplementation(original)
    const controller = new AbortController()
    controller.abort()
    expect(
      await runtime(server, connection()).rt.callTool(
        'notion',
        'notion-search',
        {},
        {
          signal: controller.signal,
        },
      ),
    ).toEqual({ ok: false, failure: 'aborted' })
  })

  it('does not reuse a session across profiles', async () => {
    const server = scriptedServer()
    let key = KEY
    const rt = createConnectorRuntime({
      key: () => key,
      load: async () => connection(),
      save: async () => {},
      refresh: vi.fn(),
      serverUrl: () => 'https://mcp.notion.test/mcp',
      fetchImpl: server.fetchImpl,
      locks: null,
    })
    await rt.listTools('notion')
    key = { ...KEY, credentialId: 'other' } as ConnectorsKey
    await rt.listTools('notion')
    expect(server.initializes()).toBe(2)
  })

  it('a missing connection is "disconnected"; a dead network is "network"', async () => {
    const server = scriptedServer()
    expect(await runtime(server, null).rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'disconnected',
    })
    server.fetchImpl.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await runtime(server, connection()).rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'network',
    })
  })
})

// A vendor's rate limit: one retry after the wait it asks for, then one clear
// failure. Never a loop, and never a reason to drop the session.
describe('rate limits', () => {
  it('retries once after the wait, on the same session', async () => {
    const server = scriptedServer()
    server.state.rateLimited = 1
    server.state.retryAfter = '0'
    const { rt } = runtime(server, connection())
    const r = await rt.callTool('notion', 'notion-search', { query: 'q' })
    expect(r.ok).toBe(true)
    expect(server.calls).toHaveLength(2)
    expect(server.initializes()).toBe(1)
  })

  it('a second 429 is "rate-limited", with the wait the vendor asked for', async () => {
    const server = scriptedServer()
    server.state.rateLimited = 99
    server.state.retryAfter = '0'
    const { rt } = runtime(server, connection())
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'rate-limited',
      retryAfterSec: 0,
    })
    expect(server.calls).toHaveLength(2)
  })

  it('does not wait out a long Retry-After: one clear failure at once', async () => {
    const server = scriptedServer()
    server.state.rateLimited = 99
    server.state.retryAfter = '60'
    const { rt } = runtime(server, connection())
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'rate-limited',
      retryAfterSec: 60,
    })
    expect(server.calls).toHaveLength(1)
  })

  it('a 429 on opening the session waits the vendor’s Retry-After, once', async () => {
    const server = scriptedServer()
    server.state.rateLimitInit = 99
    const { rt } = runtime(server, connection())
    expect(await rt.callTool('notion', 'notion-search', {})).toEqual({
      ok: false,
      failure: 'rate-limited',
      retryAfterSec: 0,
    })
    expect(server.state.rateLimitInit).toBe(97)
  })

  it('a stop during the wait ends the call as "aborted", with no retry', async () => {
    const server = scriptedServer()
    server.state.rateLimited = 99
    server.state.retryAfter = '5'
    const { rt } = runtime(server, connection())
    const controller = new AbortController()
    const pending = rt.callTool('notion', 'notion-search', {}, { signal: controller.signal })
    await vi.waitFor(() => expect(server.calls).toHaveLength(1))
    controller.abort()
    expect(await pending).toEqual({ ok: false, failure: 'aborted' })
    expect(server.calls).toHaveLength(1)
  })
})
